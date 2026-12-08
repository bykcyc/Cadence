import { describe, it, expect } from 'vitest'
import {
  attributeWords,
  cleanDiarization,
  diarizationFailed,
  joinPauses,
  nearestSpeaker,
  validTurns,
  NEMOTRON_SLOTS
} from './diar-post'

const t = (start: number, end: number, speaker: string) => ({ start, end, speaker })

describe('validTurns / joinPauses', () => {
  it('drops empty, reversed and non-finite turns and sorts the rest', () => {
    expect(validTurns([t(5, 6, 'A'), t(3, 3, 'B'), t(4, 2, 'B'), t(NaN, 1, 'C'), t(1, 2, 'B')])).toEqual([
      t(1, 2, 'B'),
      t(5, 6, 'A')
    ])
  })

  it('joins turns of one speaker up to 1 s apart, not across a longer pause', () => {
    expect(joinPauses([t(0, 2, 'A'), t(2.9, 4, 'A'), t(5.5, 6, 'A')])).toEqual([t(0, 4, 'A'), t(5.5, 6, 'A')])
  })

  it('joins over a short turn of someone else and keeps that turn', () => {
    expect(joinPauses([t(0, 2, 'A'), t(2.1, 2.6, 'B'), t(2.7, 4, 'A')])).toEqual([t(0, 4, 'A'), t(2.1, 2.6, 'B')])
  })
})

describe('nearestSpeaker', () => {
  it('picks the speaker whose turns are closest to the given one', () => {
    const segs = [t(0, 30, 'A'), t(30.5, 31, 'X'), t(31, 60, 'A'), t(100, 140, 'B')]
    expect(nearestSpeaker(segs, 'X')).toBe('A')
  })

  it('is null without another speaker', () => {
    expect(nearestSpeaker([t(0, 1, 'A')], 'A')).toBeNull()
  })
})

describe('cleanDiarization', () => {
  it('merges a speaker with less than 8 s of speech into its neighbour', () => {
    const r = cleanDiarization([t(0, 40, 'A'), t(40, 42, 'X'), t(45, 90, 'B'), t(90, 130, 'A')])
    expect(r.rawSpeakers).toBe(3)
    expect(r.merged).toEqual({ X: 'A' })
    expect(new Set(r.segments.map((s) => s.speaker))).toEqual(new Set(['A', 'B']))
  })

  it('keeps a quiet person with enough speech in a long meeting (absolute threshold, not a share)', () => {
    const segs = [t(0, 3000, 'A'), t(3000, 3012, 'Q'), t(3012, 6000, 'B')]
    const r = cleanDiarization(segs)
    expect(r.merged).toEqual({})
    expect(new Set(r.segments.map((s) => s.speaker)).size).toBe(3)
  })

  it('never merges away the only speaker', () => {
    const r = cleanDiarization([t(0, 2, 'A')])
    expect(r.segments).toEqual([t(0, 2, 'A')])
  })

  it('applies the chosen number of speakers by merging the smallest ones', () => {
    const segs = [t(0, 100, 'A'), t(100, 180, 'B'), t(180, 200, 'C'), t(200, 300, 'A'), t(300, 330, 'D')]
    const r = cleanDiarization(segs, { numSpeakers: 2 })
    const speakers = new Set(r.segments.map((s) => s.speaker))
    expect(speakers.size).toBe(2)
    expect(speakers.has('A')).toBe(true)
    expect(Object.keys(r.merged).sort()).toEqual(['C', 'D'])
  })

  it('a chain of merges points every label at its final target', () => {
    const segs = [t(0, 100, 'A'), t(100, 103, 'C'), t(103, 105, 'D'), t(105, 200, 'B')]
    const r = cleanDiarization(segs, { numSpeakers: 1 })
    const target = r.segments[0].speaker
    for (const to of Object.values(r.merged)) expect(to).toBe(target)
    expect(r.segments.every((s) => s.speaker === target)).toBe(true)
  })

  it('marks a result where every Nemotron slot is taken', () => {
    const segs = Array.from({ length: NEMOTRON_SLOTS }, (_, i) => t(i * 20, i * 20 + 15, `S${i}`))
    expect(cleanDiarization(segs, { slots: NEMOTRON_SLOTS }).slotsFull).toBe(true)
    expect(cleanDiarization(segs.slice(1), { slots: NEMOTRON_SLOTS }).slotsFull).toBe(false)
    expect(cleanDiarization(segs).slotsFull).toBe(false)
  })
})

describe('diarizationFailed', () => {
  it('fails on no turns and on one turn over the whole file', () => {
    expect(diarizationFailed([], 600)).toMatch(/no speaker/)
    expect(diarizationFailed([t(0, 598, 'A')], 600)).toMatch(/whole/)
  })

  it('passes a real split, and a single short recording with one speaker', () => {
    expect(diarizationFailed([t(0, 300, 'A'), t(300, 600, 'B')], 600)).toBeNull()
    expect(diarizationFailed([t(0, 30, 'A')], 30)).toBeNull()
  })
})

describe('attributeWords', () => {
  const words = [
    { start: 0.5, end: 0.9, word: 'one' },
    { start: 5.2, end: 5.6, word: 'two' },
    { start: 9.1, end: 9.4, word: 'three' }
  ]
  const turns = [t(0, 4, 'spk_1'), t(8, 10, 'spk_2')]

  it('gives each word the turn that overlaps it, or the nearest turn', () => {
    expect(attributeWords(words, turns)).toEqual(['spk_1', 'spk_1', 'spk_2'])
  })

  it('keeps "me" from the tracks and attributes only the others', () => {
    expect(attributeWords(words, turns, ['them', 'me', 'them'])).toEqual(['spk_1', 'me', 'spk_2'])
  })

  it('without turns: "them" when the tracks split, else one neutral speaker', () => {
    expect(attributeWords(words, [], ['me', 'them', 'them'])).toEqual(['me', 'them', 'them'])
    expect(attributeWords(words, [])).toEqual(['speaker', 'speaker', 'speaker'])
  })
})
