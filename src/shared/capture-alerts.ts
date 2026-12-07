// Live capture health, shared by main (track watch, tray tooltip, notifications) and the UI (meters,
// banners, the capture itself). Levels are what the recorder sends: min(1, RMS * 3) over ~120 ms of
// samples.

import type { CaptureAlert, CaptureAlertKind } from './types'

/** Longest wait for one capture device to open (getUserMedia / getDisplayMedia). One that never
 *  settles must not hold up a recording: its track is recorded as silence until the device opens.
 *  The recorder opens the mic and then the system audio, so main waits up to twice this long for a
 *  start (see recording.ts). The Settings level check uses the same limit. */
export const DEVICE_OPEN_TIMEOUT_MS = 10_000

/** Longest wait for the list of devices (enumerateDevices), which the recorder reads before it opens
 *  each device and on every device change. The list also holds the cameras, and a stuck driver must
 *  not hold up a recording or its re-opens: the recorder goes on without the list. */
export const DEVICE_LIST_TIMEOUT_MS = 3_000

/** Below this level a track counts as flat (no sound). 0.0003 is RMS 0.0001, about -80 dBFS or three
 *  steps of 16-bit audio: under the noise floor of a working microphone. Digital silence is exactly 0.
 *  It is also the bottom of the level meters, so an empty bar means a flat track. */
export const FLAT_LEVEL = 0.0003

/** The mic warning comes after this many seconds of flat input in a row. */
export const MIC_FLAT_SEC = 15

/** Meter fill 0..1 for a level: logarithmic, empty at FLAT_LEVEL or below, full at 1. Quiet speech
 *  (~0.02) fills about half, and the noise floor of a working microphone still shows. */
export function meterFraction(level: number): number {
  if (!(level > FLAT_LEVEL)) return 0 // also NaN and negatives
  if (level >= 1) return 1
  return Math.log(level / FLAT_LEVEL) / Math.log(1 / FLAT_LEVEL)
}

/** meterFraction as a whole percent, for plain-text displays (tray tooltip). */
export function meterPercent(level: number): number {
  return Math.round(meterFraction(level) * 100)
}

/** i18n key and variables of an alert's message (the same text in the banner and the notification). */
export function captureAlertMessage(alert: Pick<CaptureAlert, 'kind' | 'detail' | 'split'>): {
  key: string
  vars?: Record<string, string | number>
} {
  switch (alert.kind) {
    case 'micFlat':
      return { key: 'alert.micFlat', vars: { sec: MIC_FLAT_SEC } }
    case 'startFailed':
      return { key: 'alert.startFailed', vars: { reason: alert.detail ?? '' } }
    case 'outputSplit':
      return {
        key: 'alert.outputSplit',
        vars: { call: alert.split?.call || '?', recorded: alert.split?.recorded || '?' }
      }
    case 'writeFailed':
      // The same text as the recorder's notice about it.
      return { key: 'record.writeFailed' }
    default:
      return { key: `alert.${alert.kind}` }
  }
}

/** A track (or the whole recording) is lost, not just doubtful: shown in red rather than amber. */
export function isSevereAlert(kind: CaptureAlertKind): boolean {
  return (
    kind === 'micFailed' || kind === 'systemFailed' || kind === 'writeFailed' || kind === 'startFailed'
  )
}
