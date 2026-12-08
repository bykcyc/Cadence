// How often a running job tells the window its progress. The notes stream gives a piece of text per
// token, dozens a second; each event re-renders the parts of the window that show jobs. The window
// shows a whole percent, so it needs an event only when that changes, and a few a second at most.

/** The shortest time between two progress events, in ms. */
export const PROGRESS_MIN_MS = 250

export class ProgressThrottle {
  private lastPercent = -1
  private lastAt = Number.NEGATIVE_INFINITY

  constructor(private readonly minMs = PROGRESS_MIN_MS) {}

  /** True when the progress `percent` (0-1) at time `now` (ms) should be sent: its whole percent
   *  differs from the last one sent, and at least `minMs` have passed since then. */
  take(percent: number, now: number): boolean {
    const whole = Math.round(percent * 100)
    if (whole === this.lastPercent || now - this.lastAt < this.minMs) return false
    this.lastPercent = whole
    this.lastAt = now
    return true
  }
}
