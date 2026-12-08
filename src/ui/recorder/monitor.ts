import { DEVICE_OPEN_TIMEOUT_MS } from '@shared/capture-alerts'
import { mediaErrorInfo, openMic, openSystemAudio, openWithin, type MicFallback } from './streams'

export interface LevelMonitor {
  stop: () => void
  hasMic: boolean
  hasSystem: boolean
  /** The chosen mic did not open, so the meter shows the default mic (same fallback as recording). */
  micFallback: MicFallback | null
}

function stopStream(stream: MediaStream | null): void {
  stream?.getTracks().forEach((t) => t.stop())
}

/** "Name: message" of a device failure, for the console (renderer warnings go to main.log). */
function failure(err: unknown): string {
  const { name, message } = mediaErrorInfo(err)
  return `${name}: ${message || '(no message)'}`
}

/** Live mic + system level meter that writes nothing to disk. Renderer-only. Each device gets the
 *  same bounded wait as in a recording: a getDisplayMedia that never settles must not keep the check
 *  (and the mic it already opened) running for good. A device that opens later is stopped at once. */
export async function startLevelMonitor(
  micDeviceId: string | null,
  allOutputs: boolean,
  onLevel: (level: { mic: number; system: number }) => void
): Promise<LevelMonitor> {
  const ctx = new AudioContext()
  let micStream: MediaStream | null = null
  let micFallback: MicFallback | null = null
  let systemStream: MediaStream | null = null
  try {
    const opened = await openWithin(openMic(micDeviceId), DEVICE_OPEN_TIMEOUT_MS, 'microphone', (late) =>
      stopStream(late.stream)
    )
    micStream = opened.stream
    micFallback = opened.fallback
    if (micFallback) {
      console.warn(
        `level check: the selected microphone did not open (${failure(micFallback)}), showing the default microphone`
      )
    }
  } catch (err) {
    console.warn(`level check: the microphone did not open (${failure(err)})`)
  }
  try {
    const system = await openWithin(openSystemAudio(allOutputs), DEVICE_OPEN_TIMEOUT_MS, 'system audio', (late) =>
      stopStream(late.stream)
    )
    systemStream = system.stream
    if (system.modeFallback) {
      console.warn(`level check: all output devices are not available (${system.modeFallback}), showing the default output`)
    }
  } catch (err) {
    console.warn(`level check: the system audio did not open (${failure(err)})`)
  }

  const makeAnalyser = (stream: MediaStream): AnalyserNode | null => {
    if (stream.getAudioTracks().length === 0) return null // e.g. a screen capture without audio
    const source = ctx.createMediaStreamSource(stream)
    const analyser = ctx.createAnalyser()
    analyser.fftSize = 1024
    source.connect(analyser)
    return analyser
  }

  const micAnalyser = micStream ? makeAnalyser(micStream) : null
  const systemAnalyser = systemStream ? makeAnalyser(systemStream) : null
  const buffer = new Float32Array(1024)

  const rms = (analyser: AnalyserNode | null): number => {
    if (!analyser) return 0
    analyser.getFloatTimeDomainData(buffer)
    let sum = 0
    for (let i = 0; i < buffer.length; i++) sum += buffer[i] * buffer[i]
    return Math.min(1, Math.sqrt(sum / buffer.length) * 3)
  }

  let raf = 0
  const tick = (): void => {
    onLevel({ mic: rms(micAnalyser), system: rms(systemAnalyser) })
    raf = requestAnimationFrame(tick)
  }
  tick()

  return {
    hasMic: !!micAnalyser,
    hasSystem: !!systemAnalyser,
    micFallback,
    stop: () => {
      cancelAnimationFrame(raf)
      stopStream(micStream)
      stopStream(systemStream)
      void ctx.close()
    }
  }
}
