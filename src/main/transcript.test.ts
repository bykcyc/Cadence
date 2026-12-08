import { describe, it, expect } from 'vitest'
import {
  assignSpeaker,
  groupWords,
  normalizeDiarSegments,
  groupTaggedWords,
  segmentsToText,
  normalizePartial,
  partialFromAsr,
  formatRangesSec
} from './transcript'

describe('groupWords', () => {
  it('joins words within the gap and splits on long silence', () => {
    const segs = groupWords(
      [
        { start: 0, end: 0.5, word: 'hello' },
        { start: 0.6, end: 1.0, word: 'world' },
        { start: 5.0, end: 5.4, word: 'again' } // > 1.2s gap → new utterance
      ],
      'speaker'
    )
    expect(segs).toHaveLength(2)
    expect(segs[0]).toMatchObject({ speaker: 'speaker', text: 'hello world', start: 0, end: 1.0 })
    expect(segs[1].text).toBe('again')
  })

  it('returns nothing for empty input', () => {
    expect(groupWords([], 'speaker')).toEqual([])
  })

  it('splits a long continuous run at a sentence end (>= ~80 chars)', () => {
    const words =
      'This is a fairly long first sentence that should comfortably exceed eighty characters now.'.split(
        ' '
      )
    const n = words.length
    const all = [
      ...words.map((w, i) => ({ start: i * 0.3, end: i * 0.3 + 0.25, word: w })),
      { start: n * 0.3, end: n * 0.3 + 0.25, word: 'Second' },
      { start: n * 0.3 + 0.3, end: n * 0.3 + 0.55, word: 'sentence.' }
    ]
    const segs = groupWords(all, 'speaker')
    expect(segs).toHaveLength(2)
    expect(segs[0].text.endsWith('characters now.')).toBe(true)
    expect(segs[1].text).toBe('Second sentence.')
  })

  it('keeps short sentences together (does not over-split)', () => {
    const segs = groupWords(
      [
        { start: 0, end: 0.3, word: 'Hi.' },
        { start: 0.4, end: 0.7, word: 'Yo.' },
        { start: 0.8, end: 1.1, word: 'Sup.' }
      ],
      'speaker'
    )
    expect(segs).toHaveLength(1) // all short → one line (under the min length)
    expect(segs[0].text).toBe('Hi. Yo. Sup.')
  })
})

describe('word ends (the worker stretches each to the next word)', () => {
  // As the worker writes them: every end is the next word's start, across any pause.
  const stretched = [
    { start: 0.0, end: 0.4, word: 'one' },
    { start: 0.4, end: 0.88, word: 'two' },
    { start: 0.88, end: 11.2, word: 'three.' },
    { start: 11.2, end: 11.6, word: 'four' },
    { start: 11.6, end: 11.9, word: 'five' }
  ]

  it('sees the pause after a stretched word and splits there', () => {
    const segs = groupWords(stretched, 'speaker')
    expect(segs.map((s) => s.text)).toEqual(['one two three.', 'four five'])
    expect(segs[0].end).toBeCloseTo(1.48) // 0.88 + 0.6, not 11.2
  })

  it('does the same for tagged words', () => {
    const segs = groupTaggedWords(stretched.map((w) => ({ ...w, speaker: 'spk_1' })))
    expect(segs).toHaveLength(2)
  })
})

describe('assignSpeaker', () => {
  const turns = [
    { start: 0, end: 5, speaker: 'spk_1' },
    { start: 20, end: 30, speaker: 'spk_2' }
  ]

  it('takes the turn that overlaps the word most', () => {
    expect(assignSpeaker({ start: 1, end: 1.3, word: 'a' }, turns)).toBe('spk_1')
    expect(assignSpeaker({ start: 25, end: 25.3, word: 'b' }, turns)).toBe('spk_2')
  })

  it('gives a word outside every turn the nearest one, not the first', () => {
    expect(assignSpeaker({ start: 17, end: 17.5, word: 'c' }, turns)).toBe('spk_2')
    expect(assignSpeaker({ start: 18.5, end: 19.2, word: 'd' }, turns)).toBe('spk_2')
    expect(assignSpeaker({ start: 7, end: 7.4, word: 'e' }, turns)).toBe('spk_1')
  })

  it('judges a stretched word by its first 0.6 s', () => {
    // Stretched over the pause into spk_2's turn: it was said right after spk_1's turn.
    expect(assignSpeaker({ start: 5.2, end: 24, word: 'f' }, turns)).toBe('spk_1')
  })
})

describe('normalizeDiarSegments', () => {
  it('maps raw pyannote labels to spk_1.. in first-by-time order', () => {
    const { segments, speakers } = normalizeDiarSegments([
      { start: 2, end: 3, speaker: 'SPEAKER_01' },
      { start: 0, end: 1, speaker: 'SPEAKER_00' },
      { start: 4, end: 5, speaker: 'SPEAKER_01' }
    ])
    expect(speakers).toEqual(['spk_1', 'spk_2'])
    expect(segments.find((s) => s.start === 0)?.speaker).toBe('spk_1') // SPEAKER_00, earliest
    expect(segments.find((s) => s.start === 2)?.speaker).toBe('spk_2')
  })
})

describe('groupTaggedWords (diarized turn interleave)', () => {
  it('groups words by time, splitting on speaker change', () => {
    const segs = groupTaggedWords([
      { start: 0.0, end: 0.4, word: 'hi', speaker: 'spk_1' },
      { start: 0.5, end: 0.9, word: 'yo', speaker: 'spk_2' },
      { start: 1.0, end: 1.4, word: 'sup', speaker: 'spk_1' }
    ])
    expect(segs.map((s) => `${s.speaker}:${s.text}`)).toEqual(['spk_1:hi', 'spk_2:yo', 'spk_1:sup'])
  })

  it('sorts out-of-order words by start time', () => {
    const segs = groupTaggedWords([
      { start: 0.6, end: 1.0, word: 'b', speaker: 'spk_1' },
      { start: 0.0, end: 0.4, word: 'a', speaker: 'spk_1' }
    ])
    expect(segs[0].text).toBe('a b')
  })
})

describe('segmentsToText', () => {
  it('renders segments with their speaker labels', () => {
    const txt = segmentsToText(
      [
        { speaker: 'spk_1', start: 0, end: 1, text: 'hi' },
        { speaker: 'spk_2', start: 1, end: 2, text: 'yo' }
      ],
      { spk_1: 'Alice', spk_2: 'Bob' }
    )
    expect(txt).toBe('Alice: hi\nBob: yo')
  })

  it('falls back to the raw speaker id when no label is set', () => {
    const txt = segmentsToText([{ speaker: 'spk_2', start: 0, end: 1, text: 'x' }], {})
    expect(txt).toBe('spk_2: x')
  })
})

describe('partial transcripts', () => {
  it('reads the worker fields when some chunks failed', () => {
    expect(
      partialFromAsr({
        failed_chunks: 2,
        total_chunks: 37,
        failed_ranges: [
          [240, 360],
          [1200, 1320]
        ]
      })
    ).toEqual({
      failedChunks: 2,
      totalChunks: 37,
      failedRanges: [
        [240, 360],
        [1200, 1320]
      ]
    })
  })

  it('is undefined for a complete result (no fields) or zero failures', () => {
    expect(partialFromAsr({})).toBeUndefined()
    expect(partialFromAsr({ failed_chunks: 0, total_chunks: 5, failed_ranges: [] })).toBeUndefined()
  })

  it('rejects malformed input and drops bad ranges', () => {
    expect(normalizePartial(null)).toBeUndefined()
    expect(normalizePartial('x')).toBeUndefined()
    expect(normalizePartial({ failedChunks: '2', totalChunks: 3 })).toBeUndefined()
    expect(normalizePartial({ failedChunks: NaN, totalChunks: 3 })).toBeUndefined()
    expect(
      normalizePartial({
        failedChunks: 1,
        totalChunks: 3,
        failedRanges: [[0, 120], [5], 'x', [300, 200], [Infinity, 1]]
      })
    ).toEqual({ failedChunks: 1, totalChunks: 3, failedRanges: [[0, 120]] })
    // ranges missing entirely: still partial, just without positions
    expect(normalizePartial({ failedChunks: 1, totalChunks: 2 })).toEqual({
      failedChunks: 1,
      totalChunks: 2,
      failedRanges: []
    })
  })

  it('formats ranges in seconds for the log', () => {
    expect(
      formatRangesSec([
        [240, 360],
        [1200, 1320.5]
      ])
    ).toBe('240-360, 1200-1320.5')
  })
})
