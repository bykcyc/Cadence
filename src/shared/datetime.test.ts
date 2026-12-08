import { describe, it, expect } from 'vitest'
import { formatDateTime } from './datetime'

describe('formatDateTime', () => {
  it('returns the input unchanged for an invalid date', () => {
    expect(formatDateTime('not-a-date', 'en')).toBe('not-a-date')
  })

  it('formats a valid ISO timestamp into a non-empty, different string', () => {
    const out = formatDateTime('2026-06-04T15:30:00+03:00', 'en')
    expect(out).toBeTruthy()
    expect(out).not.toBe('2026-06-04T15:30:00+03:00')
  })

  it('names the day of the week, so the model can date "by Friday"', () => {
    const at = new Date(2026, 11, 8, 10, 5).toISOString() // local time, as the meeting was recorded
    expect(formatDateTime(at, 'ru')).toBe('вторник, 08 декабря 2026 г. в 10:05')
    expect(formatDateTime(at, 'en')).toContain('Tuesday')
  })

  it('uses the language it is given', () => {
    expect(formatDateTime('2026-06-04T12:00:00Z', 'en')).toContain('June')
    expect(formatDateTime('2026-06-04T12:00:00Z', 'ru')).toContain('июня')
  })
})
