import { describe, it, expect, vi } from 'vitest'

vi.mock('./logger', () => ({ log: vi.fn() }))

import { createStallCheck } from './stall-watch'

function setup(maxPerHour = 30) {
  let t = 0
  const report = vi.fn()
  const check = createStallCheck({ tickMs: 250, stallMs: 1_000, sleepMs: 120_000, maxPerHour, now: () => t, report })
  const tickAfter = (ms: number) => {
    t += ms
    check()
  }
  return { report, tickAfter }
}

describe('createStallCheck', () => {
  it('stays quiet while ticks come on time or a little late', () => {
    const { report, tickAfter } = setup()
    for (let i = 0; i < 20; i++) tickAfter(250)
    tickAfter(900)
    expect(report).not.toHaveBeenCalled()
  })

  it('reports how long the thread was busy', () => {
    const { report, tickAfter } = setup()
    tickAfter(250)
    tickAfter(250 + 9_000)
    expect(report).toHaveBeenCalledWith(9_000)
  })

  it('takes a very long gap for sleep, not a busy thread', () => {
    const { report, tickAfter } = setup()
    tickAfter(10 * 60_000)
    expect(report).not.toHaveBeenCalled()
  })

  it('reports at most maxPerHour times an hour', () => {
    const { report, tickAfter } = setup(2)
    for (let i = 0; i < 5; i++) tickAfter(250 + 2_000)
    expect(report).toHaveBeenCalledTimes(2)
    tickAfter(3_600_000 - 5 * 2_250 + 100) // into the next hour: too long a gap, taken as sleep
    tickAfter(250 + 2_000)
    expect(report).toHaveBeenCalledTimes(3)
  })
})
