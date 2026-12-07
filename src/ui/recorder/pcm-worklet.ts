// AudioWorkletProcessor source, loaded into the audio thread via a Blob URL.
// Forwards each 128-sample frame (downmixed to mono) to the main thread.
// processorOptions.fillSilence (meeting capture): a frame whose input has no channels (no source
// connected, or one that stopped delivering) is forwarded as zeros instead of skipped, so the track
// keeps exactly one frame per render quantum and stays sample-aligned with the other track.
export const PCM_WORKLET_SOURCE = `
class PCMCapture extends AudioWorkletProcessor {
  constructor(options) {
    super()
    this.fillSilence = !!(options && options.processorOptions && options.processorOptions.fillSilence)
  }
  process(inputs, outputs) {
    const input = inputs[0]
    if (input && input.length > 0 && input[0]) {
      const ch0 = input[0]
      let out
      if (input.length > 1 && input[1]) {
        const ch1 = input[1]
        out = new Float32Array(ch0.length)
        for (let i = 0; i < ch0.length; i++) out[i] = (ch0[i] + ch1[i]) * 0.5
      } else {
        out = new Float32Array(ch0)
      }
      this.port.postMessage(out, [out.buffer])
    } else if (this.fillSilence) {
      const ref = outputs[0] && outputs[0][0]
      const out = new Float32Array(ref ? ref.length : 128)
      this.port.postMessage(out, [out.buffer])
    }
    return true
  }
}
registerProcessor('pcm-capture', PCMCapture)
`
