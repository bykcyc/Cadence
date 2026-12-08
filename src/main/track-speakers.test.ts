import { describe, it, expect } from 'vitest'
import { FRAME_SEC, estimateEcho, framePowers, labelWords, splitByTracks } from './track-speakers'

// Synthetic frame powers of a 60 s call: the others talk in 0-10, 20-30 and 40-50 s, the user in
// 10-20, 30-40 and 50-60 s. A fixed pseudo-random sequence varies the loudness.
const FRAMES = 600
let seed = 1
const rand = (): number => {
  seed = (seed * 16807) % 2147483647
  return seed / 2147483647
}
const othersTalk = (t: number): boolean => Math.floor((t * FRAME_SEC) / 10) % 2 === 0

function call(opts: { echo: number; lag?: number; others?: number; user?: number; liveRoom?: boolean }): {
  mic: Float64Array
  sys: Float64Array
} {
  seed = 7
  const sys = new Float64Array(FRAMES)
  const mic = new Float64Array(FRAMES)
  for (let t = 0; t < FRAMES; t++) {
    sys[t] = 1e-7 + (!opts.liveRoom && othersTalk(t) ? (opts.others ?? 1e-2) * (0.3 + 0.7 * rand()) : 0)
  }
  for (let t = 0; t < FRAMES; t++) {
    const echo = t >= (opts.lag ?? 0) ? opts.echo * (0.8 + 0.4 * rand()) * sys[t - (opts.lag ?? 0)] : 0
    const user = othersTalk(t) ? 0 : (opts.user ?? 2e-3) * (0.3 + 0.7 * rand())
    mic[t] = 1e-7 + echo + user
  }
  return { mic, sys }
}

/** A word every 0.5 s, each 0.4 s long; the expected label is who talks then. */
const words = Array.from({ length: FRAMES * FRAME_SEC * 2 }, (_, i) => ({ start: i * 0.5, end: i * 0.5 + 0.4 }))
const truth = words.map((w) => (othersTalk(Math.floor(w.start / FRAME_SEC)) ? 'them' : 'me'))

function accuracy(labels: string[]): number {
  return labels.filter((l, i) => l === truth[i]).length / labels.length
}

describe('splitByTracks', () => {
  it('separates the user from the others with headphones (no echo)', () => {
    const { mic, sys } = call({ echo: 0 })
    const r = splitByTracks(words, mic, sys)
    expect(r.ok).toBe(true)
    if (r.ok) expect(accuracy(r.labels)).toBe(1)
  })

  it('separates them with speakers: a quiet echo, coming back 0.2 s late', () => {
    const { mic, sys } = call({ echo: 0.05, lag: 2 })
    const r = splitByTracks(words, mic, sys)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.echo.lag).toBe(2)
    expect(accuracy(r.labels)).toBeGreaterThanOrEqual(0.97)
  })

  it('separates them with loud speakers, where the echo is louder than the user', () => {
    const { mic, sys } = call({ echo: 0.5, lag: 1 })
    const r = splitByTracks(words, mic, sys)
    expect(r.ok).toBe(true)
    if (r.ok) expect(accuracy(r.labels)).toBeGreaterThanOrEqual(0.97)
  })

  it('says why instead of guessing', () => {
    const room = call({ echo: 0, liveRoom: true })
    expect(splitByTracks(words, room.mic, room.sys)).toEqual({ ok: false, reason: 'system-silent' })
    const { sys } = call({ echo: 0 })
    expect(splitByTracks(words, new Float64Array(FRAMES).fill(1e-8), sys)).toEqual({ ok: false, reason: 'mic-silent' })
  })
})

describe('estimateEcho', () => {
  it('finds the gain and the delay of the echo', () => {
    const { mic, sys } = call({ echo: 0.1, lag: 3 })
    const e = estimateEcho(mic, sys)
    expect(e?.lag).toBe(3)
    expect(e?.gain).toBeGreaterThan(0.08)
    expect(e?.gain).toBeLessThan(0.12)
  })

  it('needs at least 5 s of system sound', () => {
    const sys = new Float64Array(FRAMES).fill(1e-7)
    for (let t = 0; t < 40; t++) sys[t] = 1e-2
    expect(estimateEcho(new Float64Array(FRAMES).fill(1e-7), sys)).toBeNull()
  })
})

describe('labelWords', () => {
  it('keeps the label of the word before for an unclear word', () => {
    const user = new Uint8Array(30)
    user.fill(1, 0, 10) // 0-1 s: the user
    user.fill(1, 10, 15) // 1-1.5 s half: unclear
    const labels = labelWords(
      [
        { start: 0, end: 0.9 },
        { start: 1.0, end: 2.0 }, // half of its frames: keeps "me"
        { start: 2.0, end: 2.9 }
      ],
      user
    )
    expect(labels).toEqual(['me', 'me', 'them'])
  })
})

describe('framePowers', () => {
  it('gives the mean square of each frame', () => {
    const s = new Float32Array(4800).fill(0.5) // 0.1 s at 48 kHz
    s.fill(0, 2400)
    const p = framePowers(s, 48000, 0.05)
    expect(Array.from(p)).toEqual([0.25, 0])
  })
})
