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

  it('uses the language it is given', () => {
    expect(formatDateTime('2026-06-04T12:00:00Z', 'en')).toContain('June')
    expect(formatDateTime('2026-06-04T12:00:00Z', 'ru')).toContain('июня')
  })
})
