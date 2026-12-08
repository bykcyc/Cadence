import { log } from './logger'

// While the main process's JS thread is busy, everything it does waits: hotkey presses (a stop
// press "does not react"), IPC from the windows, timers. main.log says when that happened.

const TICK_MS = 250
/** A gap this much longer than one tick is worth a line in main.log. */
const STALL_MS = 1_000
/** A longer gap is the PC asleep, not a busy thread. */
const SLEEP_MS = 120_000
const MAX_LINES_PER_HOUR = 30

export interface StallWatchOptions {
  tickMs: number
  stallMs: number
  sleepMs: number
  maxPerHour: number
  now: () => number
  report: (busyMs: number) => void
}

/** The check run on every tick (pure, for tests): reports a tick that came `stallMs` or more late. */
export function createStallCheck(o: StallWatchOptions): () => void {
  let last = o.now()
  let hourStart = last
  let lines = 0
  return () => {
    const now = o.now()
    const busy = now - last - o.tickMs
    last = now
    if (busy < o.stallMs || busy > o.sleepMs) return
    if (now - hourStart >= 3_600_000) {
      hourStart = now
      lines = 0
    }
    if (++lines > o.maxPerHour) return
    o.report(busy)
  }
}

let timer: NodeJS.Timeout | null = null

export function startStallWatch(): void {
  if (timer) return
  const check = createStallCheck({
    tickMs: TICK_MS,
    stallMs: STALL_MS,
    sleepMs: SLEEP_MS,
    maxPerHour: MAX_LINES_PER_HOUR,
    now: () => performance.now(),
    report: (ms) =>
      log('warn', `main thread was busy for ${(ms / 1000).toFixed(1)} s: hotkeys, IPC and timers waited`)
  })
  timer = setInterval(check, TICK_MS)
  timer.unref()
}
