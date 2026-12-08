import { log } from '../logger'

// Meetings with a job in flight (queued or running: transcription, notes, title). A meeting is not
// deleted while one runs: the job would write its files and meeting.json into a folder that is gone.

const busy = new Map<string, number>()

/** Marks a meeting busy until the returned function is called (once; later calls do nothing). */
export function markBusy(meetingId: string): () => void {
  busy.set(meetingId, (busy.get(meetingId) ?? 0) + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const left = (busy.get(meetingId) ?? 1) - 1
    if (left > 0) busy.set(meetingId, left)
    else busy.delete(meetingId)
  }
}

export function isBusy(meetingId: string): boolean {
  return busy.has(meetingId)
}

// ---- Startup recovery gate -----------------------------------------------------------------------
//
// At startup recoverInterruptedJobs (recover.ts) fixes the statuses a run that was cut short left at
// "queued" or "running", and removes its temp audio. The window can start a job before that is over.
// Such a job waits here before it writes a status or a temp file: the recovery then never takes it
// for a leftover, and a leftover status of the same meeting is still fixed. If the recovery hangs (a
// records folder that does not answer), jobs go ahead after RECOVERY_WAIT_MS, and from then on the
// recovery leaves meetings with a job alone (recoveryWaitExpired).

export const RECOVERY_WAIT_MS = 120_000

let recovered = false
let expired = false
let openGate: () => void = () => {}
const gate = new Promise<void>((resolve) => {
  openGate = resolve
})

/** The startup recovery is over (done or failed): waiting jobs go ahead. */
export function jobRecoveryDone(): void {
  recovered = true
  openGate()
}

/** Jobs stopped waiting for a recovery that is still running (see RECOVERY_WAIT_MS). */
export function recoveryWaitExpired(): boolean {
  return expired
}

/** Resolves once the startup recovery is over, or after RECOVERY_WAIT_MS. */
export function waitForJobRecovery(timeoutMs = RECOVERY_WAIT_MS): Promise<void> {
  if (recovered || expired) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (!recovered && !expired) {
        expired = true
        log('warn', `job recovery: still running after ${Math.round(timeoutMs / 1000)} s, jobs go ahead without it`)
        openGate()
      }
      resolve()
    }, timeoutMs)
    void gate.then(() => {
      clearTimeout(timer)
      resolve()
    })
  })
}
