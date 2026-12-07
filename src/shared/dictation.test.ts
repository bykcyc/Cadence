import { describe, it, expect } from 'vitest'
import { formatCountdown } from './dictation'

describe('formatCountdown', () => {
  it('formats whole seconds as m:ss', () => {
    expect(formatCountdown(30)).toBe('0:30')
    expect(formatCountdown(5)).toBe('0:05')
    expect(formatCountdown(0)).toBe('0:00')
    expect(formatCountdown(61)).toBe('1:01')
    expect(formatCountdown(600)).toBe('10:00')
  })
  it('never shows a negative or broken value', () => {
    expect(formatCountdown(-3)).toBe('0:00')
    expect(formatCountdown(Number.NaN)).toBe('0:00')
    expect(formatCountdown(29.7)).toBe('0:29')
  })
})
