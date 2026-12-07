import type { CaptureError } from '@shared/types'

/** The chosen mic did not open and the default mic is used instead: which one was asked for, and why
 *  it failed (the original error). */
export interface MicFallback {
  requested: string
  name: string
  message: string
}

export interface MicOpenResult {
  stream: MediaStream
  /** null = the mic that was asked for (or the default one, when none is chosen) is open. */
  fallback: MicFallback | null
}

type GetUserMedia = (constraints: MediaStreamConstraints) => Promise<MediaStream>

/** Errors that mean "this device is not usable now", so the default mic is worth a try: it is gone or
 *  renamed (NotFoundError, or OverconstrainedError for an { exact } id that no longer matches), or it
 *  is busy or broken (NotReadableError). The last three names are Chromium's older aliases. A refused
 *  permission (NotAllowedError) applies to every mic and is not retried. */
const RETRY_WITH_DEFAULT = new Set([
  'OverconstrainedError',
  'NotFoundError',
  'NotReadableError',
  'ConstraintNotSatisfiedError',
  'DevicesNotFoundError',
  'TrackStartError'
])

/** A specific device id, opened with { exact }: anything but null, '' and 'default'. The
 *  'communications' pseudo-id is specific too (Windows' default communications device). */
export function isSpecificMic(deviceId: string | null): boolean {
  return !!deviceId && deviceId !== 'default'
}

/** Whether a failure to open `deviceId` should be retried once with the default mic. */
export function shouldRetryWithDefaultMic(deviceId: string | null, errorName: string): boolean {
  return isSpecificMic(deviceId) && RETRY_WITH_DEFAULT.has(errorName)
}

/** Name + message of a getUserMedia / getDisplayMedia failure (a DOMException, or Chromium's
 *  OverconstrainedError, which carries the offending constraint and often no message). */
export function mediaErrorInfo(err: unknown): CaptureError {
  if (err && typeof err === 'object') {
    const e = err as { name?: unknown; message?: unknown; constraint?: unknown }
    const name = typeof e.name === 'string' && e.name ? e.name : 'Error'
    let message = typeof e.message === 'string' ? e.message : ''
    if (typeof e.constraint === 'string' && e.constraint) {
      message = `${message ? `${message} ` : ''}(constraint: ${e.constraint})`
    }
    return { name, message }
  }
  return { name: 'Error', message: String(err) }
}

/** An Error with a DOMException-style name (TimeoutError, NotFoundError, ...). */
export function namedError(name: string, message: string): Error {
  const e = new Error(message)
  e.name = name
  return e
}

/** Wait for a device to open, at most `ms`. A getUserMedia / getDisplayMedia that never settles must
 *  not hold up a start: after `ms` this rejects with a TimeoutError, and a stream that still opens
 *  later is handed to `releaseLate` (to be stopped at once). */
export function openWithin<T>(
  opening: Promise<T>,
  ms: number,
  what: string,
  releaseLate: (late: T) => void
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      settled = true
      reject(namedError('TimeoutError', `the ${what} did not open within ${ms / 1000} s`))
    }, ms)
    opening.then(
      (value) => {
        if (settled) return releaseLate(value)
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      (err: unknown) => {
        if (settled) return // too late: the caller has moved on
        settled = true
        clearTimeout(timer)
        reject(err)
      }
    )
  })
}

/** The chosen mic failed, and then the default mic failed too. Named after the second failure; the
 *  message carries both. */
export class MicOpenError extends Error {
  constructor(
    readonly first: CaptureError,
    readonly second: CaptureError
  ) {
    super(
      `${second.message || '(no message)'} (default microphone; the selected one failed first with ` +
        `${first.name}: ${first.message || '(no message)'})`
    )
    this.name = second.name
  }
}

/** ASR-friendly mic constraints (no processing, mono); `deviceId` null = the default device. */
function micConstraints(deviceId: string | null): MediaTrackConstraints {
  const audio: MediaTrackConstraints = {
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
    channelCount: 1
  }
  if (deviceId) audio.deviceId = { exact: deviceId }
  return audio
}

const browserGetUserMedia: GetUserMedia = (constraints) =>
  navigator.mediaDevices.getUserMedia(constraints)

/** Open the chosen mic. If it is missing, renamed or busy, open the default mic instead and say so
 *  in `fallback` (with the original error). Any other failure, or a failing default mic, throws. */
export async function openMic(
  deviceId: string | null,
  getUserMedia: GetUserMedia = browserGetUserMedia
): Promise<MicOpenResult> {
  const specific = isSpecificMic(deviceId) ? deviceId : null
  try {
    return { stream: await getUserMedia({ audio: micConstraints(specific) }), fallback: null }
  } catch (err) {
    const first = mediaErrorInfo(err)
    if (!specific || !shouldRetryWithDefaultMic(specific, first.name)) throw err
    try {
      const stream = await getUserMedia({ audio: micConstraints(null) })
      return { stream, fallback: { requested: specific, ...first } }
    } catch (err2) {
      throw new MicOpenError(first, mediaErrorInfo(err2))
    }
  }
}

/** Acquire the system audio: Windows loopback of the default output device. Main answers every
 *  getDisplayMedia() with a screen and loopback audio (src/main/display-media.ts), so no picker shows
 *  and no click is needed, also for a re-open mid-recording. The screen video track that comes with
 *  it is stopped and removed at once. */
export async function getSystemStream(): Promise<MediaStream> {
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true })
  for (const track of stream.getVideoTracks()) {
    track.stop()
    stream.removeTrack(track)
  }
  return stream
}
