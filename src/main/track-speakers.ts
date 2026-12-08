/**
 * "Me / Others" from the two tracks of a recording, in seconds and without a model: the microphone
 * track carries the user's voice, the system track the others'. The microphone also hears the others
 * through the speakers (the echo), so "the mic is loud" is not enough (that rule worked only with
 * headphones). Instead the echo is estimated from the recording itself: how much of the system
 * sound, and how late, comes back in the microphone where only the others talk. A frame is the
 * user's when the microphone is clearly louder than that predicted echo; each word takes the
 * label of most of its frames, with hysteresis so a word in between keeps the label before it.
 *
 * Where it cannot work it says why instead of guessing: a system track that is all but silent (a
 * meeting in one room, nothing played), a silent microphone, or too little of the others alone to
 * measure the echo.
 *
 * Everything works on frame powers (mean square of samples in -1..1) of FRAME_SEC frames.
 */

export const FRAME_SEC = 0.1

/** A frame with less power than this (-50 dBFS) counts as silence on either track. */
const SILENT_POWER = 1e-5
/** The share of frames a track must have above silence for the split to make sense. */
const MIN_ACTIVE_SHARE = 0.03
/** The microphone's own noise is taken as its quietest frames (5th percentile), but never above
 *  -40 dBFS: a call with no pause at all would otherwise count speech as noise. */
const MAX_NOISE_FLOOR = 1e-4
/** Frames of the others alone needed to measure the echo (5 s). */
const MIN_ECHO_FRAMES = 50
/** How late the echo may come back in the microphone, in frames (output and input buffers). */
const MAX_LAG = 5
/** The microphone must beat the predicted echo by this factor (power; 4 = 6 dB) to be the user. */
const MARGIN = 4
/** Word scores (share of its frames that are the user's): at least HI is "me", at most LO is "them",
 *  in between keeps the label of the word before. */
const HI = 0.6
const LO = 0.3

export type TrackLabel = 'me' | 'them'

export type TrackSplit =
  | { ok: true; labels: TrackLabel[]; echo: EchoModel }
  | { ok: false; reason: 'system-silent' | 'mic-silent' | 'echo-unknown' }

export interface EchoModel {
  /** Power of the echo in the microphone per unit of system power. */
  gain: number
  /** Delay of the echo, in frames. */
  lag: number
  /** Frames the estimate came from. */
  frames: number
}

/** Mean square per frame of mono samples in -1..1. The last partial frame counts too. */
export function framePowers(samples: Float32Array, sampleRate: number, frameSec = FRAME_SEC): Float64Array {
  const size = Math.max(1, Math.round(sampleRate * frameSec))
  const out = new Float64Array(Math.ceil(samples.length / size))
  for (let f = 0; f < out.length; f++) {
    let sum = 0
    const end = Math.min(samples.length, (f + 1) * size)
    for (let i = f * size; i < end; i++) sum += samples[i] * samples[i]
    out[f] = sum / (end - f * size)
  }
  return out
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0
  const s = [...values].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(p * (s.length - 1))))]
}

function activeShare(p: Float64Array): number {
  let n = 0
  for (const v of p) if (v > SILENT_POWER) n++
  return p.length ? n / p.length : 0
}

/** The largest system power around frame t - lag (one frame either side: frame edges and jitter). */
function sysAround(sys: Float64Array, t: number, lag: number): number {
  let m = 0
  for (let k = t - lag - 1; k <= t - lag + 1; k++) if (k >= 0 && k < sys.length && sys[k] > m) m = sys[k]
  return m
}

/**
 * The echo of the system sound in the microphone. Taken from frames where the system plays: in most
 * of them only the others talk, so a low share (30th percentile) of mic/system is the echo, while
 * frames where the user talks too only raise the top. The delay is the one under which the two
 * tracks move together most (correlation of log powers). null when the system plays too little.
 */
export function estimateEcho(mic: Float64Array, sys: Float64Array): EchoModel | null {
  const n = Math.min(mic.length, sys.length)
  const active: number[] = []
  for (let t = 0; t < n; t++) if (sys[t] > SILENT_POWER * 10) active.push(t)
  if (active.length < MIN_ECHO_FRAMES) return null
  let best: { lag: number; corr: number } = { lag: 0, corr: -Infinity }
  for (let lag = 0; lag <= MAX_LAG; lag++) {
    const xs: number[] = []
    const ys: number[] = []
    for (const t of active) {
      if (t + lag >= n) continue
      xs.push(Math.log10(sys[t] + 1e-12))
      ys.push(Math.log10(mic[t + lag] + 1e-12))
    }
    const corr = correlation(xs, ys)
    if (corr > best.corr) best = { lag, corr }
  }
  const ratios: number[] = []
  for (const t of active) if (t + best.lag < n) ratios.push(mic[t + best.lag] / sys[t])
  return { gain: percentile(ratios, 0.3), lag: best.lag, frames: active.length }
}

function correlation(xs: number[], ys: number[]): number {
  const n = xs.length
  if (n < 2) return -Infinity
  const mx = xs.reduce((a, b) => a + b, 0) / n
  const my = ys.reduce((a, b) => a + b, 0) / n
  let sxy = 0
  let sxx = 0
  let syy = 0
  for (let i = 0; i < n; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my)
    sxx += (xs[i] - mx) ** 2
    syy += (ys[i] - my) ** 2
  }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : 0
}

/** 1 for each frame where the microphone is clearly louder than its noise and the predicted echo. */
export function userFrames(mic: Float64Array, sys: Float64Array, echo: EchoModel): Uint8Array {
  const floor = Math.min(MAX_NOISE_FLOOR, Math.max(SILENT_POWER, percentile(Array.from(mic), 0.05)))
  const out = new Uint8Array(mic.length)
  for (let t = 0; t < mic.length; t++) {
    const predicted = echo.gain * sysAround(sys, t, echo.lag)
    out[t] = mic[t] > MARGIN * (predicted + floor) ? 1 : 0
  }
  return out
}

/** A label per word from the user's frames (see HI and LO). `end` is the word's end as grouped
 *  (wordEnd in transcript.ts). */
export function labelWords(words: Array<{ start: number; end: number }>, user: Uint8Array): TrackLabel[] {
  let prev: TrackLabel = 'them'
  return words.map((w) => {
    const a = Math.max(0, Math.floor(w.start / FRAME_SEC))
    const b = Math.min(user.length - 1, Math.max(a, Math.ceil(w.end / FRAME_SEC) - 1))
    let sum = 0
    for (let f = a; f <= b; f++) sum += user[f] ?? 0
    const score = b >= a ? sum / (b - a + 1) : 0
    if (score >= HI) prev = 'me'
    else if (score <= LO) prev = 'them'
    return prev
  })
}

/** "Me / Others" for the words of a recording from the frame powers of its two tracks. */
export function splitByTracks(
  words: Array<{ start: number; end: number }>,
  mic: Float64Array,
  sys: Float64Array
): TrackSplit {
  if (activeShare(sys) < MIN_ACTIVE_SHARE) return { ok: false, reason: 'system-silent' }
  if (activeShare(mic) < MIN_ACTIVE_SHARE) return { ok: false, reason: 'mic-silent' }
  const echo = estimateEcho(mic, sys)
  if (!echo) return { ok: false, reason: 'echo-unknown' }
  return { ok: true, labels: labelWords(words, userFrames(mic, sys, echo)), echo }
}
