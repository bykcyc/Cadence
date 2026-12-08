import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const h = vi.hoisted(() => ({ logged: [] as string[] }))
vi.mock('../logger', () => ({ log: (...args: unknown[]) => h.logged.push(args.map(String).join(' ')) }))

type Busy = typeof import('./busy')

/** The gate is module state: every test gets a fresh module. */
async function fresh(): Promise<Busy> {
  vi.resetModules()
  return import('./busy')
}

describe('markBusy', () => {
  it('keeps a meeting busy until every job on it is released', async () => {
    const { isBusy, markBusy } = await fresh()
    const id = '2026-12-08_10-00-00'
    expect(isBusy(id)).toBe(false)
    const a = markBusy(id)
    const b = markBusy(id)
    a()
    expect(isBusy(id)).toBe(true)
    a() // a second call of the same release does nothing
    expect(isBusy(id)).toBe(true)
    b()
    expect(isBusy(id)).toBe(false)
  })

  it('keeps meetings apart', async () => {
    const { isBusy, markBusy } = await fresh()
    const release = markBusy('2026-12-08_11-00-00')
    expect(isBusy('2026-12-08_12-00-00')).toBe(false)
    release()
  })
})

describe('startup recovery gate', () => {
  beforeEach(() => {
    h.logged.length = 0
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('holds jobs until the recovery is over', async () => {
    const busy = await fresh()
    let through = false
    const waiting = busy.waitForJobRecovery().then(() => {
      through = true
    })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(through).toBe(false)
    busy.jobRecoveryDone()
    await waiting
    expect(through).toBe(true)
    expect(busy.recoveryWaitExpired()).toBe(false)
    // Later jobs do not wait at all.
    await busy.waitForJobRecovery()
  })

  it('lets jobs go after the wait limit and says so', async () => {
    const busy = await fresh()
    let through = false
    const first = busy.waitForJobRecovery(1000).then(() => {
      through = true
    })
    const second = busy.waitForJobRecovery(5000)
    await vi.advanceTimersByTimeAsync(1000)
    await first
    expect(through).toBe(true)
    expect(busy.recoveryWaitExpired()).toBe(true)
    // The expiry opened the gate for every waiting job, not only for the one whose limit passed.
    await second
    expect(h.logged.filter((l) => l.includes('jobs go ahead without it'))).toHaveLength(1)
    // A recovery that ends late does not undo the expiry: it still leaves busy meetings alone.
    busy.jobRecoveryDone()
    expect(busy.recoveryWaitExpired()).toBe(true)
  })
})
