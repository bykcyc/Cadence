import { translate, type Locale } from '@shared/i18n'
import { PCM_WORKLET_SOURCE } from './pcm-worklet'
import { getMicStream } from './streams'
import { buildWav, floatToInt16, workletBlobUrl } from './wav'

const RATE = 16000
// Hard cap on a single capture, enforced in the RENDERER independently of the main process. Even
// if start/stop ever desync, the mic can NEVER keep recording in the background beyond this.
const MAX_CAPTURE_MS = 300_000

interface Capture {
  ctx: AudioContext
  stream: MediaStream
  node: AudioWorkletNode
  source: MediaStreamAudioSourceNode
  sink: GainNode
  chunks: Int16Array[]
  pending: number
  maxTimer: ReturnType<typeof setTimeout> | null
}

let capture: Capture | null = null
let starting = false // start() is mid-flight (getUserMedia + worklet are async)
let stopRequested = false // a stop arrived — possibly WHILE start() was still in flight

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

async function start(micDeviceId: string | null): Promise<void> {
  if (starting) return
  // A new capture ALWAYS starts fresh — tear down any leftover capture instead of keeping a stale
  // one alive (the old `if (capture) return` could keep an orphaned capture recording forever).
  if (capture) {
    const old = capture
    capture = null
    teardown(old)
  }
  starting = true
  stopRequested = false
  try {
    let stream: MediaStream
    try {
      stream = await getMicStream(micDeviceId)
    } catch {
      window.api.dictation.sendError(
        translate((document.documentElement.lang || 'en') as Locale, 'error.noMic')
      )
      return
    }
    const ctx = new AudioContext({ sampleRate: RATE })
    await ctx.audioWorklet.addModule(workletBlobUrl(PCM_WORKLET_SOURCE))
    const source = ctx.createMediaStreamSource(stream)
    const node = new AudioWorkletNode(ctx, 'pcm-capture')
    const sink = ctx.createGain()
    sink.gain.value = 0
    sink.connect(ctx.destination)
    const cap: Capture = {
      ctx,
      stream,
      node,
      source,
      sink,
      chunks: [],
      pending: 0,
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
      for (let i = 0; i < f.length; i++) sum += f[i] * f[i]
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
    // A stop arrived while we were (asynchronously) starting → do NOT begin capturing, or this
    // capture would be orphaned with no stop coming for it. THIS was the bug that recorded a whole
    // meeting in the background after a quick start→stop double-press.
    if (stopRequested) {
      teardown(cap)
      return
    }
    cap.maxTimer = setTimeout(() => void stop(), MAX_CAPTURE_MS) // renderer-side safety cap
    capture = cap
  } finally {
    starting = false
  }
}

async function stop(): Promise<void> {
  stopRequested = true
  window.api.dictation.sendLevel(0)
  if (!capture) {
    // Nothing to stop, OR start() is still mid-flight (it will see stopRequested and abort). Send
    // empty audio so the main process can finish its pending session.
    window.api.dictation.sendAudio(buildWav(new Int16Array(0), RATE))
    return
  }
  const cap = capture
  capture = null
  const pcm = new Int16Array(cap.pending)
  let offset = 0
  for (const chunk of cap.chunks) {
    pcm.set(chunk, offset)
    offset += chunk.length
  }
  teardown(cap)
  window.api.dictation.sendAudio(buildWav(pcm, RATE))
}

/** Register the dictation capture bridge. Call once at renderer startup. */
export function initDictationCapture(): void {
  window.api.dictation.onCaptureStart((cfg) => void start(cfg.micDeviceId))
  window.api.dictation.onCaptureStop(() => void stop())
}
