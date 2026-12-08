import { describe, it, expect } from 'vitest'
import { formatDuration, formatTime, formatTimeRanges } from './format'

describe('formatTime', () => {
  it('gives the local time of day as the UI language writes it', () => {
    expect(formatTime('2026-12-07T14:05:00', 'ru')).toBe('14:05')
    expect(formatTime('2026-12-07T09:30:00', 'de')).toBe('09:30')
  })
  it('gives nothing for a date that cannot be read', () => {
    expect(formatTime('not a date', 'ru')).toBe('')
  })
})

describe('formatDuration', () => {
  it('formats m:ss and h:mm:ss', () => {
    expect(formatDuration(0)).toBe('0:00')
    expect(formatDuration(240)).toBe('4:00')
    expect(formatDuration(3725)).toBe('1:02:05')
  })
})

describe('formatTimeRanges', () => {
  it('formats [start, end] ranges in seconds as m:ss-m:ss', () => {
    expect(
      formatTimeRanges([
        [240, 360],
        [1200, 1320]
      ])
    ).toBe('4:00-6:00, 20:00-22:00')
  })

  it('sorts and merges adjacent chunks', () => {
    expect(
      formatTimeRanges([
        [360, 480],
        [240, 360],
        [3600, 3720.5]
      ])
    ).toBe('4:00-8:00, 1:00:00-1:02:00')
  })

  it('shows at most `max` ranges, then an ellipsis', () => {
    const ranges: [number, number][] = [0, 1, 2, 3, 4, 5].map((i) => [i * 600, i * 600 + 120])
    expect(formatTimeRanges(ranges, 2)).toBe('0:00-2:00, 10:00-12:00, …')
  })

  it('skips invalid ranges and returns "" for none', () => {
    expect(formatTimeRanges([])).toBe('')
    expect(
      formatTimeRanges([
        [NaN, 5],
        [10, 5],
        [60, 120]
      ])
    ).toBe('1:00-2:00')
  })
})
