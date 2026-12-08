import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { translate } from '@shared/i18n'
import type { Meeting } from '@shared/types'

// The notes job against synthetic streamed replies: the network, the meeting store and the window
// are replaced; notes.md goes to a temporary folder. Every text here is made up.
const h = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  meeting: null as unknown as Meeting,
  folder: '',
  logged: [] as string[],
  events: [] as { channel: string; payload?: unknown }[]
}))
vi.mock('../settings', () => ({ getSettings: () => h.settings }))
vi.mock('../logger', () => ({ log: (...args: unknown[]) => h.logged.push(args.map(String).join(' ')) }))
vi.mock('../i18n', () => ({
  mt: (key: string, vars?: Record<string, string | number>) => translate('en', key, vars),
  mainLocale: () => 'en'
}))
vi.mock('../broadcast', () => ({
  broadcast: (channel: string, payload?: unknown) => h.events.push({ channel, payload })
}))
vi.mock('./busy', () => ({ markBusy: () => () => {}, waitForJobRecovery: async () => {} }))
vi.mock('./title', () => ({ maybeAutoTitle: async () => {} }))
vi.mock('../meetings', () => ({
  getMeeting: async () => structuredClone(h.meeting),
  updateMeeting: async (_id: string, change: (m: Meeting) => unknown) => {
    const m = structuredClone(h.meeting)
    const r = await change(m)
    if (r !== false) h.meeting = (r as Meeting | undefined) ?? m
    return h.meeting
  },
  meetingErrorText: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  meetingFolder: () => h.folder,
  readArtifact: async () => ({
    segments: [
      { speaker: 'me', start: 0, end: 4, text: 'Let us agree on the budget for the pilot.' },
      { speaker: 'them', start: 4, end: 9, text: 'Fine, Anna sends the draft by Friday.' }
    ]
  }),
  unreadableError: () => new Error('unreadable')
}))

import { runNotes } from './notes'
import { IPC } from '@shared/ipc'

const ID = '2026-12-08_10-00-00'

const data = (obj: unknown): string => `data: ${JSON.stringify(obj)}\n\n`
const delta = (content: string, finish: string | null = null): string =>
  data({ choices: [{ delta: { content }, finish_reason: finish }] })

/** A 200 reply whose body streams the pieces, split at awkward places. */
function streamed(body: string, piece = 7): Response {
  const bytes = new TextEncoder().encode(body)
  let at = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(c) {
      if (at >= bytes.length) return c.close()
      c.enqueue(bytes.slice(at, at + piece))
      at += piece
    }
  })
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

let requests: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = []
function serve(make: () => Response): void {
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    requests.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) })
    return make()
  })
}

const NOTES = ['## Summary\n', 'The budget of the pilot was agreed.\n', '## Tasks\n', '- **Anna**: send the draft, by Friday']

beforeEach(() => {
  h.folder = mkdtempSync(join(tmpdir(), 'cadence-notes-test-'))
  h.logged.length = 0
  h.events.length = 0
  requests = []
  h.settings = {
    notesProvider: 'deepseek',
    notesModels: {},
    notesApiKeys: { deepseek: 'sk-test-0000000000000000EEEE' },
    notesPrompt: 'Notes for {{title}} on {{date}}:\n{{transcript}}',
    customLlmUrl: '',
    customLlmContext: 4096,
    language: 'en'
  }
  h.meeting = {
    id: ID,
    title: ID,
    createdAt: '2026-12-08T10:00:00.000Z',
    speakers: {},
    artifacts: {
      transcript: { status: 'done', path: 'transcript.json' },
      diarizedTranscript: { status: 'none', path: null },
      notes: { status: 'none', path: null }
    }
  } as unknown as Meeting
})
afterEach(() => {
  vi.unstubAllGlobals()
  rmSync(h.folder, { recursive: true, force: true })
})

const notesFile = (): string => join(h.folder, 'notes.md')

describe('runNotes and the end of the stream', () => {
  it('saves notes that end with [DONE]', async () => {
    serve(() => streamed(NOTES.map((p) => delta(p)).join('') + delta('', 'stop') + 'data: [DONE]\n\n'))
    await runNotes(ID)
    expect(readFileSync(notesFile(), 'utf8')).toBe(NOTES.join('').trim())
    expect(h.meeting.artifacts.notes.status).toBe('done')
    expect(h.meeting.artifacts.notes).not.toHaveProperty('truncated')
  })

  it('saves notes cut at the output limit, marked as cut off', async () => {
    serve(() => streamed(NOTES.map((p) => delta(p)).join('') + delta('', 'length') + 'data: [DONE]\n\n'))
    await runNotes(ID)
    expect(readFileSync(notesFile(), 'utf8')).toBe(NOTES.join('').trim())
    expect(h.meeting.artifacts.notes).toMatchObject({ status: 'done', truncated: true })
    expect(h.logged.join('\n')).toContain('finish_reason=length')
    expect(h.logged.join('\n')).not.toContain('Anna')
  })

  it('does not save notes whose stream broke off without its end mark', async () => {
    serve(() => streamed(NOTES.slice(0, 2).map((p) => delta(p)).join('')))
    await runNotes(ID)
    expect(existsSync(notesFile())).toBe(false)
    expect(h.meeting.artifacts.notes).toMatchObject({
      status: 'error',
      error: translate('en', 'llm.errIncomplete', { provider: 'DeepSeek' })
    })
    const last = h.events.filter((e) => e.channel === IPC.jobProgressEvent).at(-1)?.payload as { status: string }
    expect(last.status).toBe('error')
  })

  it('does not save notes when a stream breaks in the middle of a line', async () => {
    serve(() => streamed(delta(NOTES[0]) + delta(NOTES[1]).slice(0, 25)))
    await runNotes(ID)
    expect(existsSync(notesFile())).toBe(false)
    expect(h.meeting.artifacts.notes.status).toBe('error')
  })

  it('sends the progress a few times, not once per token', async () => {
    const tokens = Array.from({ length: 1500 }, (_, i) => `w${i} `)
    serve(() => streamed(tokens.map((p) => delta(p)).join('') + 'data: [DONE]\n\n', 64))
    await runNotes(ID)
    const progress = h.events.filter((e) => e.channel === IPC.jobProgressEvent)
    // The stream is read in well under a second here: the 250 ms pause lets through only a few.
    expect(progress.length).toBeLessThan(10)
    expect(progress.at(-1)?.payload).toMatchObject({ status: 'done', percent: 1 })
  })
})

describe('runNotes with a custom OpenAI-compatible server', () => {
  beforeEach(() => {
    h.settings = {
      ...h.settings,
      notesProvider: 'custom',
      notesModels: { custom: 'qwen3:8b' },
      notesApiKeys: {},
      customLlmUrl: 'http://localhost:11434'
    }
  })

  it('streams from the server without a key, and leaves out thinking in the text', async () => {
    serve(() => streamed(delta('<think>outline first</think>') + NOTES.map((p) => delta(p)).join('') + delta('', 'stop')))
    await runNotes(ID)
    expect(requests[0].url).toBe('http://localhost:11434/v1/chat/completions')
    expect(requests[0].headers).not.toHaveProperty('Authorization')
    expect(requests[0].body).toMatchObject({ model: 'qwen3:8b', stream: true })
    expect(requests[0].body).not.toHaveProperty('reasoning_effort') // notes may think
    expect(readFileSync(notesFile(), 'utf8')).toBe(NOTES.join('').trim())
  })

  it('does not send a transcript longer than the server context', async () => {
    h.settings.customLlmContext = 1024
    serve(() => streamed('data: [DONE]\n\n'))
    await runNotes(ID)
    expect(requests).toHaveLength(0)
    expect(h.meeting.artifacts.notes.status).toBe('error')
    expect(h.meeting.artifacts.notes.error).toMatch(/more than the server's context of 1024/)
  })

  it('names the server when it cannot be reached', async () => {
    vi.stubGlobal('fetch', async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
    })
    await runNotes(ID)
    expect(h.meeting.artifacts.notes.error).toBe(translate('en', 'llm.errNetworkCustom', { provider: 'localhost:11434' }))
  })

  it('needs the address and the model, not a key', async () => {
    h.settings.customLlmUrl = ''
    serve(() => streamed(''))
    await runNotes(ID)
    expect(h.meeting.artifacts.notes.error).toBe(translate('en', 'llm.errNoBaseUrl'))
    expect(requests).toHaveLength(0)
  })
})
