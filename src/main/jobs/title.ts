// Automatic meeting titles. Once a meeting has a transcript (and its notes, when those are made after
// a recording), one short request to the LLM of the notes settings asks for a title naming its topic.
// Only for a meeting whose title is still its folder id and that the user has not renamed
// (titleSource 'user'): the user's titles are never replaced, except by "Make the title again".
// The folder name never changes: it is the meeting's id for bots (API.md).
// Nothing of the transcript, the notes or the title goes to main.log.

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { IPC } from '@shared/ipc'
import { currentApiKey, currentModel } from '@shared/notes'
import { llmSetupProblem } from '@shared/llm'
import type {
  Meeting,
  TitleBackfillResult,
  TitleBackfillState,
  TitleResult,
  TranscriptFile,
  TranscriptSegment
} from '@shared/types'
import {
  getMeeting,
  listMeetings,
  meetingErrorText,
  meetingFolder,
  readArtifact,
  unreadableError,
  updateMeeting
} from '../meetings'
import { isPlainFileName } from '../meeting-file'
import { chatComplete } from '../providers/chat'
import { getSettings } from '../settings'
import { broadcast } from '../broadcast'
import { mt } from '../i18n'
import { log } from '../logger'
import { markBusy } from './busy'

/** Fewer words than this (a test recording, silence): nothing to name, the date stays. */
export const MIN_WORDS = 50
/** The longest title kept, in characters. */
export const MAX_TITLE_CHARS = 70
/** How much of a transcript goes to the model, in characters (about 3,000 tokens). */
export const EXCERPT_CHARS = 10_000
/** How much of the notes goes to the model, in characters. */
const NOTES_CHARS = 8_000
/** The first minute of a meeting is mostly "can you hear me": left out when the rest has enough. */
const SKIP_FIRST_SEC = 60

const SYSTEM_PROMPT = [
  'You give a work meeting a short title.',
  'Reply with the title only: 3 to 7 words naming the main topic, in the language the text is in.',
  'No date, no quotes, no period at the end, no explanation.',
  'Avoid empty words like "meeting", "call" or "discussion" unless the title needs them.',
  'No long dashes (— or –): use a colon or a hyphen.',
  // Speech recognition writes product names and abbreviations as words ("один эс"): the right forms.
  'Write product names and abbreviations in their proper form, even where the speech recognition',
  'spelled them out as words: 1С (digit 1 and Cyrillic С), 1С:ERP, 1С:Бухгалтерия, 1С:УНФ,',
  '1С:Документооборот, ЗУП, УТ, БП, КА, Битрикс24 (for "один эс", "зуп", "у тэ", "бэ пэ",',
  '"битрикс двадцать четыре"); foreign services in Latin letters (Jira, Excel, Power BI).',
  'Only fix the form of such names, never translate them.'
].join(' ')

function wordCount(text: string): number {
  return text.match(/[\p{L}\p{N}]+/gu)?.length ?? 0
}

/** `text` from `from`, about `len` characters long, cut at word boundaries. */
function wordSlice(text: string, from: number, len: number): string {
  const start = Math.max(0, from)
  const end = Math.min(text.length, start + len)
  let piece = text.slice(start, end)
  if (start > 0) piece = piece.replace(/^\S*\s+/, '') // drop the cut first word
  if (end < text.length) piece = piece.replace(/\s+\S*$/, '') // drop the cut last word
  return piece.trim()
}

/**
 * What of a transcript goes to the model: its text without the first minute (unless the rest is too
 * short), whole when it fits in `budget` characters, otherwise three pieces from its beginning,
 * middle and end. Empty when the transcript has fewer than MIN_WORDS words.
 */
export function transcriptExcerpt(segments: Pick<TranscriptSegment, 'start' | 'text'>[], budget = EXCERPT_CHARS): string {
  const said = segments.filter((s) => typeof s.text === 'string' && s.text.trim())
  const join = (list: typeof said): string => list.map((s) => s.text.trim()).join(' ')
  const all = join(said)
  if (wordCount(all) < MIN_WORDS) return ''
  const later = join(said.filter((s) => typeof s.start === 'number' && s.start >= SKIP_FIRST_SEC))
  const text = wordCount(later) >= MIN_WORDS ? later : all
  if (text.length <= budget) return text
  const part = Math.floor(budget / 3)
  return [
    wordSlice(text, 0, part),
    wordSlice(text, Math.floor((text.length - part) / 2), part),
    wordSlice(text, text.length - part, part)
  ].join('\n…\n')
}

/** Replies that are not a title: a generic word, or the model saying it cannot. */
const GENERIC = new Set([
  'встреча',
  'совещание',
  'обсуждение',
  'созвон',
  'разговор',
  'рабочая встреча',
  'без названия',
  'название',
  'заголовок',
  'meeting',
  'work meeting',
  'discussion',
  'call',
  'conversation',
  'untitled',
  'no title',
  'title',
  'none',
  'n/a',
  'unknown'
])
const REFUSAL = /\b(?:i can(?:not|'t|’t)|i am unable|i'm unable|sorry|unable to)\b|не могу|невозможно|извините|к сожалению/i

/**
 * The title in a model's reply, cleaned: the first line after any thinking, without a "Title:"
 * label, markdown, quotes, a date or a final period, at most MAX_TITLE_CHARS characters (cut at a
 * word). Null for a reply that is not a usable title (empty, generic, a refusal, a sentence).
 */
export function cleanTitle(reply: string): string | null {
  let text = reply
  const think = text.lastIndexOf('</think>')
  if (think >= 0) text = text.slice(think + '</think>'.length)
  const line = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.replace(/[#*_`>\-\s]/g, '') !== '')
  if (!line) return null
  let t = line
    .replace(/^[#>\-*\s]+/, '')
    .replace(/^(?:\*\*)?(?:title|название|заголовок|тема)\s*[:：]\s*(?:\*\*)?/i, '')
    .replace(/[*_`]+/g, '')
    .trim()
  // Quotes around the whole title (one pair, of any kind), also with a period after them.
  t = t.replace(/[.。;:,…]+$/, '').trim()
  t = t.replace(/^["'«“„‘‚]+/, '').replace(/["'»”“’‘]+$/, '').trim()
  // No long dashes: one with spaces round it inside the title becomes a colon ("X — Y" -> "X: Y"),
  // any other one a hyphen ("5–10" -> "5-10").
  t = t.replace(/\s+[—–]\s+/g, ': ').replace(/[—–]/g, '-')
  // A date the model put in anyway.
  t = t
    .replace(/\b\d{4}-\d{2}-\d{2}(?:[ T_]\d{2}[:-]\d{2}(?:[:-]\d{2})?)?\b/g, '')
    .replace(/\b\d{1,2}[./]\d{1,2}[./]\d{2,4}\b/g, '')
    .replace(/\s*[-–—:,]\s*$/, '')
    .replace(/^\s*[-–—:,]\s*/, '')
  t = t.replace(/\s+/g, ' ').replace(/[.。;:,…]+$/, '').trim()
  if (!t) return null
  if (REFUSAL.test(t)) return null
  if (GENERIC.has(t.toLowerCase())) return null
  if (wordCount(t) > 12) return null // a sentence, not a title
  if ([...t].length > MAX_TITLE_CHARS) {
    const cut = [...t].slice(0, MAX_TITLE_CHARS).join('')
    const atWord = cut.replace(/\s+\S*$/, '')
    t = (atWord.length >= MAX_TITLE_CHARS / 2 ? atWord : cut).replace(/[\s,;:–—-]+$/, '')
  }
  return t
}

/** The meeting still has no title of its own: its title is its folder id, and the user did not
 *  rename it (also not back to the date). */
export function needsTitle(m: Pick<Meeting, 'id' | 'title' | 'titleSource'>): boolean {
  return m.title === m.id && m.titleSource !== 'user'
}

function hasText(m: Meeting): boolean {
  return (
    m.artifacts.transcript.status === 'done' ||
    m.artifacts.diarizedTranscript.status === 'done' ||
    m.artifacts.notes.status === 'done'
  )
}

/** What the title is made from: the notes when they are done, otherwise the transcript (by speakers
 *  first). Null when there is too little text. */
async function sourceText(m: Meeting): Promise<{ from: 'notes' | 'transcript'; text: string } | null> {
  const notes = m.artifacts.notes
  if (notes.status === 'done' && isPlainFileName(notes.path)) {
    const text = await readFile(join(meetingFolder(m.id), notes.path), 'utf8').catch(() => '')
    if (wordCount(text) >= MIN_WORDS) return { from: 'notes', text: text.trim().slice(0, NOTES_CHARS) }
  }
  for (const a of [m.artifacts.diarizedTranscript, m.artifacts.transcript]) {
    if (a.status !== 'done' || !a.path) continue
    const file = (await readArtifact(m.id, a.path)) as TranscriptFile | null
    if (!file || !Array.isArray(file.segments)) continue
    const text = transcriptExcerpt(file.segments)
    return text ? { from: 'transcript', text } : null
  }
  return null
}

function progress(meetingId: string, status: 'running' | 'done' | 'error', message: string): void {
  broadcast(IPC.jobProgressEvent, { meetingId, kind: 'title', status, message })
}

/** A meeting with too little text to name: not an error, the date stays. */
class TooShort extends Error {}

const inFlight = new Set<string>()

/**
 * Makes the title of one meeting. `force`: also for a meeting that has a title (the user asked for
 * a new one); otherwise only while needsTitle holds. The title is written only if the meeting's
 * title did not change while the request ran (a rename by the user meanwhile wins).
 */
export async function makeTitle(meetingId: string, opts: { force: boolean }): Promise<TitleResult> {
  if (inFlight.has(meetingId)) return { ok: false, error: mt('title.busy') }
  inFlight.add(meetingId)
  const release = markBusy(meetingId)
  progress(meetingId, 'running', mt('title.making'))
  try {
    const before = await getMeeting(meetingId)
    if (!before) throw new Error(mt('title.errNoMeeting'))
    if (before.readError !== undefined) throw unreadableError(before)
    if (!opts.force && !needsTitle(before)) {
      progress(meetingId, 'done', '')
      return { ok: true, title: before.title, kept: true }
    }
    const source = await sourceText(before)
    if (!source) throw new TooShort(mt('title.errTooShort'))
    const label = source.from === 'notes' ? 'Notes of the meeting' : 'Transcript of the meeting (pieces from its beginning, middle and end)'
    const reply = await chatComplete(`${label}:\n\n${source.text}`, {
      system: SYSTEM_PROMPT,
      temperature: 0.3,
      // The default model thinks before it answers (that counts here too): room for it, while the
      // title itself is a few words. Only what is used is paid for.
      maxTokens: 4000,
      // A model on the user's own server is asked not to think (minutes on a CPU for a few words).
      noReasoning: true,
      replyTokens: 100
    })
    const title = cleanTitle(reply)
    if (!title) throw new Error(mt('title.errUnusable'))
    let written = false
    const after = await updateMeeting(meetingId, (m) => {
      if (m.title !== before.title || (!opts.force && !needsTitle(m))) return false
      m.title = title
      m.titleSource = 'auto'
      written = true
    })
    if (!after) throw new Error(mt('title.errNoMeeting'))
    log('info', `title: ${meetingId} ${written ? `titled from the ${source.from}` : 'kept: its title changed meanwhile'}`)
    broadcast(IPC.meetingsChangedEvent)
    progress(meetingId, 'done', '')
    return written ? { ok: true, title: after.title } : { ok: true, title: after.title, kept: true }
  } catch (e) {
    const error = meetingErrorText(e)
    const tooShort = e instanceof TooShort
    // The message is the app's own text (or the provider's error, mapped): never the transcript.
    log(tooShort ? 'info' : 'warn', `title: ${meetingId} not titled: ${error}`)
    progress(meetingId, 'error', error)
    return tooShort ? { ok: false, error, tooShort } : { ok: false, error }
  } finally {
    inFlight.delete(meetingId)
    release()
  }
}

/** The i18n key of what the LLM provider still needs (server address, API key, model), or null. */
function setupProblem(): string | null {
  const s = getSettings()
  return llmSetupProblem(s, currentApiKey(s), currentModel(s))
}

/** After a transcript or notes are done: the title, if automatic titles are on and the meeting has
 *  none yet. Never throws. */
export async function maybeAutoTitle(meetingId: string): Promise<void> {
  try {
    const settings = getSettings()
    if (!settings.autoTitles) return
    const problem = setupProblem()
    if (problem) {
      log('info', `title: ${meetingId}: no automatic title, the LLM provider is not set up (${problem})`)
      return
    }
    const m = await getMeeting(meetingId)
    if (!m || m.readError !== undefined || !needsTitle(m) || !hasText(m)) return
    await makeTitle(meetingId, { force: false })
  } catch (e) {
    log('warn', `title: ${meetingId}: automatic title failed:`, e instanceof Error ? e.message : String(e))
  }
}

/** The meetings the one-off titling works on: still named by their date, with a transcript or
 *  notes, and a meeting.json that can be read. */
export async function untitledMeetings(): Promise<Meeting[]> {
  return (await listMeetings()).filter((m) => m.readError === undefined && needsTitle(m) && hasText(m))
}

/** After this many failures in a row the one-off titling stops: the cause is the same for every
 *  meeting (no balance, a wrong key) and each attempt costs a request. */
const STOP_AFTER_FAILURES = 3

let backfill: { cancelled: boolean } | null = null

const IDLE: TitleBackfillState = { running: false, progress: null, result: null, error: null }
let state: TitleBackfillState = IDLE
const stateListeners = new Set<(s: TitleBackfillState) => void>()

function setBackfillState(next: TitleBackfillState): void {
  state = next
  for (const fn of stateListeners) fn(state)
}

/** The one-off titling now: running and how far, or what the last run did. Kept here, not in the
 *  window, so Settings shows it again when it is opened anew while a run goes on. */
export function backfillState(): TitleBackfillState {
  return state
}

/** Calls `fn` on every change of backfillState; returns the function that stops it. */
export function onBackfillState(fn: (s: TitleBackfillState) => void): () => void {
  stateListeners.add(fn)
  return () => stateListeners.delete(fn)
}

/** The one-off ends before it starts: no meeting to name (a result with total 0), or no key or
 *  model (an error). */
export function backfillNotStarted(outcome: { result: TitleBackfillResult } | { error: string }): void {
  setBackfillState({ ...IDLE, ...outcome })
}

export function backfillRunning(): boolean {
  return backfill !== null
}

export function cancelBackfill(): void {
  if (backfill) backfill.cancelled = true
}

/**
 * Titles for the given meetings, one request at a time (the one-off for meetings recorded before
 * automatic titles). Stops when cancelled, or after STOP_AFTER_FAILURES failures in a row. A meeting
 * that got a title meanwhile, or has too little text, is skipped.
 */
export async function backfillTitles(meetings: Meeting[]): Promise<TitleBackfillResult> {
  if (backfill) throw new Error(mt('title.busy'))
  const run = { cancelled: false }
  backfill = run
  const result: TitleBackfillResult = {
    done: 0,
    total: meetings.length,
    titled: 0,
    failed: 0,
    skipped: 0,
    cancelled: false
  }
  const report = (): void => {
    const { done, total, titled, failed } = result
    setBackfillState({ running: true, progress: { done, total, titled, failed }, result: null, error: null })
  }
  let inARow = 0
  try {
    const problem = setupProblem()
    if (problem) throw new Error(mt(problem))
    report()
    log('info', `title: naming ${meetings.length} meetings without a title`)
    for (const m of meetings) {
      if (run.cancelled) {
        result.cancelled = true
        break
      }
      const before = await getMeeting(m.id)
      if (!before || !needsTitle(before)) {
        result.skipped++
      } else {
        const r = await makeTitle(m.id, { force: false })
        if (r.ok) {
          if (r.kept) result.skipped++
          else result.titled++
          inARow = 0
        } else if (r.tooShort) {
          result.skipped++
        } else {
          result.failed++
          inARow++
          if (inARow >= STOP_AFTER_FAILURES) {
            result.stoppedBy = r.error
            result.done++
            break
          }
        }
      }
      result.done++
      report()
    }
    log(
      'info',
      `title: naming done: ${result.titled} titled, ${result.failed} failed, ${result.skipped} skipped` +
        `${result.cancelled ? ', cancelled' : ''}${result.stoppedBy ? ', stopped after failures in a row' : ''}`
    )
    setBackfillState({ ...IDLE, result: { ...result } })
    return result
  } catch (e) {
    setBackfillState({ ...IDLE, error: e instanceof Error ? e.message : String(e) })
    throw e
  } finally {
    backfill = null
  }
}
