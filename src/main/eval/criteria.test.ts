import { describe, it, expect } from 'vitest'
import { judgeAsrCandidate, judgeDiarCandidate, judgeVad, type AsrSummary, type DiarSummary } from './criteria'
import { boundaryWer, pooledWer, wer } from './score'

const asr = (over: Partial<AsrSummary>): AsrSummary => ({
  config: 'x',
  wer: 0.2,
  perExcerpt: { a: 0.2, b: 0.2 },
  deletionsPerExcerpt: { a: 0.05, b: 0.05 },
  terms: 0.6,
  boundaryWer: 0.3,
  secPerHour: 40,
  failures: 0,
  ...over
})

describe('judgeAsrCandidate', () => {
  it('passes a clear winner', () => {
    const v = judgeAsrCandidate(asr({ wer: 0.12, perExcerpt: { a: 0.1, b: 0.14 }, secPerHour: 60 }), asr({}))
    expect(v.pass).toBe(true)
  })

  it('fails when one excerpt gets worse, terms drop or it is too slow', () => {
    const base = asr({})
    expect(judgeAsrCandidate(asr({ wer: 0.12, perExcerpt: { a: 0.05, b: 0.25 } }), base).pass).toBe(false)
    expect(judgeAsrCandidate(asr({ wer: 0.12, perExcerpt: { a: 0.1, b: 0.1 }, terms: 0.5 }), base).pass).toBe(false)
    expect(judgeAsrCandidate(asr({ wer: 0.12, perExcerpt: { a: 0.1, b: 0.1 }, secPerHour: 400 }), base).pass).toBe(false)
    expect(judgeAsrCandidate(asr({ wer: 0.18, perExcerpt: { a: 0.18, b: 0.18 } }), base).pass).toBe(false)
  })
})

describe('judgeVad', () => {
  it('passes when quality holds and the cuts improve', () => {
    expect(judgeVad(asr({ wer: 0.198, boundaryWer: 0.2 }), asr({})).pass).toBe(true)
  })

  it('fails when the VAD eats quiet speech in one excerpt', () => {
    const v = judgeVad(asr({ deletionsPerExcerpt: { a: 0.05, b: 0.09 } }), asr({}))
    expect(v.pass).toBe(false)
    expect(v.checks.find((c) => !c.pass)?.detail).toMatch(/^b:/)
  })
})

describe('judgeDiarCandidate', () => {
  const base: DiarSummary = { config: 'p31', failures: 0, attribution: 0.1, secPerHour: 130, peakVramMb: 4300, countErrors: [0, 1] }

  it('passes when better, or equal and much faster', () => {
    expect(judgeDiarCandidate({ ...base, attribution: 0.07 }, base).pass).toBe(true)
    expect(judgeDiarCandidate({ ...base, attribution: 0.105, secPerHour: 10 }, base).pass).toBe(true)
  })

  it('fails on any failed meeting, a wrong speaker count or too much video memory', () => {
    expect(judgeDiarCandidate({ ...base, attribution: 0.05, failures: 1 }, base).pass).toBe(false)
    expect(judgeDiarCandidate({ ...base, attribution: 0.05, countErrors: [3] }, base).pass).toBe(false)
    expect(judgeDiarCandidate({ ...base, attribution: 0.05, peakVramMb: 7000 }, base).pass).toBe(false)
    expect(judgeDiarCandidate({ ...base, attribution: null }, base).pass).toBe(false)
  })
})

describe('boundaryWer / pooledWer', () => {
  it('scores only the turns across a 120 s cut', () => {
    const ref = [
      { start: 100, end: 110, speaker: 'A', text: 'до разреза' },
      { start: 118, end: 124, speaker: 'A', text: 'через разрез' }
    ]
    const words = [
      { start: 101, end: 101.3, word: 'до' },
      { start: 102, end: 102.3, word: 'разреза' },
      { start: 119, end: 119.3, word: 'через' },
      { start: 120.1, end: 120.4, word: 'рез' }
    ]
    const r = boundaryWer(ref, words)
    expect(r.refWords).toBe(2)
    expect(r.substitutions).toBe(1)
  })

  it('pools errors over all reference words', () => {
    const p = pooledWer([wer('a b c d', 'a b c d'), wer('a b', 'a x')])
    expect(p.refWords).toBe(6)
    expect(p.wer).toBeCloseTo(1 / 6)
  })
})
