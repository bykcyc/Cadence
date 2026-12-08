// Pure helpers of the dictation session in dictation.ts (no Electron imports, so they are
// unit-tested).

/** What to do with a piece of audio from the recorder. Only the current session's audio counts: a
 *  late segment of an older session, or one already received, must never end, overwrite or paste
 *  into a newer session (on 2026-12-04 a stale empty result ended a new dictation). */
export type AudioVerdict = 'accept' | 'stale' | 'duplicate'

export interface SessionAudioState {
  id: number
  /** false once the session has its last segment and is producing its result */
  accepting: boolean
  hasSegment: (segment: number) => boolean
}

export function audioVerdict(
  current: SessionAudioState | null,
  meta: { sessionId?: unknown; segment?: unknown } | null | undefined
): AudioVerdict {
  if (!meta || typeof meta.sessionId !== 'number' || typeof meta.segment !== 'number') return 'stale'
  if (!current || current.id !== meta.sessionId || !current.accepting) return 'stale'
  return current.hasSegment(meta.segment) ? 'duplicate' : 'accept'
}

export type SessionPhase = 'recording' | 'stopping' | 'finishing'

/** Why the page that captures the audio (the main window's renderer) cannot take a dictation start
 *  now, or null when it can. 'crashed': its process is gone (it is reloaded a second later, or not
 *  at all after a second crash within a minute). 'loading': it has not registered its capture bridge
 *  yet (at launch, or while that reload runs), so a start sent to it would be dropped. Either way the
 *  press would record nothing, and it used to end as an empty "done", or 15 s after the stop as
 *  "no audio came from the microphone". */
export function captureUnavailable(page: { crashed: boolean; ready: boolean }): 'crashed' | 'loading' | null {
  if (page.crashed) return 'crashed'
  return page.ready ? null : 'loading'
}

/** What losing the capture page (its process crashed or was killed, or it was loaded anew) does to
 *  the running dictation. Nothing once all its audio is in main ('finishing'), or when its capture
 *  never started (it shows its own error). Otherwise it ends at once: with the `received` segments,
 *  the rest counted as lost ('deliver'), or as an error when none arrived ('fail'). Waiting is no
 *  use: the reloaded page answers the cuts and the stop of a session it never saw with empty audio,
 *  which ended a long dictation as a clean "done" with everything after the crash silently gone. */
export function captureLossAction(
  phase: SessionPhase,
  captureStarted: boolean,
  received: number
): 'none' | 'deliver' | 'fail' {
  if (phase === 'finishing' || !captureStarted) return 'none'
  return received > 0 ? 'deliver' : 'fail'
}

/** What a quit would cut short: a dictation still recording, or one being finished whose text is
 *  not saved yet. Null when its text is in the history already, or when its capture never started
 *  (nothing to keep). */
export function quitPhase(
  phase: SessionPhase,
  delivered: boolean,
  captureStarted: boolean
): 'recording' | 'finishing' | null {
  if (delivered || !captureStarted) return null
  return phase === 'recording' ? 'recording' : 'finishing'
}

/** The text of segments 0..`last` recognized so far, in order, and how many of them have no result
 *  yet: what a quit keeps of a dictation that could not finish. */
export function recognizedSoFar(texts: Map<number, string>, last: number): { text: string; missing: number } {
  const parts: string[] = []
  let missing = 0
  for (let i = 0; i <= last; i++) {
    const text = texts.get(i)
    if (text === undefined) missing++
    else parts.push(text)
  }
  return { text: joinSegmentTexts(parts), missing }
}

/** i18n key of the line under the overlay icon while a dictation records or is recognized, or null
 *  for none: that the speech model is still loading (a cold start) comes first, then that the
 *  default microphone is recorded because the selected one did not open. While it records, the
 *  loading line also says to speak: the audio is kept from the press, nobody has to wait. */
export function sessionCaptionKey(modelLoading: boolean, micFallback: boolean, recording = false): string | null {
  if (modelLoading) return recording ? 'dictation.modelLoadingSpeak' : 'dictation.modelLoading'
  return micFallback ? 'dictation.capDefaultMic' : null
}

/** Whole seconds left before `deadline`, but only within its last `windowMs` (the overlay counts
 *  down from 4:30 of a 5-minute cap); null before that. Never below 0. */
export function countdownSeconds(deadline: number, now: number, windowMs: number): number | null {
  const left = deadline - now
  if (left > windowMs) return null
  return Math.max(0, Math.ceil(left / 1000))
}

/** A press right after an auto-stop was most likely meant to stop the dictation that had just
 *  stopped by itself, so it must not start a new one. */
export function withinAutoStopGuard(lastAutoStopAt: number, now: number, guardMs: number): boolean {
  if (lastAutoStopAt <= 0) return false
  const since = now - lastAutoStopAt
  return since >= 0 && since < guardMs
}

/** The recognized texts of a long dictation's segments, in order, joined with one space. */
export function joinSegmentTexts(parts: string[]): string {
  return parts
    .map((p) => p.trim())
    .filter(Boolean)
    .join(' ')
}

/** The segment texts of a long dictation grouped, in order, into parts of at most `maxChars`
 *  characters for the LLM step (one request per part). A part holds whole segments, so a single
 *  segment longer than `maxChars` is a part of its own; a short dictation is one part, the same
 *  text joinSegmentTexts gives. Empty texts are skipped. */
export function groupForLlm(texts: string[], maxChars: number): string[] {
  const parts: string[] = []
  let current = ''
  for (const text of texts.map((t) => t.trim()).filter(Boolean)) {
    if (current && current.length + 1 + text.length > maxChars) {
      parts.push(current)
      current = text
    } else {
      current = current ? `${current} ${text}` : text
    }
  }
  if (current) parts.push(current)
  return parts
}

/** `fn` over `items` with at most `limit` calls running at once; the results keep the items' order. */
export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const out: R[] = new Array<R>(items.length)
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i], i)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker))
  return out
}

/** `text` ending as a full sentence, so another sentence can follow it in the same notice. */
export function asSentence(text: string): string {
  const t = text.trim()
  if (!t || /[.!?…。！？।]$/.test(t)) return t
  if (/[぀-ヿ㐀-鿿]$/.test(t)) return `${t}。` // Chinese / Japanese
  if (/[ऀ-ॿ]$/.test(t)) return `${t}।` // Devanagari (Hindi)
  return `${t}.`
}

/** Length in seconds of a PCM WAV made by the recorder (16-bit, 44-byte header); 0 when empty. */
export function wavSeconds(buffer: ArrayBuffer): number {
  if (buffer.byteLength <= 44) return 0
  const view = new DataView(buffer)
  const channels = view.getUint16(22, true) || 1
  const rate = view.getUint32(24, true)
  return rate > 0 ? (buffer.byteLength - 44) / 2 / channels / rate : 0
}
