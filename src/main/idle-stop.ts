/**
 * Stops a worker once it has had no request for a while, to give its video memory back. Requests
 * are counted (begin/end), so a worker is never stopped under a request; the delay is read when the
 * last request ends (a setting may change it), and null means "keep it running".
 */
export class IdleStop {
  private active = 0
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly stop: () => void,
    private readonly delayMs: () => number | null
  ) {}

  /** A request starts: the worker is busy, any pending stop is called off. */
  begin(): void {
    this.active++
    this.cancel()
  }

  /** A request ended (whatever its result): the last one arms the stop. */
  end(): void {
    this.active = Math.max(0, this.active - 1)
    if (this.active === 0) this.arm()
  }

  /** Requests running now. */
  get busy(): boolean {
    return this.active > 0
  }

  /** (Re)starts the countdown, when nothing runs and a delay is set. */
  arm(): void {
    this.cancel()
    const ms = this.delayMs()
    if (ms === null || this.active > 0) return
    this.timer = setTimeout(() => {
      this.timer = null
      if (this.active === 0) this.stop()
    }, ms)
    this.timer.unref?.()
  }

  /** No stop pending any more (the worker was stopped another way, or is busy again). */
  cancel(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }
}
