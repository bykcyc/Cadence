import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { IPC } from '@shared/ipc'
import { isMeetingId } from '@shared/meeting-id'
import { listMeetings, getMeeting, setProcessed, oneLine, MeetingUnreadableError } from './meetings'
import { getSettings } from './settings'
import { isValidPort } from './settings-public'
import { broadcast } from './broadcast'
import { notifyFromTray } from './tray'
import { mt } from './i18n'
import { log } from './logger'
import { RepeatFilter } from './repeat-filter'

let server: Server | null = null
// Failed requests (500) written to main.log: the same failure at most once per 10 s, backing off
// while it repeats, and at most 30 lines per 10 s overall.
const failures = new RepeatFilter(10_000, 30)

/** The largest request body taken: the API's bodies are a few dozen bytes. */
export const MAX_BODY_BYTES = 64 * 1024

/** A request refused with a status and a message for the client. */
class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}

/** A JSON object from the request body ({} for an empty one). Only `Content-Type: application/json`:
 *  a web page cannot send that to another site without asking first (a CORS preflight), which this
 *  server never allows. */
function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const type = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
  if (type !== 'application/json') {
    return Promise.reject(new HttpError(415, 'Content-Type must be application/json'))
  }
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return Promise.reject(new HttpError(413, 'request body too large'))
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    const fail = (e: Error): void => {
      if (settled) return
      settled = true
      reject(e)
    }
    req.on('data', (chunk: Buffer) => {
      if (settled) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) fail(new HttpError(413, 'request body too large'))
      else chunks.push(chunk)
    })
    req.on('error', fail)
    req.on('end', () => {
      if (settled) return
      settled = true
      const text = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '')
      if (!text.trim()) return resolve({})
      try {
        const v: unknown = JSON.parse(text)
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object')
        resolve(v as Record<string, unknown>)
      } catch {
        reject(new HttpError(400, 'the body must be a JSON object'))
      }
    })
  })
}

/** The meeting id in a path segment. Decoded first, so an encoded slash or ".." is refused too. */
function meetingIdFrom(segment: string): string {
  let id: string
  try {
    id = decodeURIComponent(segment)
  } catch {
    throw new HttpError(400, 'invalid meeting id')
  }
  if (!isMeetingId(id)) throw new HttpError(400, 'invalid meeting id')
  return id
}

/** A request from a web page in a browser: it carries an Origin header (every POST, and every
 *  script request to another site), or says so in Sec-Fetch-Site. Task bots and scripts send
 *  neither. */
function fromWebPage(req: IncomingMessage): boolean {
  if (req.headers.origin !== undefined) return true
  const site = req.headers['sec-fetch-site']
  return site === 'cross-site' || site === 'same-site'
}

/** The Host a request is addressed to: only this computer's own names. A web page whose own name
 *  points to 127.0.0.1 (DNS rebinding) sends that name, and is refused. */
function hostAllowed(host: string | undefined, port: number | undefined): boolean {
  if (host === undefined) return true // an HTTP/1.0 client; browsers always send a Host
  const h = host.toLowerCase()
  return ['127.0.0.1', 'localhost'].some((name) => h === name || h === `${name}:${port}`)
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const send = (status: number, body: unknown, headers: Record<string, string> = {}): void => {
    if (res.headersSent) return
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...headers
    })
    res.end(JSON.stringify(body))
  }
  const onlyMethod = (method: string): void => {
    if (req.method !== method) throw new HttpError(405, `use ${method}`)
  }
  try {
    if (!hostAllowed(req.headers.host, req.socket.localPort)) throw new HttpError(403, 'host not allowed')
    if (fromWebPage(req)) throw new HttpError(403, 'requests from web pages are not accepted')
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')

    if (url.pathname === '/health') {
      onlyMethod('GET')
      return send(200, { status: 'ok' })
    }

    if (url.pathname === '/meetings') {
      onlyMethod('GET')
      const p = url.searchParams.get('processed')
      let meetings = await listMeetings({ strict: true })
      // A meeting whose meeting.json cannot be read has no real processed mark (it reads as false):
      // leave it out of both lists, or a bot would take it again and again.
      if (p === 'true') meetings = meetings.filter((m) => m.readError === undefined && m.processed)
      else if (p === 'false') {
        meetings = meetings.filter((m) => m.readError === undefined && !m.processed)
      }
      return send(200, meetings)
    }

    const one = /^\/meetings\/([^/]+)$/.exec(url.pathname)
    if (one) {
      onlyMethod('GET')
      const m = await getMeeting(meetingIdFrom(one[1]))
      return m ? send(200, m) : send(404, { error: 'not found' })
    }

    const proc = /^\/meetings\/([^/]+)\/processed$/.exec(url.pathname)
    if (proc) {
      onlyMethod('POST')
      const id = meetingIdFrom(proc[1])
      const body = await readJsonBody(req)
      if ('processed' in body && typeof body.processed !== 'boolean') {
        throw new HttpError(400, '"processed" must be true or false')
      }
      if ('by' in body && typeof body.by !== 'string') throw new HttpError(400, '"by" must be a string')
      const by = typeof body.by === 'string' ? oneLine(body.by, 100) : ''
      const m = await setProcessed(id, body.processed !== false, by || 'external')
      if (!m) return send(404, { error: 'not found' })
      broadcast(IPC.meetingsChangedEvent)
      return send(200, m)
    }

    send(404, { error: 'not found' })
  } catch (e) {
    if (e instanceof HttpError) {
      // A body too large is not read to its end: the connection closes after the answer.
      return send(e.status, { error: e.message }, e.status === 413 ? { Connection: 'close' } : {})
    }
    if (e instanceof MeetingUnreadableError) return send(409, { error: e.message })
    const message = e instanceof Error ? e.message : String(e)
    // The path comes from the client: clip it. A bot retrying, or polling while the records
    // folder is unreachable, fails the same way every time: let repeats through only rarely.
    const rawPath = req.url?.split('?')[0] ?? ''
    const path = rawPath.length > 120 ? `${rawPath.slice(0, 119)}…` : rawPath
    const text = `${req.method} ${path} failed: ${message.slice(0, 300)}`
    const pass = failures.check(text)
    if (pass) {
      const notes = [
        pass.repeats ? `repeated ${pass.repeats} more times` : '',
        pass.rateDropped ? `${pass.rateDropped} other failures not logged` : ''
      ].filter(Boolean)
      log('warn', `local-api: ${text}${notes.length ? ` [${notes.join('; ')}]` : ''}`)
    }
    send(500, { error: message })
  }
}

/**
 * Local HTTP API for external task bots (see API.md), not listening yet:
 *   GET  /health
 *   GET  /meetings[?processed=true|false]
 *   GET  /meetings/:id
 *   POST /meetings/:id/processed   body: { processed?: boolean, by?: string }, Content-Type: application/json
 * No CORS: web pages in a browser get no answer (see fromWebPage, hostAllowed).
 */
export function createLocalApiServer(): Server {
  return createServer((req, res) => void handle(req, res))
}

/** Starts the API on 127.0.0.1 with the port from the settings, if it is on. A port outside
 *  1024-65535, or one taken by another program, is logged and shown in a notification: the app
 *  itself works on without the API. */
export function startLocalApi(): void {
  const settings = getSettings()
  if (!settings.localApiEnabled) return
  stopLocalApi()
  const port: unknown = settings.localApiPort
  if (!isValidPort(port)) {
    log('error', `local-api: port ${String(port).slice(0, 20)} is not one of 1024-65535, the API is not started`)
    notifyFromTray(mt('api.title'), mt('api.badPort', { port: String(port).slice(0, 20) }))
    return
  }
  const s = createLocalApiServer()
  server = s
  s.on('error', (err: NodeJS.ErrnoException) => {
    log('error', `local-api: server error on 127.0.0.1:${port}: ${err.message}`)
    if (err.code === 'EADDRINUSE' || err.code === 'EACCES') {
      notifyFromTray(mt('api.title'), mt('api.portBusy', { port }))
    }
  })
  s.listen(port, '127.0.0.1', () => {
    log('info', `local-api: listening on 127.0.0.1:${port}`)
  })
}

export function stopLocalApi(): void {
  if (server) {
    server.close()
    // Open keep-alive connections would hold the port until they time out.
    server.closeAllConnections()
    server = null
  }
}

export function restartLocalApi(): void {
  stopLocalApi()
  startLocalApi()
}
