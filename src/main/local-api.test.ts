import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest'
import { request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Meeting } from '@shared/types'

// The local API's request handling on a real socket (port 0). The meetings, settings, tray and log
// are replaced: these tests are about what the server accepts and answers.
const h = vi.hoisted(() => ({
  meetings: [] as Meeting[],
  setProcessed: [] as [string, boolean, string | null][],
  setProcessedError: null as Error | null,
  settings: { localApiEnabled: true, localApiPort: 8765, language: 'en' } as Record<string, unknown>,
  notified: [] as string[],
  logged: [] as string[],
  broadcasts: 0
}))
vi.mock('./meetings', async () => {
  const { MeetingUnreadableError } = await import('./meeting-file')
  return {
    MeetingUnreadableError,
    listMeetings: async () => h.meetings,
    getMeeting: async (id: string) => h.meetings.find((m) => m.id === id) ?? null,
    setProcessed: async (id: string, processed: boolean, by: string | null) => {
      if (h.setProcessedError) throw h.setProcessedError
      h.setProcessed.push([id, processed, by])
      const m = h.meetings.find((x) => x.id === id)
      return m ? { ...m, processed, processedBy: by } : null
    },
    oneLine: (text: string, max = 200) => [...text.replace(/\s+/g, ' ').trim()].slice(0, max).join('').trim()
  }
})
vi.mock('./settings', () => ({ getSettings: () => h.settings }))
vi.mock('./broadcast', () => ({ broadcast: () => h.broadcasts++ }))
vi.mock('./tray', () => ({ notifyFromTray: (title: string, text: string) => h.notified.push(`${title}|${text}`) }))
vi.mock('./i18n', () => ({
  mt: (key: string, vars?: Record<string, unknown>) => (vars ? `${key} ${JSON.stringify(vars)}` : key)
}))
vi.mock('./logger', () => ({ log: (...args: unknown[]) => h.logged.push(args.map(String).join(' ')) }))

import { MeetingUnreadableError } from './meeting-file'
import { MAX_BODY_BYTES, createLocalApiServer, startLocalApi, stopLocalApi } from './local-api'

const ID = '2026-12-08_10-00-00'
const OTHER = '2026-12-08_11-00-00'

function meeting(id: string, processed: boolean): Meeting {
  return { id, title: id, processed } as Meeting
}

let server: Server
let port = 0

beforeAll(async () => {
  server = createLocalApiServer()
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  port = (server.address() as AddressInfo).port
})
afterAll(async () => {
  server.closeAllConnections()
  await new Promise((r) => server.close(r))
})

beforeEach(() => {
  h.meetings = [meeting(ID, false), meeting(OTHER, true)]
  h.setProcessed = []
  h.setProcessedError = null
  h.notified = []
  h.logged = []
  h.broadcasts = 0
})

interface Reply {
  status: number
  headers: IncomingHttpHeaders
  body: unknown
}

function call(
  method: string,
  path: string,
  opts: { headers?: Record<string, string | number>; body?: string | Buffer } = {}
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers: opts.headers, agent: false }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let body: unknown = text
        try {
          body = JSON.parse(text)
        } catch {
          // not JSON: kept as text
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body })
      })
    })
    req.on('error', reject)
    req.end(opts.body)
  })
}

const json = (body: unknown, headers: Record<string, string | number> = {}) => ({
  headers: { 'Content-Type': 'application/json', ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body)
})

describe('local API: who may call it', () => {
  it('answers a script on this computer, without any CORS header', async () => {
    const r = await call('GET', '/health')
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ status: 'ok' })
    expect(r.headers['access-control-allow-origin']).toBeUndefined()
    expect(r.headers['content-type']).toContain('application/json')
  })

  it('takes only this computer’s own names as Host', async () => {
    expect((await call('GET', '/health', { headers: { Host: `localhost:${port}` } })).status).toBe(200)
    expect((await call('GET', '/health', { headers: { Host: '127.0.0.1' } })).status).toBe(200)
    // A web page whose name points to 127.0.0.1 (DNS rebinding) sends its own name.
    expect((await call('GET', '/meetings', { headers: { Host: `evil.example:${port}` } })).status).toBe(403)
    expect((await call('GET', '/meetings', { headers: { Host: `localhost:${port + 1}` } })).status).toBe(403)
  })

  it('refuses requests from web pages', async () => {
    const fromPages: Record<string, string>[] = [
      { Origin: 'https://evil.example' },
      { Origin: 'null' },
      { 'Sec-Fetch-Site': 'cross-site' },
      { 'Sec-Fetch-Site': 'same-site' }
    ]
    for (const headers of fromPages) {
      const r = await call('GET', '/meetings', { headers })
      expect(r.status, JSON.stringify(headers)).toBe(403)
      expect(r.headers['access-control-allow-origin']).toBeUndefined()
    }
    const pre = await call('OPTIONS', `/meetings/${ID}/processed`, {
      headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' }
    })
    expect(pre.status).toBe(403)
    expect(pre.headers['access-control-allow-origin']).toBeUndefined()
    expect(h.setProcessed).toEqual([])
  })
})

describe('local API: reading', () => {
  it('lists the meetings, filtered by processed', async () => {
    expect(((await call('GET', '/meetings')).body as Meeting[]).map((m) => m.id)).toEqual([ID, OTHER])
    expect(((await call('GET', '/meetings?processed=true')).body as Meeting[]).map((m) => m.id)).toEqual([OTHER])
    expect(((await call('GET', '/meetings?processed=false')).body as Meeting[]).map((m) => m.id)).toEqual([ID])
  })

  it('leaves a meeting whose meeting.json cannot be read out of both processed lists', async () => {
    const broken = { ...meeting('2026-12-08_11-00-00', false), readError: 'not JSON' }
    h.meetings = [...h.meetings, broken]
    const ids = async (q: string) => ((await call('GET', `/meetings${q}`)).body as Meeting[]).map((m) => m.id)
    expect(await ids('')).toContain(broken.id)
    expect(await ids('?processed=false')).toEqual([ID])
    expect(await ids('?processed=true')).toEqual([OTHER])
  })

  it('gives one meeting, 404 for an unknown id, 400 for what is not an id', async () => {
    expect((await call('GET', `/meetings/${ID}`)).body).toMatchObject({ id: ID })
    expect((await call('GET', '/meetings/2026-01-01_00-00-00')).status).toBe(404)
    for (const bad of ['..%2F..%2Fsettings', '%2e%2e%2fsettings', 'abc', '2026-12-08_10-00-00%00', '%E0%A4%A']) {
      expect((await call('GET', `/meetings/${bad}`)).status, bad).toBe(400)
    }
    // A whole ".." segment, encoded or not, is resolved by the URL parser: it leads to no meeting.
    expect((await call('GET', '/meetings/%2e%2e')).status).toBe(404)
  })

  it('answers 405 for a wrong method', async () => {
    expect((await call('POST', '/health', json({}))).status).toBe(405)
    expect((await call('DELETE', `/meetings/${ID}`)).status).toBe(405)
    expect((await call('GET', `/meetings/${ID}/processed`)).status).toBe(405)
  })
})

describe('local API: POST /meetings/:id/processed', () => {
  const path = `/meetings/${ID}/processed`

  it('marks a meeting processed', async () => {
    const r = await call('POST', path, json({ processed: true, by: 'task-bot' }))
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ id: ID, processed: true, processedBy: 'task-bot' })
    expect(h.setProcessed).toEqual([[ID, true, 'task-bot']])
    expect(h.broadcasts).toBe(1)
  })

  it('takes an empty body as processed by "external", and a charset in the type', async () => {
    await call('POST', path, { headers: { 'Content-Type': 'application/json; charset=utf-8' } })
    expect(h.setProcessed).toEqual([[ID, true, 'external']])
  })

  it('marks a meeting not processed', async () => {
    await call('POST', path, json({ processed: false }))
    expect(h.setProcessed).toEqual([[ID, false, 'external']])
  })

  it('clips "by" to one line of 100 characters', async () => {
    await call('POST', path, json({ by: `bot\n${'x'.repeat(300)}` }))
    const by = h.setProcessed[0][2] ?? ''
    expect(by.startsWith('bot x')).toBe(true)
    expect([...by].length).toBe(100)
  })

  it('accepts only a JSON body', async () => {
    expect((await call('POST', path, { body: '{"processed":true}' })).status).toBe(415)
    expect((await call('POST', path, { headers: { 'Content-Type': 'text/plain' }, body: '{}' })).status).toBe(415)
    expect(
      (await call('POST', path, { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'a=1' }))
        .status
    ).toBe(415)
    expect(h.setProcessed).toEqual([])
  })

  it('refuses a body that is not what the API takes, and changes nothing', async () => {
    for (const body of ['garbage', '[]', '"x"', '{"processed":"yes"}', '{"processed":0}', '{"by":5}']) {
      const r = await call('POST', path, json(body))
      expect(r.status, body).toBe(400)
    }
    expect(h.setProcessed).toEqual([])
  })

  it('refuses a body over the limit', async () => {
    const big = Buffer.alloc(MAX_BODY_BYTES + 1000, 0x20)
    const declared = await call('POST', path, {
      headers: { 'Content-Type': 'application/json', 'Content-Length': big.length },
      body: big
    })
    expect(declared.status).toBe(413)
    const chunked = await call('POST', path, {
      headers: { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' },
      body: big
    })
    expect(chunked.status).toBe(413)
    expect(h.setProcessed).toEqual([])
  })

  it('answers 404 for an unknown meeting and 409 for a meeting.json it cannot read', async () => {
    expect((await call('POST', '/meetings/2026-01-01_00-00-00/processed', json({}))).status).toBe(404)
    h.setProcessedError = new MeetingUnreadableError('not valid JSON')
    const r = await call('POST', path, json({}))
    expect(r.status).toBe(409)
    expect(JSON.stringify(r.body)).toContain('cannot be read')
  })

  it('answers 500 for another failure and logs it once', async () => {
    h.setProcessedError = new Error('disk gone')
    expect((await call('POST', path, json({}))).status).toBe(500)
    expect((await call('POST', path, json({}))).status).toBe(500)
    expect(h.logged.filter((l) => l.includes('disk gone'))).toHaveLength(1)
  })
})

describe('startLocalApi', () => {
  it('does not start on a port outside 1024-65535, and says so', () => {
    h.settings = { localApiEnabled: true, localApiPort: 80, language: 'en' }
    startLocalApi()
    expect(h.notified).toHaveLength(1)
    expect(h.notified[0]).toContain('api.badPort')
    expect(h.logged.some((l) => l.includes('not started'))).toBe(true)
    stopLocalApi()
  })
})
