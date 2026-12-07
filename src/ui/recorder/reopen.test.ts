import { describe, it, expect } from 'vitest'
import { ReopenScheduler, type ReopenOutcome } from './reopen'

/** Lets pending promise callbacks run (the scheduler's timers are the fake ones below). */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

/** A hand-driven clock and timer queue for the scheduler. */
class Clock {
  t = 0
  private timers = new Map<number, { at: number; fn: () => void }>()
  private nextId = 1
  now = (): number => this.t
  setTimer = (fn: () => void, ms: number): unknown => {
    const id = this.nextId++
    this.timers.set(id, { at: this.t + ms, fn })
    return id
  }
  clearTimer = (handle: unknown): void => {
    this.timers.delete(handle as number)
  }
  get timerCount(): number {
    return this.timers.size
  }
  /** Moves the clock on by `ms`, running the timers that fall due on the way. */
  async advance(ms: number): Promise<void> {
    const end = this.t + ms
    for (;;) {
      await flush()
      let due: [number, { at: number; fn: () => void }] | null = null
      for (const entry of this.timers) if (entry[1].at <= end && (!due || entry[1].at < due[1].at)) due = entry
      if (!due) break
      this.timers.delete(due[0])
      this.t = due[1].at
      due[1].fn()
    }
    this.t = end
    await flush()
  }
}

interface Call {
  at: number
  finish: (outcome: ReopenOutcome) => void
  fail: (err: unknown) => void
}

/** A scheduler whose attempts wait until the test finishes them (or finish at once with `auto`). */
function setup(auto?: () => ReopenOutcome): { clock: Clock; calls: Call[]; scheduler: ReopenScheduler } {
  const clock = new Clock()
  const calls: Call[] = []
  const scheduler = new ReopenScheduler({
    minIntervalMs: 5_000,
    retries: 2,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    attempt: () =>
      new Promise<ReopenOutcome>((resolve, reject) => {
        calls.push({ at: clock.t, finish: resolve, fail: reject })
        if (auto) resolve(auto())
      })
  })
  return { clock, calls, scheduler }
}

describe('ReopenScheduler', () => {
  it('runs one attempt at a time and folds the requests made meanwhile into one', async () => {
    const { clock, calls, scheduler } = setup()
    scheduler.request()
    expect(calls).toHaveLength(1)
    scheduler.request()
    scheduler.request()
    await clock.advance(1_000)
    expect(calls).toHaveLength(1)
    calls[0].finish('done')
    await clock.advance(3_999)
    expect(calls).toHaveLength(1)
    await clock.advance(1)
    expect(calls.map((c) => c.at)).toEqual([0, 5_000])
    calls[1].finish('done')
    await clock.advance(20_000)
    expect(calls).toHaveLength(2)
  })

  it('counts the pace from the start of the previous attempt', async () => {
    const { clock, calls, scheduler } = setup()
    scheduler.request()
    await clock.advance(3_000)
    calls[0].finish('done')
    await flush()
    scheduler.request()
    await clock.advance(10_000)
    expect(calls.map((c) => c.at)).toEqual([0, 5_000])
  })

  it('runs at once when the previous attempt is long past', async () => {
    const { clock, calls, scheduler } = setup(() => 'done')
    scheduler.request()
    await clock.advance(60_000)
    scheduler.request()
    expect(calls.map((c) => c.at)).toEqual([0, 60_000])
  })

  it('does not count an attempt that found nothing to do', async () => {
    const { clock, calls, scheduler } = setup()
    scheduler.request()
    calls[0].finish('skipped')
    await clock.advance(100)
    scheduler.request()
    expect(calls.map((c) => c.at)).toEqual([0, 100])
    calls[1].finish('done')
    await clock.advance(100)
    scheduler.request()
    await clock.advance(10_000)
    expect(calls.map((c) => c.at)).toEqual([0, 100, 5_100])
  })

  it('retries a failed attempt at the pace, then waits for the next request', async () => {
    const { clock, calls, scheduler } = setup(() => 'failed')
    scheduler.request()
    await clock.advance(60_000)
    expect(calls.map((c) => c.at)).toEqual([0, 5_000, 10_000])
    scheduler.request()
    await clock.advance(60_000)
    expect(calls.map((c) => c.at)).toEqual([0, 5_000, 10_000, 60_000, 65_000, 70_000])
  })

  it('stops retrying once an attempt succeeds', async () => {
    let n = 0
    const { clock, calls, scheduler } = setup(() => (++n === 1 ? 'failed' : 'done'))
    scheduler.request()
    await clock.advance(60_000)
    expect(calls.map((c) => c.at)).toEqual([0, 5_000])
  })

  it('tells a failing attempt whether another one follows', async () => {
    const clock = new Clock()
    const seen: boolean[] = []
    const scheduler: ReopenScheduler = new ReopenScheduler({
      minIntervalMs: 5_000,
      retries: 2,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      attempt: async () => {
        seen.push(scheduler.willRetry())
        return 'failed'
      }
    })
    scheduler.request()
    await clock.advance(60_000)
    // the first attempt and its first retry are followed by a retry, the last one is not
    expect(seen).toEqual([true, true, false])
    // a request made while the last retry runs brings another round
    const last: ReopenScheduler = new ReopenScheduler({
      minIntervalMs: 5_000,
      retries: 0,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      attempt: async () => {
        seen.push(last.willRetry())
        last.request()
        seen.push(last.willRetry())
        last.dispose()
        seen.push(last.willRetry())
        return 'failed'
      }
    })
    seen.length = 0
    last.request()
    await clock.advance(60_000)
    expect(seen).toEqual([false, true, false])
  })

  it('treats a rejected or throwing attempt as failed', async () => {
    const clock = new Clock()
    const at: number[] = []
    const scheduler = new ReopenScheduler({
      minIntervalMs: 5_000,
      retries: 1,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      attempt: () => {
        at.push(clock.t)
        if (at.length === 1) throw new Error('boom')
        return Promise.reject(new Error('boom'))
      }
    })
    scheduler.request()
    await clock.advance(60_000)
    expect(at).toEqual([0, 5_000])
  })

  it('after dispose, drops the waiting attempt and ignores requests', async () => {
    const { clock, calls, scheduler } = setup()
    scheduler.request()
    calls[0].finish('done')
    await flush()
    scheduler.request()
    await clock.advance(1_000)
    expect(clock.timerCount).toBe(1)
    scheduler.dispose()
    expect(clock.timerCount).toBe(0)
    scheduler.request()
    await clock.advance(60_000)
    expect(calls).toHaveLength(1)
  })

  it('lets a running attempt finish after dispose but starts nothing more', async () => {
    const { clock, calls, scheduler } = setup()
    scheduler.request()
    scheduler.request()
    scheduler.dispose()
    calls[0].finish('failed')
    await clock.advance(60_000)
    expect(calls).toHaveLength(1)
    expect(clock.timerCount).toBe(0)
  })
})
