import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IPC } from '@shared/ipc'
import type { Meeting, TitleBackfillState, TranscriptFile, TranscriptSegment } from '@shared/types'

// Automatic titles on a temp records folder, with the real meetings.ts. The LLM request is replaced:
// it records what would be sent and answers h.reply. All text is synthetic.
const h = vi.hoisted(() => ({
  records: '',
  settings: {} as Record<string, unknown>,
  reply: '' as string | Error,
  prompts: [] as { prompt: string; system?: string; noReasoning?: boolean; replyTokens?: number }[],
  beforeReply: null as null | (() => Promise<unknown>),
  logged: [] as string[],
  events: [] as { channel: string; payload?: unknown }[]
}))
vi.mock('electron', () => ({
  app: { getLocale: () => 'en', isPackaged: false },
  shell: { openPath: async () => '', trashItem: async () => {} }
}))
vi.mock('../settings', () => ({ getSettings: () => h.settings, getRecordsDir: () => h.records }))
vi.mock('../logger', () => ({ log: (...args: unknown[]) => h.logged.push(args.map(String).join(' ')) }))
vi.mock('../broadcast', () => ({
  broadcast: (channel: string, payload?: unknown) => h.events.push({ channel, payload })
}))
vi.mock('../providers/chat', () => ({
  chatComplete: async (prompt: string, opts: { system?: string; noReasoning?: boolean; replyTokens?: number } = {}) => {
    h.prompts.push({ prompt, system: opts.system, noReasoning: opts.noReasoning, replyTokens: opts.replyTokens })
    if (h.beforeReply) await h.beforeReply()
    if (h.reply instanceof Error) throw h.reply
    return h.reply
  }
}))

import {
  MAX_TITLE_CHARS,
  backfillState,
  backfillTitles,
  cancelBackfill,
  onBackfillState,
  cleanTitle,
  makeTitle,
  maybeAutoTitle,
  needsTitle,
  transcriptExcerpt,
  untitledMeetings
} from './title'
import { createMeeting, defaultMeeting, getMeeting, renameMeeting } from '../meetings'

const root = mkdtempSync(join(tmpdir(), 'cadence-title-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const REPLY = 'Synthetic roadmap review'

beforeEach(() => {
  h.records = mkdtempSync(join(root, 'records-'))
  h.settings = {
    language: 'en',
    autoTitles: true,
    notesProvider: 'deepseek',
    notesApiKeys: { deepseek: 'sk-test-00000000000000000000' },
    notesModels: { deepseek: 'test-model' }
  }
  h.reply = REPLY
  h.prompts = []
  h.beforeReply = null
  h.logged = []
  h.events = []
})

function seg(start: number, text: string): TranscriptSegment {
  return { speaker: 'me', start, end: start + 5, text }
}

const words = (word: string, n: number): string => Array(n).fill(word).join(' ')

let seq = 0
async function meetingWith(opts: {
  segments?: TranscriptSegment[]
  notes?: string
  title?: string
  titleSource?: 'auto' | 'user'
}): Promise<string> {
  seq++
  const id = `2026-11-${String(1 + Math.floor(seq / 60)).padStart(2, '0')}_09-00-${String(seq % 60).padStart(2, '0')}`
  const dir = join(h.records, id)
  mkdirSync(dir)
  const m = defaultMeeting(id, '2026-11-01T08:00:00.000Z')
  if (opts.segments) {
    const file: TranscriptFile = {
      language: null,
      durationSec: 600,
      diarized: false,
      engine: 'test',
      createdAt: '2026-11-01T09:00:00.000Z',
      segments: opts.segments,
      text: opts.segments.map((s) => s.text).join(' ')
    }
    writeFileSync(join(dir, 'transcript.json'), JSON.stringify(file))
    m.artifacts.transcript = { status: 'done', path: 'transcript.json' }
  }
  if (opts.notes !== undefined) {
    writeFileSync(join(dir, 'notes.md'), opts.notes)
    m.artifacts.notes = { status: 'done', path: 'notes.md' }
  }
  if (opts.title) m.title = opts.title
  if (opts.titleSource) m.titleSource = opts.titleSource
  await createMeeting(m)
  return id
}

const talk = (): TranscriptSegment[] => [seg(5, words('alphaword', 30)), seg(70, words('betaword', 60))]

function fileOf(id: string): Meeting {
  return JSON.parse(readFileSync(join(h.records, id, 'meeting.json'), 'utf8'))
}

function logText(): string {
  return h.logged.join('\n')
}

describe('cleanTitle', () => {
  it('takes the title out of a reply', () => {
    expect(cleanTitle('Synthetic roadmap review')).toBe('Synthetic roadmap review')
    expect(cleanTitle('Title: "Budget for 2027".')).toBe('Budget for 2027')
    expect(cleanTitle('Название: «Запуск нового склада»')).toBe('Запуск нового склада')
    expect(cleanTitle('**Q3 roadmap review**')).toBe('Q3 roadmap review')
    expect(cleanTitle('# Hiring plan')).toBe('Hiring plan')
    expect(cleanTitle('\n\nSales report\nThis title sums up the talk.')).toBe('Sales report')
  })

  it('turns long dashes into a colon or a hyphen', () => {
    expect(cleanTitle('Synthetic project X — deadlines')).toBe('Synthetic project X: deadlines')
    expect(cleanTitle('Проект X – сроки')).toBe('Проект X: сроки')
    expect(cleanTitle('Plan for weeks 5–10')).toBe('Plan for weeks 5-10')
    expect(cleanTitle('— Budget review —')).toBe('Budget review')
  })

  it('drops thinking before the answer', () => {
    expect(cleanTitle('<think>\nThe text is about a budget.\n</think>\n\nBudget review')).toBe('Budget review')
  })

  it('drops a date the model put in', () => {
    expect(cleanTitle('Planning sync 2026-12-08')).toBe('Planning sync')
    expect(cleanTitle('08.12.2026: Planning sync')).toBe('Planning sync')
  })

  it('refuses what is not a title', () => {
    for (const reply of [
      '',
      '\n \n',
      'Meeting',
      'Встреча',
      'Untitled',
      "I can't help with that",
      'Извините, не могу помочь',
      'This is a long sentence that explains what the meeting was about in far too many words'
    ]) {
      expect(cleanTitle(reply), reply).toBeNull()
    }
  })

  it('cuts a long title at a word', () => {
    const t = cleanTitle('Quarterly infrastructure migration planning with external vendors and staffing')
    expect(t).not.toBeNull()
    expect([...(t ?? '')].length).toBeLessThanOrEqual(MAX_TITLE_CHARS)
    expect(t?.endsWith(' ')).toBe(false)
    expect('Quarterly infrastructure migration planning with external vendors and staffing'.startsWith(t ?? '?')).toBe(
      true
    )
  })
})

describe('transcriptExcerpt', () => {
  it('is empty for fewer than 50 words', () => {
    expect(transcriptExcerpt([seg(0, words('w', 49))])).toBe('')
  })

  it('leaves out the first minute when the rest has enough words', () => {
    const text = transcriptExcerpt(talk())
    expect(text).toContain('betaword')
    expect(text).not.toContain('alphaword')
  })

  it('keeps the first minute when the rest is short', () => {
    const text = transcriptExcerpt([seg(5, words('alphaword', 60)), seg(70, words('betaword', 5))])
    expect(text).toContain('alphaword')
    expect(text).toContain('betaword')
  })

  it('takes the beginning, the middle and the end of a long transcript', () => {
    const segments = [
      seg(60, words('startword', 1500)),
      seg(600, words('middleword', 1500)),
      seg(1200, words('endword', 1500))
    ]
    const text = transcriptExcerpt(segments, 3000)
    const parts = text.split('\n…\n')
    expect(parts).toHaveLength(3)
    expect(parts[0]).toMatch(/^startword/)
    expect(parts[1]).toContain('middleword')
    expect(parts[2]).toMatch(/endword$/)
    expect(text.length).toBeLessThanOrEqual(3000 + 10)
  })
})

describe('needsTitle', () => {
  it('is true only for a meeting still named by its date that the user did not rename', () => {
    const id = '2026-11-01_09-00-00'
    expect(needsTitle({ id, title: id })).toBe(true)
    expect(needsTitle({ id, title: id, titleSource: 'auto' })).toBe(true)
    expect(needsTitle({ id, title: id, titleSource: 'user' })).toBe(false)
    expect(needsTitle({ id, title: 'Plan' })).toBe(false)
  })
})

describe('makeTitle', () => {
  it('names a meeting from its transcript, and logs neither the text nor the title', async () => {
    const id = await meetingWith({ segments: talk() })
    expect(await makeTitle(id, { force: false })).toEqual({ ok: true, title: REPLY })
    expect(fileOf(id)).toMatchObject({ title: REPLY, titleSource: 'auto' })
    expect(fileOf(id).id).toBe(id)
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0].prompt).toMatch(/^Transcript of the meeting/)
    // A model on the user's own server is asked not to think; the context check leaves room for a title.
    expect(h.prompts[0].noReasoning).toBe(true)
    expect(h.prompts[0].replyTokens).toBe(100)
    expect(h.prompts[0].prompt).toContain('betaword')
    expect(h.prompts[0].prompt).not.toContain('alphaword')
    expect(h.prompts[0].system).toContain('title')
    for (const secret of ['roadmap', 'betaword', 'alphaword']) expect(logText()).not.toContain(secret)
    const progress = h.events.filter((e) => e.channel === IPC.jobProgressEvent).map((e) => e.payload)
    expect(progress).toEqual([
      expect.objectContaining({ meetingId: id, kind: 'title', status: 'running' }),
      expect.objectContaining({ meetingId: id, kind: 'title', status: 'done' })
    ])
    expect(h.events.some((e) => e.channel === IPC.meetingsChangedEvent)).toBe(true)
  })

  it('names it from the notes when they are done', async () => {
    const id = await meetingWith({ segments: talk(), notes: `# Notes\n\n${words('gammaword', 60)}` })
    await makeTitle(id, { force: false })
    expect(h.prompts[0].prompt).toMatch(/^Notes of the meeting/)
    expect(h.prompts[0].prompt).toContain('gammaword')
    expect(h.prompts[0].prompt).not.toContain('betaword')
  })

  it('uses the transcript when the notes are too short', async () => {
    const id = await meetingWith({ segments: talk(), notes: 'Nothing much.' })
    await makeTitle(id, { force: false })
    expect(h.prompts[0].prompt).toContain('betaword')
  })

  it('leaves a short meeting named by its date, without a request', async () => {
    const id = await meetingWith({ segments: [seg(70, words('betaword', 10))] })
    const r = await makeTitle(id, { force: false })
    expect(r).toMatchObject({ ok: false, tooShort: true })
    expect(h.prompts).toHaveLength(0)
    expect(fileOf(id).title).toBe(id)
  })

  it('never replaces a title the user typed, unless asked to', async () => {
    const id = await meetingWith({ segments: talk(), title: 'Typed by the user', titleSource: 'user' })
    expect(await makeTitle(id, { force: false })).toEqual({ ok: true, title: 'Typed by the user', kept: true })
    expect(h.prompts).toHaveLength(0)
    expect(await makeTitle(id, { force: true })).toEqual({ ok: true, title: REPLY })
    expect(fileOf(id)).toMatchObject({ title: REPLY, titleSource: 'auto' })
  })

  it('keeps a rename the user made while the request ran', async () => {
    const id = await meetingWith({ segments: talk() })
    h.beforeReply = () => renameMeeting(id, 'Renamed meanwhile')
    expect(await makeTitle(id, { force: false })).toEqual({ ok: true, title: 'Renamed meanwhile', kept: true })
    expect(fileOf(id)).toMatchObject({ title: 'Renamed meanwhile', titleSource: 'user' })
    expect(logText()).toContain('changed meanwhile')
  })

  it('keeps the date and logs the error, without the text, when the request fails', async () => {
    const id = await meetingWith({ segments: talk() })
    h.reply = new Error('Synthetic provider failure (402)')
    const r = await makeTitle(id, { force: false })
    expect(r).toEqual({ ok: false, error: 'Synthetic provider failure (402)' })
    expect(fileOf(id).title).toBe(id)
    expect(logText()).toContain('Synthetic provider failure (402)')
    expect(logText()).not.toContain('betaword')
    expect(h.events.map((e) => e.payload)).toContainEqual(
      expect.objectContaining({ meetingId: id, kind: 'title', status: 'error' })
    )
  })

  it('keeps the date when the reply is not a title', async () => {
    const id = await meetingWith({ segments: talk() })
    h.reply = 'Meeting'
    const r = await makeTitle(id, { force: false })
    expect(r).toEqual({ ok: false, error: expect.stringContaining('cannot be used as a title') })
    expect(fileOf(id).title).toBe(id)
  })

  it('leaves a meeting.json it cannot read as it is, without a request', async () => {
    const id = await meetingWith({ segments: talk() })
    const file = join(h.records, id, 'meeting.json')
    writeFileSync(file, '{"title": "Synthetic')
    const r = await makeTitle(id, { force: true })
    expect(r.ok).toBe(false)
    expect(h.prompts).toHaveLength(0)
    expect(readFileSync(file, 'utf8')).toBe('{"title": "Synthetic')
  })

  it('makes one title of a meeting at a time', async () => {
    const id = await meetingWith({ segments: talk() })
    const [a, b] = await Promise.all([makeTitle(id, { force: true }), makeTitle(id, { force: true })])
    expect([a.ok, b.ok].sort()).toEqual([false, true])
    expect(h.prompts).toHaveLength(1)
  })
})

describe('maybeAutoTitle', () => {
  it('names a meeting when automatic titles are on', async () => {
    const id = await meetingWith({ segments: talk() })
    await maybeAutoTitle(id)
    expect(fileOf(id).title).toBe(REPLY)
  })

  it('does nothing when they are off, or without an API key', async () => {
    const id = await meetingWith({ segments: talk() })
    h.settings.autoTitles = false
    await maybeAutoTitle(id)
    h.settings.autoTitles = true
    h.settings.notesApiKeys = {}
    await maybeAutoTitle(id)
    expect(h.prompts).toHaveLength(0)
    expect(fileOf(id).title).toBe(id)
  })

  it('does nothing for a meeting the user renamed, or without a transcript', async () => {
    const renamed = await meetingWith({ segments: talk() })
    await renameMeeting(renamed, 'Typed')
    await renameMeeting(renamed, '   ') // back to the date, as the user's choice
    await maybeAutoTitle(renamed)
    const empty = await meetingWith({})
    await maybeAutoTitle(empty)
    expect(h.prompts).toHaveLength(0)
    expect(fileOf(renamed).title).toBe(renamed)
  })

  it('never throws', async () => {
    const id = await meetingWith({ segments: talk() })
    h.reply = new Error('Synthetic provider failure')
    await expect(maybeAutoTitle(id)).resolves.toBeUndefined()
    await expect(maybeAutoTitle('not an id')).resolves.toBeUndefined()
    expect(fileOf(id).title).toBe(id)
  })
})

describe('backfillTitles', () => {
  it('lists the meetings still named by their date that have a transcript', async () => {
    const a = await meetingWith({ segments: talk() })
    await meetingWith({ segments: talk(), title: 'Typed', titleSource: 'user' })
    await meetingWith({})
    const broken = await meetingWith({ segments: talk() })
    writeFileSync(join(h.records, broken, 'meeting.json'), '{')
    expect((await untitledMeetings()).map((m) => m.id)).toEqual([a])
  })

  /** Every state the one-off goes through while `run` runs. */
  async function watchState<T>(run: () => Promise<T>, onState?: (s: TitleBackfillState) => void): Promise<{
    out: T
    states: TitleBackfillState[]
  }> {
    const states: TitleBackfillState[] = []
    const off = onBackfillState((s) => {
      states.push(s)
      onState?.(s)
    })
    try {
      return { out: await run(), states }
    } finally {
      off()
    }
  }

  it('names each meeting, and skips the ones too short or renamed meanwhile', async () => {
    const a = await meetingWith({ segments: talk() })
    const short = await meetingWith({ segments: [seg(70, words('betaword', 10))] })
    const renamed = await meetingWith({ segments: talk() })
    const list = (await Promise.all([a, short, renamed].map((id) => getMeeting(id)))) as Meeting[]
    await renameMeeting(renamed, 'Typed meanwhile')
    const { out: r, states } = await watchState(() => backfillTitles(list))
    expect(r).toMatchObject({ done: 3, total: 3, titled: 1, failed: 0, skipped: 2, cancelled: false })
    expect(states.filter((s) => s.running).map((s) => s.progress?.done)).toEqual([0, 1, 2, 3])
    expect(states.at(-1)).toEqual({ running: false, progress: null, result: r, error: null })
    expect(backfillState().result).toEqual(r)
    expect(fileOf(a).title).toBe(REPLY)
    expect(fileOf(renamed).title).toBe('Typed meanwhile')
    expect(h.prompts).toHaveLength(1)
  })

  it('counts a meeting renamed while its request ran as skipped, not titled', async () => {
    const id = await meetingWith({ segments: talk() })
    const list = [(await getMeeting(id)) as Meeting]
    h.beforeReply = () => renameMeeting(id, 'Renamed meanwhile')
    const r = await backfillTitles(list)
    expect(r).toMatchObject({ done: 1, titled: 0, skipped: 1, failed: 0 })
    expect(fileOf(id).title).toBe('Renamed meanwhile')
  })

  it('stops after three failures in a row', async () => {
    const ids = [
      await meetingWith({ segments: talk() }),
      await meetingWith({ segments: talk() }),
      await meetingWith({ segments: talk() }),
      await meetingWith({ segments: talk() })
    ]
    const list = (await Promise.all(ids.map((id) => getMeeting(id)))) as Meeting[]
    h.reply = new Error('Synthetic: no balance')
    const r = await backfillTitles(list)
    expect(r).toMatchObject({ done: 3, failed: 3, titled: 0, stoppedBy: 'Synthetic: no balance' })
    expect(h.prompts).toHaveLength(3)
    expect(backfillState()).toMatchObject({ running: false, result: { stoppedBy: 'Synthetic: no balance' } })
  })

  it('stops when cancelled', async () => {
    const ids = [await meetingWith({ segments: talk() }), await meetingWith({ segments: talk() })]
    const list = (await Promise.all(ids.map((id) => getMeeting(id)))) as Meeting[]
    const { out: r } = await watchState(
      () => backfillTitles(list),
      (s) => {
        if ((s.progress?.done ?? 0) >= 1) cancelBackfill()
      }
    )
    expect(r).toMatchObject({ done: 1, titled: 1, cancelled: true })
    expect(fileOf(ids[1]).title).toBe(ids[1])
  })

  it('needs an API key, and sends nothing without one', async () => {
    const list = [(await getMeeting(await meetingWith({ segments: talk() }))) as Meeting]
    h.settings.notesApiKeys = {}
    await expect(backfillTitles(list)).rejects.toThrow()
    expect(h.prompts).toHaveLength(0)
    expect(backfillState()).toMatchObject({ running: false, result: null, error: expect.any(String) })
  })
})
