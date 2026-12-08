import { describe, it, expect } from 'vitest'
import { attributionErrors, bestLabelMap, labelsBetween, normalizeWords, termRecall, wer } from './score'

describe('normalizeWords', () => {
  it('lower case, ё as е, no punctuation, C++ and C# kept', () => {
    expect(normalizeWords('Ёлка, «Jira»! Какой-то C++ и C#… don’t')).toEqual([
      'елка',
      'jira',
      'какой',
      'то',
      'c++',
      'и',
      'c#',
      'dont'
    ])
  })
})

describe('wer', () => {
  it('counts substitutions, deletions and insertions', () => {
    const r = wer('раз два три четыре', 'раз два пять четыре шесть')
    expect(r.substitutions).toBe(1)
    expect(r.insertions).toBe(1)
    expect(r.deletions).toBe(0)
    expect(r.wer).toBeCloseTo(0.5)
  })

  it('is 0 for the same text in another case and punctuation', () => {
    expect(wer('Привет, мир.', 'привет мир').wer).toBe(0)
  })

  it('handles empty sides', () => {
    expect(wer('', '').wer).toBe(0)
    expect(wer('', 'шум').wer).toBe(1)
    expect(wer('слово', '').deletions).toBe(1)
  })
})

describe('termRecall', () => {
  it('counts Latin terms that came out exactly, and extra terms of the excerpt', () => {
    const r = termRecall('Открой Jira и задеплой в Kubernetes через 1С', 'открой джира и задеплой в Kubernetes через один эс', ['1С'])
    expect(r.terms).toBe(3)
    expect(r.recognized).toBe(1)
    expect(r.share).toBeCloseTo(1 / 3)
    expect(r.missed.map((m) => m.term).sort()).toEqual(['1с', 'jira'])
  })

  it('share is null without terms', () => {
    expect(termRecall('просто слова', 'просто слова').share).toBeNull()
  })
})

describe('bestLabelMap', () => {
  it('maps hypothesis labels one to one so the most words agree', () => {
    const pairs = [
      ...Array(5).fill({ hyp: 'spk_1', ref: 'Анна' }),
      ...Array(3).fill({ hyp: 'spk_1', ref: 'Борис' }),
      ...Array(4).fill({ hyp: 'spk_2', ref: 'Анна' })
    ]
    // greedy would give spk_1->Анна (5) and spk_2->nothing; the best is spk_1->Борис, spk_2->Анна (7)
    const m = bestLabelMap(pairs)
    expect(m.get('spk_1')).toBe('Борис')
    expect(m.get('spk_2')).toBe('Анна')
  })
})

describe('attributionErrors', () => {
  const ref = [
    { start: 0, end: 5, speaker: 'me', text: 'раз два' },
    { start: 5, end: 10, speaker: 'Анна', text: 'три четыре' },
    { start: 10, end: 15, speaker: 'Борис', text: 'пять шесть' }
  ]
  const words = [
    { start: 1, end: 1.3, word: 'раз' },
    { start: 3, end: 3.3, word: 'два' },
    { start: 6, end: 6.3, word: 'три' },
    { start: 8, end: 8.3, word: 'четыре' },
    { start: 11, end: 11.3, word: 'пять' },
    { start: 13, end: 13.3, word: 'шесть' },
    { start: 40, end: 40.3, word: 'шум' }
  ]

  it('is zero for a perfect attribution under other labels, and skips words far from any turn', () => {
    const r = attributionErrors(words, ['me', 'me', 'spk_2', 'spk_2', 'spk_1', 'spk_1', 'spk_1'], ref)
    expect(r.scored).toBe(6)
    expect(r.errors).toBe(0)
    expect(r.mapping).toMatchObject({ spk_2: 'Анна', spk_1: 'Борис', me: 'me' })
    expect(r.meErrors).toBe(0)
  })

  it('counts wrong words and "me" mistakes', () => {
    const r = attributionErrors(words, ['me', 'spk_1', 'spk_1', 'spk_2', 'spk_2', 'spk_2', 'x'], ref)
    expect(r.errors).toBe(2) // "два" is "me"; spk_2 is Борис, so its "четыре" is wrong
    expect(r.rate).toBeCloseTo(2 / 6)
    expect(r.meErrors).toBe(1)
  })
})

describe('labelsBetween', () => {
  it('lists the labels of turns that start in a time range', () => {
    const turns = [
      { start: 10, end: 20, speaker: 'A' },
      { start: 3700, end: 3710, speaker: 'B' },
      { start: 7300, end: 7310, speaker: 'A' }
    ]
    expect(labelsBetween(turns, 0, 3600)).toEqual(['A'])
    expect(labelsBetween(turns, 3600, 7400)).toEqual(['A', 'B'])
  })
})
