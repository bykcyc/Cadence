import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { IPC } from '@shared/ipc'
import type { JobKind, NotesProvider, TranscriptFile } from '@shared/types'
import { getMeeting, writeMeeting, meetingFolder, readArtifact } from '../meetings'
import { getSettings } from '../settings'
import { normalizePartial, segmentsToText } from '../transcript'
import { formatDateTime } from '@shared/datetime'
import { currentApiKey, currentModel } from '@shared/notes'
import { broadcast } from '../broadcast'
import { mt } from '../i18n'
import { log } from '../logger'
import { describeRequestError, httpErrorText, logSafeBody, requestErrorText } from '../providers/llm-errors'
import { readSseLine } from '../providers/reply'

const PROVIDER_ENDPOINTS: Record<NotesProvider, string> = {
  deepseek: 'https://api.deepseek.com/chat/completions',
  openrouter: 'https://openrouter.ai/api/v1/chat/completions',
  mistral: 'https://api.mistral.ai/v1/chat/completions'
}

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

export async function runNotes(meetingId: string): Promise<void> {
  if (inFlight.has(meetingId)) return
  inFlight.add(meetingId)
  const folder = meetingFolder(meetingId)
  try {
    const meeting = await getMeeting(meetingId)
    if (!meeting) throw new Error('meeting not found')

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

    meeting.artifacts.notes = { ...meeting.artifacts.notes, status: 'running', error: null }
    await writeMeeting(meeting)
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

    const prompt = settings.notesPrompt
      .replaceAll('{{transcript}}', transcriptText)
      .replaceAll('{{date}}', formatDateTime(meeting.createdAt))
      .replaceAll('{{title}}', meeting.title)
      .replaceAll('{{participants}}', Object.values(meeting.speakers).join(', '))

    const endpoint = PROVIDER_ENDPOINTS[settings.notesProvider]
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

    const updated = await getMeeting(meetingId)
    if (updated) {
      updated.artifacts.notes = {
        status: 'done',
        path: 'notes.md',
        model: currentModel(settings),
        completedAt: new Date().toISOString(),
        error: null,
        ...(fromPartial ? { partial: true } : {})
      }
      await writeMeeting(updated)
    }
    broadcast(IPC.meetingsChangedEvent)
    progress(meetingId, 'done', mt('job.done'), 1)
  } catch (e) {
    let message = e instanceof Error ? e.message : String(e)
    const provider = getSettings().notesProvider
    const failed = requestErrorText(provider, e) // no reply: timeout or network
    if (failed) {
      // The user sees the clean message; the cause (DNS, TLS, proxy, timeout) goes to main.log.
      log('warn', `notes: ${provider} request failed: ${describeRequestError(e)}`)
      message = mt(failed.key, failed.vars)
    } else if (e instanceof Error && /abort|timeout/i.test(e.message)) {
      message = mt('llm.errTimeout')
    }
    const m = await getMeeting(meetingId)
    if (m) {
      m.artifacts.notes = { ...m.artifacts.notes, status: 'error', error: message }
      await writeMeeting(m)
      broadcast(IPC.meetingsChangedEvent)
    }
    progress(meetingId, 'error', message)
  } finally {
    inFlight.delete(meetingId)
  }
}
