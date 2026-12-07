import type { DictationCaptureCommand, DictationCaptureStart } from '@shared/types'
import { PCM_WORKLET_SOURCE } from './pcm-worklet'
import { openMic, type MicFallback } from './streams'
import { buildWav, floatToInt16, workletBlobUrl } from './wav'

const RATE = 16000
// Hard cap on one capture SEGMENT, enforced in the RENDERER independently of the main process. Even
// if start/stop ever desync, the mic can NEVER keep recording in the background beyond this. Main
// stops a hold-mode dictation at 5 min and cuts a toggle-mode one into segments every 4.5 min (a cut
// restarts this timer), so main always acts first; the small margin keeps it that way.
const MAX_CAPTURE_MS = 310_000

interface Capture {
  sessionId: number
  /** Index of the segment being recorded (main cuts a long toggle-mode dictation into segments). */
  segment: number
  ctx: AudioContext
  stream: MediaStream
  node: AudioWorkletNode
  source: MediaStreamAudioSourceNode
  sink: GainNode
  chunks: Int16Array[]
  pending: number
  /** Highest absolute sample of the current segment (0..1), for main.log. */
  peak: number
  maxTimer: ReturnType<typeof setTimeout> | null
}

/** A start still in flight (getUserMedia and the worklet are async). A newer start, or a stop for
 *  the same session, cancels it. */
interface PendingStart {
  sessionId: number
  segment: number
  cancelled: boolean
}

let capture: Capture | null = null
let pending: PendingStart | null = null

function teardown(cap: Capture): void {
  try {
    if (cap.maxTimer) clearTimeout(cap.maxTimer)
    cap.node.port.onmessage = null
    cap.node.disconnect()
    cap.source.disconnect()
    cap.sink.disconnect()
    cap.stream.getTracks().forEach((t) => t.stop())
    void cap.ctx.close()
  } catch {
    /* ignore */
  }
}

/** Hand over the audio recorded so far and start the next segment empty. */
function takeAudio(cap: Capture): { wav: ArrayBuffer; peak: number } {
  const pcm = new Int16Array(cap.pending)
  let offset = 0
  for (const chunk of cap.chunks) {
    pcm.set(chunk, offset)
    offset += chunk.length
  }
  const peak = cap.peak
  cap.chunks = []
  cap.pending = 0
  cap.peak = 0
  return { wav: buildWav(pcm, RATE), peak }
}

function send(
  sessionId: number,
  segment: number,
  final: boolean,
  audio: { wav: ArrayBuffer; peak: number } = { wav: buildWav(new Int16Array(0), RATE), peak: 0 }
): void {
  window.api.dictation.sendAudio(audio.wav, { sessionId, segment, final, peak: audio.peak })
}

/** Tell main that the selected mic did not open and the default one is recorded instead: main logs
 *  it with the session and tells the user (before, the press failed with "No access to the
 *  microphone"; now it records, maybe the wrong device). */
function reportFallback(sessionId: number, fallback: MicFallback, stream: MediaStream): void {
  window.api.dictation.sendFallback({
    sessionId,
    requested: fallback.requested.slice(0, 200),
    name: fallback.name,
    message: fallback.message.slice(0, 300),
    label: (stream.getAudioTracks()[0]?.label ?? '').slice(0, 120)
  })
}

/** Tell main why the capture did not start (its name and message go to main.log). */
function report(sessionId: number, deviceId: string | null, e: unknown): void {
  const err = e as { name?: unknown; message?: unknown } | null
  const message = err && typeof err.message === 'string' ? err.message : String(e)
  window.api.dictation.sendError({
    sessionId,
    name: err && typeof err.name === 'string' ? err.name : 'Error',
    message: message.slice(0, 300),
    deviceId
  })
}

function armSafetyCap(cap: Capture): void {
  if (cap.maxTimer) clearTimeout(cap.maxTimer)
  cap.maxTimer = setTimeout(() => {
    // Main did not cut or stop this segment in time: end the capture here, hand over its audio.
    if (capture !== cap) return
    capture = null
    const audio = takeAudio(cap)
    teardown(cap)
    window.api.dictation.sendLevel(0)
    send(cap.sessionId, cap.segment, true, audio)
  }, MAX_CAPTURE_MS)
}

async function start(cfg: DictationCaptureStart): Promise<void> {
  // A new session ALWAYS starts fresh. A leftover capture belongs to a finished session (main has
  // moved on and does not want its audio), and an older start still in flight is cancelled. (The
  // old `if (starting) return` dropped the NEW session's start instead: no capture, an empty result.)
  if (capture) {
    const old = capture
    capture = null
    teardown(old)
  }
  if (pending) pending.cancelled = true
  const me: PendingStart = { sessionId: cfg.sessionId, segment: 0, cancelled: false }
  pending = me
  let stream: MediaStream | null = null
  let ctx: AudioContext | null = null
  try {
    // The selected mic, or the default one when it is missing, renamed or busy (as for recordings).
    const opened = await openMic(cfg.micDeviceId)
    stream = opened.stream
    if (me.cancelled) {
      stream.getTracks().forEach((t) => t.stop())
      return
    }
    if (opened.fallback) reportFallback(cfg.sessionId, opened.fallback, stream)
    ctx = new AudioContext({ sampleRate: RATE })
    await ctx.audioWorklet.addModule(workletBlobUrl(PCM_WORKLET_SOURCE))
    const source = ctx.createMediaStreamSource(stream)
    const node = new AudioWorkletNode(ctx, 'pcm-capture')
    const sink = ctx.createGain()
    sink.gain.value = 0
    sink.connect(ctx.destination)
    const cap: Capture = {
      sessionId: cfg.sessionId,
      segment: me.segment, // a cut may have arrived while starting
      ctx,
      stream,
      node,
      source,
      sink,
      chunks: [],
      pending: 0,
      peak: 0,
      maxTimer: null
    }
    let levelEma = 0
    let lastLevelSent = 0
    let lastLevelValue = -1
    node.port.onmessage = (e: MessageEvent<Float32Array>): void => {
      const f = e.data
      const i16 = floatToInt16(f)
      cap.chunks.push(i16)
      cap.pending += i16.length
      // Live mic level for the overlay meter (RMS → 0..1, smoothed). Sent sparingly: at most
      // ~8/s and only on a meaningful change — a steady flood can starve the global-hotkey key-up.
      let sum = 0
      let peak = 0
      for (let i = 0; i < f.length; i++) {
        const v = f[i]
        sum += v * v
        const a = v < 0 ? -v : v
        if (a > peak) peak = a
      }
      if (peak > cap.peak) cap.peak = Math.min(1, peak)
      const rms = Math.sqrt(sum / Math.max(1, f.length))
      levelEma = levelEma * 0.7 + rms * 0.3
      const level = Math.max(0, Math.min(1, Math.sqrt(levelEma) * 3.2))
      const now = performance.now()
      if (now - lastLevelSent > 120 && Math.abs(level - lastLevelValue) > 0.04) {
        lastLevelSent = now
        lastLevelValue = level
        window.api.dictation.sendLevel(level)
      }
    }
    source.connect(node)
    node.connect(sink)
    // A stop (or a newer start) arrived while we were (asynchronously) starting → do NOT begin
    // capturing, or this capture would be orphaned with no stop coming for it. THIS was the bug that
    // recorded a whole meeting in the background after a quick start→stop double-press.
    if (me.cancelled) {
      teardown(cap)
      return
    }
    armSafetyCap(cap) // renderer-side safety cap
    capture = cap
  } catch (e) {
    // The microphone (or the audio graph) failed: release what was opened, and tell main, which
    // logs the error name and message (a renderer console line is lost in a packaged build). Also
    // for a start that was cancelled meanwhile: main only logs a failure of an older session.
    stream?.getTracks().forEach((t) => t.stop())
    if (ctx) void ctx.close().catch(() => {})
    report(cfg.sessionId, cfg.micDeviceId, e)
  } finally {
    if (pending === me) pending = null
  }
}

/** End the session's current segment and keep recording into the next one. */
function cut(cmd: DictationCaptureCommand): void {
  const cap = capture
  if (cap && cap.sessionId === cmd.sessionId) {
    const audio = takeAudio(cap)
    cap.segment = cmd.segment + 1
    armSafetyCap(cap)
    send(cmd.sessionId, cmd.segment, false, audio)
    return
  }
  if (pending && pending.sessionId === cmd.sessionId) pending.segment = cmd.segment + 1
  // Nothing was recorded for this segment: answer anyway, so main's segment list has no hole.
  send(cmd.sessionId, cmd.segment, false)
}

function stop(cmd: DictationCaptureCommand): void {
  if (pending && pending.sessionId === cmd.sessionId) pending.cancelled = true
  const cap = capture
  if (cap && cap.sessionId === cmd.sessionId) {
    capture = null
    window.api.dictation.sendLevel(0)
    const audio = cmd.discard ? null : takeAudio(cap)
    teardown(cap)
    if (audio) send(cmd.sessionId, cmd.segment, true, audio)
    return
  }
  // A stop never touches another session's capture. No capture of this session: it was stopped
  // while starting, or the microphone failed. Answer anyway (unless the audio is not wanted), so
  // main can finish the session instead of waiting for audio that never comes.
  if (!cmd.discard) send(cmd.sessionId, cmd.segment, true)
}

/** Register the dictation capture bridge. Call once at renderer startup. */
export function initDictationCapture(): void {
  window.api.dictation.onCaptureStart((cfg) => void start(cfg))
  window.api.dictation.onCaptureCut((cmd) => cut(cmd))
  window.api.dictation.onCaptureStop((cmd) => stop(cmd))
}
