import { describe, it, expect } from 'vitest'
import { activeSegment, estimateRowHeight, prefixOffsets, rowAt, visibleRange } from './virtual'

describe('prefixOffsets and rowAt', () => {
  it('sums the heights into row tops', () => {
    expect([...prefixOffsets([10, 20, 30])]).toEqual([0, 10, 30, 60])
    expect([...prefixOffsets([])]).toEqual([0])
    expect([...prefixOffsets([5, -3, NaN])]).toEqual([0, 5, 5, 5]) // nothing negative or broken
  })
  it('finds the row at a position', () => {
    const o = prefixOffsets([10, 20, 30])
    expect(rowAt(o, 0)).toBe(0)
    expect(rowAt(o, 9.9)).toBe(0)
    expect(rowAt(o, 10)).toBe(1)
    expect(rowAt(o, 59)).toBe(2)
    expect(rowAt(o, 1000)).toBe(2)
    expect(rowAt(o, -5)).toBe(0)
    expect(rowAt(prefixOffsets([]), 10)).toBe(0)
  })
})

describe('visibleRange', () => {
  // 10,000 rows of 50 px: a transcript of about 30,000+ words.
  const o = prefixOffsets(new Array(10_000).fill(50))
  it('covers the viewport and the overscan only', () => {
    expect(visibleRange(o, 0, 500, 100)).toEqual([0, 13])
    expect(visibleRange(o, 100_000, 500, 100)).toEqual([1998, 2013])
  })
  it('stops at the ends of the list', () => {
    expect(visibleRange(o, 499_800, 500, 100)).toEqual([9994, 10_000])
    expect(visibleRange(prefixOffsets([]), 0, 500, 100)).toEqual([0, 0])
  })
  it('renders a few dozen rows of 10,000, wherever the list is scrolled', () => {
    for (const top of [0, 12_345, 250_000, 499_500]) {
      const [s, e] = visibleRange(o, top, 600, 800)
      expect(e - s).toBeLessThanOrEqual(46)
    }
  })
})

describe('estimateRowHeight', () => {
  it('gives lines of text plus the fixed part', () => {
    expect(estimateRowHeight(0, 80, 20, 12)).toBe(32)
    expect(estimateRowHeight(80, 80, 20, 12)).toBe(32)
    expect(estimateRowHeight(81, 80, 20, 12)).toBe(52)
    expect(estimateRowHeight(800, 0, 20, 0)).toBe(1600) // a width not known yet: at least 10 a line
  })
})

describe('activeSegment (the transcript row the player is at)', () => {
  const starts = [0, 5, 12, 30]
  const ends = [4.5, 11, 20, 40]
  it('finds the segment that has started', () => {
    expect(activeSegment(starts, ends, 0)).toBe(0)
    expect(activeSegment(starts, ends, 6)).toBe(1)
    expect(activeSegment(starts, ends, 30)).toBe(3)
    expect(activeSegment(starts, ends, 40.5)).toBe(3)
  })
  it('keeps the earlier segment through a pause between two', () => {
    expect(activeSegment(starts, ends, 4.8)).toBe(0)
    expect(activeSegment(starts, ends, 25)).toBe(2)
  })
  it('is -1 before the first, after the last one is over, and for a bad time', () => {
    expect(activeSegment([2, 5], [4, 8], 1)).toBe(-1)
    expect(activeSegment(starts, ends, 41.5)).toBe(-1)
    expect(activeSegment(starts, ends, NaN)).toBe(-1)
    expect(activeSegment([], [], 3)).toBe(-1)
  })
})
