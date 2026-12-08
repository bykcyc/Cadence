import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { IPC } from '@shared/ipc'
import type { JobKind, TranscriptFile } from '@shared/types'
import {
  getMeeting,
  updateMeeting,
  meetingErrorText,
  meetingFolder,
  readArtifact,
  unreadableError
} from '../meetings'
import { getSettings } from '../settings'
import { normalizePartial, segmentsToText } from '../transcript'
import { formatDateTime } from '@shared/datetime'
import {
  NOTES_TIMEOUT_CUSTOM_MS,
  NOTES_TIMEOUT_MS,
  chatHeaders,
  checkContext,
  llmTarget,
  noReasoningFields,
  type LlmTarget
} from '../providers/chat'
import { effectiveNotesPrompt, fillNotesPrompt } from '@shared/notes'
import { broadcast } from '../broadcast'
import { mainLocale, mt } from '../i18n'
import { log } from '../logger'
import { describeRequestError, httpErrorText, logSafeBody, providerLabel, requestErrorText } from '../providers/llm-errors'
import { customServerLabel } from '@shared/llm'
import { SseReader, stripThinking } from '../providers/reply'
import { ProgressThrottle } from './progress-throttle'
import { markBusy, waitForJobRecovery } from './busy'
import { maybeAutoTitle } from './title'


const inFlight = new Set<string>()

/** Room for the notes themselves in the context check of a custom server, in tokens: notes of a long
 *  meeting run to about 1,000-1,500 words. */
const NOTES_REPLY_TOKENS = 2000

function progress(
  meetingId: string,
  status: 'running' | 'done' | 'error',
  message: string,
  percent?: number
): void {
  const kind: JobKind = 'notes'
  broadcast(IPC.jobProgressEvent, { meetingId, kind, status, message, percent })
}

/** The guard against a model that thinks without end: while no answer text has come, the thinking
 *  may run to about 90,000 characters (about 32,000 tokens of Russian) or 4 minutes from its first
 *  piece, whichever comes first. Normal thinking on notes is 2,000-22,000 tokens. The clock starts
 *  at the first piece of thinking, not at the request: a server on the user's own computer may read
 *  a long prompt for minutes first. */
export const NOTES_REASONING_GUARD_CHARS = 90_000
export const NOTES_REASONING_GUARD_MS = 240_000

type NotesReply =
  | { kind: 'notes'; content: string; truncated: boolean }
  /** No answer: the thinking ran past the guard ('guard'), or took the whole output limit ('length'). */
  | { kind: 'overthinking'; why: 'guard' | 'length'; chars: number; ms: number }

function overthinkingLog(r: Extract<NotesReply, { kind: 'overthinking' }>): string {
  const what = r.why === 'guard' ? 'thinking ran past the guard' : 'the output limit went on thinking'
  return `${what} (${r.chars} characters of thinking in ${Math.round(r.ms / 1000)} s, no answer text)`
}

/** One streamed notes request. `noReasoning`: the second try, with the thinking turned off; a
 *  provider that refuses the switch (400) gives the "thought too long" error then. */
async function requestNotes(meetingId: string, target: LlmTarget, prompt: string, noReasoning: boolean): Promise<NotesReply> {
  const { label } = target
  const started = Date.now()
  const res = await fetch(target.endpoint, {
    method: 'POST',
    headers: chatHeaders(target),
    body: JSON.stringify({
      model: target.model,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.3,
      ...(noReasoning ? noReasoningFields(target.provider) : {}),
      stream: true
    }),
    // Long meetings make a big prompt (whole transcript), so allow plenty of time; a server on the
    // user's own computer even more.
    signal: AbortSignal.timeout(target.custom ? NOTES_TIMEOUT_CUSTOM_MS : NOTES_TIMEOUT_MS)
  })

  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    // Raw provider response → log (without a moderation excerpt of the user's text); the user sees
    // a clean message (401 key, 402 balance, 403 refusal or content filter, 429, 5xx).
    log('warn', `${label} API ${res.status}: ${logSafeBody(detail)}`)
    if (noReasoning && res.status === 400) {
      log('warn', `notes: ${label} refused the request with the thinking off`)
      throw new Error(mt('notes.errOverthinking', { provider: providerLabel(label) }).trim())
    }
    const text = httpErrorText(label, res.status, detail)
    throw new Error(mt(text.key, text.vars).trim())
  }
  if (!res.body) throw new Error(mt('llm.errEmpty'))

  // Stream the response (OpenAI-style SSE: "data: {json}\n\n" deltas, ending "data: [DONE]").
  // The output length isn't known up front, so the % is an estimate against a typical notes
  // length, capped at 95% and snapped to 100% when the stream ends. The window gets it only when
  // the whole percent changes, at most 4 times a second (not once per token).
  const ESTIMATED_LEN = 1800
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  const sse = new SseReader(label)
  const throttle = new ProgressThrottle()
  let thinkingSince: number | null = null
  // Thinking so far: what the provider streams apart, plus, before the answer, text still inside a
  // local model's <think> tags.
  const thinking = (answer: string): number => sse.reasoningChars + (answer ? 0 : sse.text.length)
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    const failure = sse.push(decoder.decode(value, { stream: true }))
    if (failure) {
      // A failure after the 200 status comes inside the stream (OpenRouter: an error chunk, for
      // example a content filter of the upstream provider; any provider: a finish_reason such as
      // content_filter). The notes so far are cut off, so they are not saved as finished.
      log('warn', `${label} stream failed: ${failure.detail}`)
      void reader.cancel().catch(() => {})
      throw new Error(mt(failure.text.key, failure.text.vars).trim())
    }
    if (sse.done) {
      void reader.cancel().catch(() => {}) // [DONE]: anything after it is not read
      break
    }
    const answer = stripThinking(sse.text).trim()
    if (!answer) {
      const chars = thinking(answer)
      if (chars === 0) continue
      const now = Date.now()
      if (thinkingSince === null) {
        thinkingSince = now
        progress(meetingId, 'running', mt('notes.thinking'))
      }
      // The second try is guarded too: a server may ignore the switch.
      if (chars > NOTES_REASONING_GUARD_CHARS || now - thinkingSince > NOTES_REASONING_GUARD_MS) {
        void reader.cancel().catch(() => {})
        return { kind: 'overthinking', why: 'guard', chars, ms: now - started }
      }
      continue
    }
    const percent = Math.min(answer.length / ESTIMATED_LEN, 0.95)
    if (throttle.take(percent, Date.now())) progress(meetingId, 'running', mt('notes.generating'), percent)
  }
  const last = sse.push(decoder.decode())
  const ended = last ? { failure: last, end: 'incomplete' as const } : sse.end()
  if (ended.failure) {
    log('warn', `${label} stream failed: ${ended.failure.detail}`)
    throw new Error(mt(ended.failure.text.key, ended.failure.text.vars).trim())
  }
  // A stream that stopped without its end mark lost the rest of the notes on the way: an error,
  // nothing is saved. One that stopped at the model's output limit holds real notes without their
  // end: they are saved, marked as cut off (meeting.json "truncated", a notice above the notes).
  if (ended.end === 'incomplete') {
    const why = sse.endError('incomplete')
    log('warn', `${label} stream ended early: ${why.detail}`)
    throw new Error(mt(why.text.key, why.text.vars).trim())
  }
  const truncated = ended.end === 'truncated'
  // A local model that thinks anyway may put its thinking in front, in <think> tags: left out.
  const content = stripThinking(sse.text).trim()
  // The whole output limit went on thinking: no notes at all.
  if (truncated && !content) return { kind: 'overthinking', why: 'length', chars: thinking(content), ms: Date.now() - started }
  if (truncated) log('warn', `notes: ${meetingId}: the reply was cut off at the model's output limit (${sse.endError('truncated').detail}), saved marked as cut off`)
  if (!content) throw new Error(mt('llm.errEmpty', { provider: providerLabel(label) }))
  return { kind: 'notes', content, truncated }
}

/** How the provider of the settings is named in messages: its id, or a custom server's host. */
function notesLabel(): string {
  const s = getSettings()
  return s.notesProvider === 'custom' ? customServerLabel(s.customLlmUrl) : s.notesProvider
}

/** Makes the notes of a meeting. `autoTitle`: started by the user (the steps after a recording make
 *  the title themselves at their end): once the notes are done, an automatic title is made from them
 *  if that is on and the meeting has no title yet. */
export async function runNotes(meetingId: string, opts: { autoTitle?: boolean } = {}): Promise<void> {
  if (inFlight.has(meetingId)) return
  inFlight.add(meetingId)
  const release = markBusy(meetingId)
  let done = false
  try {
    // Statuses left over from a run that was cut short are fixed first (busy.ts, recover.ts).
    await waitForJobRecovery()
    const folder = meetingFolder(meetingId)
    const meeting = await getMeeting(meetingId)
    if (!meeting) throw new Error('meeting not found')
    // A meeting.json that cannot be read: nothing to make notes from, and nothing may be written.
    if (meeting.readError !== undefined) throw unreadableError(meeting)

    const settings = getSettings()
    // The address (custom server), the key (cloud providers) and the model: what is missing is said.
    const target = llmTarget(settings)
    const { label } = target

    // Prefer the diarized transcript, fall back to the plain one.
    const rel =
      meeting.artifacts.diarizedTranscript.status === 'done'
        ? meeting.artifacts.diarizedTranscript.path
        : meeting.artifacts.transcript.status === 'done'
          ? meeting.artifacts.transcript.path
          : null
    if (!rel) throw new Error(mt('tip.needTranscript'))

    await updateMeeting(meetingId, (m) => {
      m.artifacts.notes = { ...m.artifacts.notes, status: 'running', error: null }
    })
    broadcast(IPC.meetingsChangedEvent)
    progress(meetingId, 'running', mt('notes.generating'))

    const file = (await readArtifact(meetingId, rel)) as TranscriptFile | null
    if (!file || !Array.isArray(file.segments)) throw new Error(mt('notes.errReadTranscript'))
    // An empty transcript (every recognized part was silent): nothing to make notes from, and the
    // model would only make them up.
    if (file.segments.length === 0) throw new Error(mt('job.noSpeech'))
    // Notes from a transcript with gaps are marked too: notes.md alone doesn't show it (API.md).
    const fromPartial = normalizePartial(file.partial) !== undefined
    const transcriptText = segmentsToText(file.segments, meeting.speakers)

    const prompt = fillNotesPrompt(effectiveNotesPrompt(settings.notesPrompt, mainLocale()), {
      transcript: transcriptText,
      date: formatDateTime(meeting.createdAt, mainLocale()),
      title: meeting.title,
      participants: Object.values(meeting.speakers).join(', ')
    })

    // A custom server cuts a prompt longer than its context silently (Ollama: from its beginning),
    // which would give notes of the last part of the meeting only: such a request is not sent.
    if (target.custom) checkContext(settings, [prompt], NOTES_REPLY_TOKENS)

    // A model can think without end before it writes a word (DeepSeek V4.1 Flash on a long meeting:
    // 100-130 thousand tokens of thinking in a loop, 7 minutes, paid, and no notes). Then the notes
    // are asked for once more with the thinking turned off.
    let reply = await requestNotes(meetingId, target, prompt, false)
    if (reply.kind === 'overthinking') {
      log('warn', `notes: ${meetingId}: ${overthinkingLog(reply)}: asking once more with the thinking off`)
      progress(meetingId, 'running', mt('notes.retryNoReasoning'))
      reply = await requestNotes(meetingId, target, prompt, true)
      if (reply.kind === 'overthinking') {
        log('warn', `notes: ${meetingId}: without thinking too: ${overthinkingLog(reply)}`)
        throw new Error(
          mt(reply.why === 'length' ? 'llm.errTruncated' : 'notes.errOverthinking', { provider: providerLabel(label) }).trim()
        )
      }
    }
    const { content, truncated } = reply

    await writeFile(join(folder, 'notes.md'), content, 'utf8')

    await updateMeeting(meetingId, (m) => {
      m.artifacts.notes = {
        status: 'done',
        path: 'notes.md',
        model: target.model,
        completedAt: new Date().toISOString(),
        error: null,
        ...(fromPartial ? { partial: true } : {}),
        ...(truncated ? { truncated: true } : {})
      }
    })
    broadcast(IPC.meetingsChangedEvent)
    progress(meetingId, 'done', mt('job.done'), 1)
    done = true
  } catch (e) {
    let message = meetingErrorText(e)
    const provider = notesLabel()
    const failed = requestErrorText(provider, e) // no reply: timeout or network
    if (failed) {
      // The user sees the clean message; the cause (DNS, TLS, proxy, timeout) goes to main.log.
      log('warn', `notes: ${provider} request failed: ${describeRequestError(e)}`)
      message = mt(failed.key, failed.vars)
    } else if (e instanceof Error && /abort|timeout/i.test(e.message)) {
      message = mt('llm.errTimeout')
    }
    try {
      const m = await updateMeeting(meetingId, (m) => {
        m.artifacts.notes = { ...m.artifacts.notes, status: 'error', error: message }
      })
      if (m) broadcast(IPC.meetingsChangedEvent)
    } catch (err) {
      log('error', `notes: could not record the failure for ${meetingId}:`, err instanceof Error ? err.message : String(err))
    }
    progress(meetingId, 'error', message)
  } finally {
    inFlight.delete(meetingId)
    release()
  }
  if (done && opts.autoTitle) await maybeAutoTitle(meetingId)
}
