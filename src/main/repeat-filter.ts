// Flood guard for forwarding noisy sources (the renderer console) into main.log. Pure, unit-tested.

export interface PassVerdict {
  /** Copies of this same text dropped since it last passed. */
  repeats: number
  /** Other lines dropped by the rate cap since the last line passed. */
  rateDropped: number
}

/**
 * Lets the same text through at most once per `windowMs`, and at most `maxPerWindow` lines of any
 * text per `windowMs`. `check` returns null for a dropped line; a line that passes reports what was
 * dropped before it, so the log still says that something repeated.
 *
 * A text that keeps coming back waits twice as long after each pass, up to `maxWindowMs`: an error
 * that repeats all day then costs about one line an hour, not one per `windowMs`. A text not seen
 * for `maxWindowMs` starts over at `windowMs`.
 */
export class RepeatFilter {
  /** Per text: when it last passed (`at`) and was last seen, copies dropped since it passed, and
   *  how long it waits after a pass. */
  private readonly seen = new Map<string, { at: number; last: number; dropped: number; wait: number }>()
  private windowStart = -Infinity
  private passed = 0
  private rateDropped = 0

  constructor(
    private readonly windowMs = 10_000,
    private readonly maxPerWindow = 30,
    private readonly maxKeys = 500,
    private readonly maxWindowMs = 3_600_000
  ) {}

  check(text: string, now = Date.now()): PassVerdict | null {
    const prev = this.seen.get(text)
    if (prev && now - prev.at < prev.wait) {
      prev.dropped++
      prev.last = now
      return null
    }
    if (now - this.windowStart >= this.windowMs) {
      this.windowStart = now
      this.passed = 0
    }
    if (this.passed >= this.maxPerWindow) {
      this.rateDropped++
      return null
    }
    this.passed++
    const verdict: PassVerdict = { repeats: prev?.dropped ?? 0, rateDropped: this.rateDropped }
    this.rateDropped = 0
    if (!prev && this.seen.size >= this.maxKeys) this.prune(now)
    const wait =
      prev && now - prev.last < this.maxWindowMs
        ? Math.min(prev.wait * 2, this.maxWindowMs)
        : this.windowMs
    this.seen.set(text, { at: now, last: now, dropped: 0, wait })
    return verdict
  }

  private prune(now: number): void {
    for (const [k, v] of this.seen) if (now - v.at >= v.wait) this.seen.delete(k)
    if (this.seen.size >= this.maxKeys) this.seen.clear()
  }
}
