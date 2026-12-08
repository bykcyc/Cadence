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
import { CHAT_ENDPOINTS } from '../providers/chat'
import { currentApiKey, currentModel, effectiveNotesPrompt, fillNotesPrompt } from '@shared/notes'
import { broadcast } from '../broadcast'
import { mainLocale, mt } from '../i18n'
import { log } from '../logger'
import { describeRequestError, httpErrorText, logSafeBody, requestErrorText } from '../providers/llm-errors'
import { readSseLine } from '../providers/reply'
import { markBusy, waitForJobRecovery } from './busy'
import { maybeAutoTitle } from './title'


const inFlight = new Set<string>()

function progress(
  meetingId: string,
  status: 'running' | 'done' | 'error',
  message: string,
  percent?: number
): void {
  const kind: JobKind = 'notes'
  broadcast(IPC.jobProgressEvent, { meetingId, kind, status, message, percent })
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
    const apiKey = currentApiKey(settings)
    if (!apiKey) {
      throw new Error(mt('llm.errNoApiKey'))
    }
    if (!currentModel(settings).trim()) {
      throw new Error(mt('llm.errNoModel'))
    }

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

    const endpoint = CHAT_ENDPOINTS[settings.notesProvider]
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'X-Title': 'Cadence'
      },
      body: JSON.stringify({
        model: currentModel(settings),
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.3,
        stream: true
      }),
      // Long meetings make a big prompt (whole transcript), so allow plenty of time.
      signal: AbortSignal.timeout(600_000)
    })

    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      // Raw provider response → log (without a moderation excerpt of the user's text); the user sees
      // a clean message (401 key, 402 balance, 403 refusal or content filter, 429, 5xx).
      log('warn', `${settings.notesProvider} API ${res.status}: ${logSafeBody(detail)}`)
      const text = httpErrorText(settings.notesProvider, res.status, detail)
      throw new Error(mt(text.key, text.vars).trim())
    }
    if (!res.body) throw new Error(mt('llm.errEmpty'))

    // Stream the response (OpenAI-style SSE: "data: {json}\n\n" deltas, ending "data: [DONE]").
    // The output length isn't known up front, so the % is an estimate against a typical notes
    // length, capped at 95% and snapped to 100% when the stream ends.
    const ESTIMATED_LEN = 1800
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let content = ''
    let streamDone = false
    while (!streamDone) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? '' // keep the last, possibly-partial line for the next chunk
      for (const raw of lines) {
        const item = readSseLine(settings.notesProvider, raw)
        if (item.kind === 'done') {
          streamDone = true
          break
        }
        if (item.kind === 'failure') {
          // A failure after the 200 status comes inside the stream (OpenRouter: an error chunk, for
          // example a content filter of the upstream provider; any provider: a finish_reason such as
          // content_filter). The notes so far are cut off, so they are not saved as finished.
          log('warn', `${settings.notesProvider} stream failed: ${item.failure.detail}`)
          void reader.cancel().catch(() => {})
          throw new Error(mt(item.failure.text.key, item.failure.text.vars).trim())
        }
        if (item.kind === 'text') {
          content += item.text
          progress(
            meetingId,
            'running',
            mt('notes.generating'),
            Math.min(content.length / ESTIMATED_LEN, 0.95)
          )
        }
      }
    }
    content = content.trim()
    if (!content) throw new Error(mt('llm.errEmpty'))

    await writeFile(join(folder, 'notes.md'), content, 'utf8')

    await updateMeeting(meetingId, (m) => {
      m.artifacts.notes = {
        status: 'done',
        path: 'notes.md',
        model: currentModel(settings),
        completedAt: new Date().toISOString(),
        error: null,
        ...(fromPartial ? { partial: true } : {})
      }
    })
    broadcast(IPC.meetingsChangedEvent)
    progress(meetingId, 'done', mt('job.done'), 1)
    done = true
  } catch (e) {
    let message = meetingErrorText(e)
    const provider = getSettings().notesProvider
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
