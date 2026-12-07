// When to re-open one capture track (item 1.5). Pure scheduling: the attempt itself (read the devices,
// decide, open, swap) is passed in, and so are the clock and the timers, so it is unit-tested.

/** How an attempt went: 'done' = a new device feeds the track; 'failed' = it tried and could not open
 *  one; 'skipped' = nothing to do (the track is fine, or the capture has ended). */
export type ReopenOutcome = 'done' | 'failed' | 'skipped'

export interface ReopenSchedulerOptions {
  /** At most one attempt this often, counted from the start of the previous one that opened a device
   *  (a system-audio re-open briefly starts a screen capture). */
  minIntervalMs: number
  /** A failed attempt is made again this many times (at the pace above) before the next request. */
  retries: number
  /** Checks whether the track needs a new device and, if so, opens it. Should not throw; a throw
   *  counts as 'failed'. */
  attempt: () => Promise<ReopenOutcome>
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

/** Runs the re-opens of one track: one at a time (a request while one runs is kept for after it),
 *  rate-limited, and with a few retries after a failure. */
export class ReopenScheduler {
  private busy = false
  private wanted = false
  private lastAt = Number.NEGATIVE_INFINITY
  private timer: unknown = null
  private retriesLeft: number
  private disposed = false
  private readonly now: () => number
  private readonly setTimer: (fn: () => void, ms: number) => unknown
  private readonly clearTimer: (handle: unknown) => void

  constructor(private readonly opts: ReopenSchedulerOptions) {
    this.retriesLeft = opts.retries
    this.now = opts.now ?? (() => performance.now())
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
    this.clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>))
  }

  /** Something happened that may need a re-open (the device ended, the devices changed). A new event
   *  gives a failing track its retries back. */
  request(): void {
    if (this.disposed) return
    this.retriesLeft = this.opts.retries
    this.wanted = true
    this.pump()
  }

  /** Whether a failure of the attempt that runs now is followed by another one (a retry, or a request
   *  made meanwhile). When not, the failure stands until the next request. */
  willRetry(): boolean {
    return !this.disposed && (this.retriesLeft > 0 || this.wanted)
  }

  /** The capture has ended: no more attempts. One that is running finishes on its own. */
  dispose(): void {
    this.disposed = true
    this.wanted = false
    if (this.timer !== null) {
      this.clearTimer(this.timer)
      this.timer = null
    }
  }

  private pump(): void {
    if (this.disposed || this.busy || this.timer !== null || !this.wanted) return
    const began = this.now()
    const wait = this.lastAt + this.opts.minIntervalMs - began
    if (wait > 0) {
      this.timer = this.setTimer(() => {
        this.timer = null
        this.pump()
      }, wait)
      return
    }
    this.wanted = false
    this.busy = true
    let attempt: Promise<ReopenOutcome>
    try {
      attempt = this.opts.attempt()
    } catch {
      attempt = Promise.resolve('failed')
    }
    void attempt
      .catch((): ReopenOutcome => 'failed')
      .then((outcome) => {
        this.busy = false
        if (outcome !== 'skipped') this.lastAt = began
        if (outcome === 'failed' && this.retriesLeft > 0) {
          this.retriesLeft--
          this.wanted = true
        }
        this.pump()
      })
  }
}
