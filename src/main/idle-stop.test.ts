import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { IdleStop } from './idle-stop'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('IdleStop', () => {
  it('stops the worker once it had no request for the delay', () => {
    const stop = vi.fn()
    const idle = new IdleStop(stop, () => 1000)
    idle.begin()
    vi.advanceTimersByTime(5000)
    expect(stop).not.toHaveBeenCalled() // never under a request
    idle.end()
    vi.advanceTimersByTime(999)
    expect(stop).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it('waits for the last of several requests, and a new request calls the stop off', () => {
    const stop = vi.fn()
    const idle = new IdleStop(stop, () => 1000)
    idle.begin()
    idle.begin()
    idle.end()
    vi.advanceTimersByTime(2000)
    expect(stop).not.toHaveBeenCalled()
    expect(idle.busy).toBe(true)
    idle.end()
    vi.advanceTimersByTime(500)
    idle.begin()
    vi.advanceTimersByTime(2000)
    expect(stop).not.toHaveBeenCalled()
    idle.end()
    vi.advanceTimersByTime(1000)
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it('keeps the worker when no delay is set, and reads the delay when the last request ends', () => {
    const stop = vi.fn()
    let delay: number | null = null
    const idle = new IdleStop(stop, () => delay)
    idle.begin()
    idle.end()
    vi.advanceTimersByTime(60_000)
    expect(stop).not.toHaveBeenCalled()
    delay = 100
    idle.begin()
    idle.end()
    vi.advanceTimersByTime(100)
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it('does nothing after cancel, and an extra end does not go below zero', () => {
    const stop = vi.fn()
    const idle = new IdleStop(stop, () => 100)
    idle.end()
    idle.cancel()
    vi.advanceTimersByTime(1000)
    expect(stop).not.toHaveBeenCalled()
    idle.begin()
    expect(idle.busy).toBe(true)
  })
})
