import { describe, it, expect } from 'vitest'
import { ProgressThrottle } from './progress-throttle'

describe('ProgressThrottle', () => {
  it('lets the first value through, then only a new whole percent after the pause', () => {
    const p = new ProgressThrottle(250)
    expect(p.take(0.001, 0)).toBe(true)
    expect(p.take(0.004, 300)).toBe(false) // still 0%
    expect(p.take(0.02, 100)).toBe(false) // too soon after the last one
    expect(p.take(0.02, 260)).toBe(true)
    expect(p.take(0.021, 600)).toBe(false) // same whole percent
    expect(p.take(0.5, 600)).toBe(true)
  })

  it('sends far fewer events than tokens', () => {
    // 2,000 tokens over 20 seconds (100 a second), the percent rising to 95.
    const p = new ProgressThrottle()
    let sent = 0
    for (let i = 0; i < 2000; i++) if (p.take((i / 2000) * 0.95, i * 10)) sent++
    expect(sent).toBeLessThanOrEqual(80)
    expect(sent).toBeGreaterThan(40)
  })
})
