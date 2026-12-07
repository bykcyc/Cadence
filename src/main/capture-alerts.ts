// Capture problems shown to the user: a banner in the app while each lasts (pushed to the UI), one
// tray notification per problem per recording, and live levels in the tray tooltip. The recorder
// (recording.ts) decides what is wrong; this module only shows it.

import { IPC } from '@shared/ipc'
import type { CaptureAlert, RecordingStatus } from '@shared/types'
import { captureAlertMessage, meterPercent } from '@shared/capture-alerts'
import { broadcast } from './broadcast'
import { mt } from './i18n'
import { log } from './logger'
import { recordingStore } from './state'
import { notifyFromTray, setTrayStatusLine } from './tray'

/** Warnings of the running recording (from the track watch). */
let live: CaptureAlert[] = []
/** Why the last start failed; shown until the next start (or dismissed in the UI). */
let startFailure: CaptureAlert | null = null
let lastStatus: RecordingStatus = 'idle'
let initialized = false

export function getCaptureAlerts(): CaptureAlert[] {
  return startFailure ? [startFailure, ...live] : [...live]
}

function publish(): void {
  broadcast(IPC.captureAlertsEvent, getCaptureAlerts())
}

/** The alert's message in the app language (the banner shows the same text). */
export function captureAlertText(alert: CaptureAlert): string {
  const { key, vars } = captureAlertMessage(alert)
  return mt(key, vars)
}

/** One tray notification for the given alerts (several raised at once share it: a second balloon
 *  would replace the first). Callers make sure each problem is notified once per recording. */
export function notifyCaptureAlerts(alerts: CaptureAlert[]): void {
  if (alerts.length === 0) return
  const kinds = alerts.map((a) => a.kind).join(', ')
  const text = alerts.map(captureAlertText).join('\n')
  try {
    // A Windows balloon holds at most 255 characters.
    notifyFromTray('Cadence', text.length > 250 ? `${text.slice(0, 249)}…` : text)
    log('info', `recorder: notified the user: ${kinds}`)
  } catch (e) {
    log('warn', `recorder: could not show the notification (${kinds}):`, e instanceof Error ? e.message : String(e))
  }
}

/** Replace the warnings of the running recording. */
export function setLiveAlerts(alerts: CaptureAlert[]): void {
  live = alerts
  publish()
}

/** The recording could not start: show why (banner and notification) until the next start. */
export function showStartFailure(meetingId: string, reason: string): void {
  startFailure = { id: `${meetingId}:startFailed`, kind: 'startFailed', detail: reason }
  live = []
  publish()
  notifyCaptureAlerts([startFailure])
}

/** Live levels in the tray tooltip as plain text; the caller limits this to once a second. */
export function showTrayLevels(mic: number, system: number): void {
  setTrayStatusLine(mt('tray.levels', { mic: meterPercent(mic), system: meterPercent(system) }))
}

/** Clear the live warnings and the tray levels when a recording ends, and the last start failure when
 *  a new start begins. Call once. */
export function initCaptureAlerts(): void {
  if (initialized) return
  initialized = true
  lastStatus = recordingStore.get().status
  recordingStore.on('change', () => {
    const status = recordingStore.get().status
    if (status === lastStatus) return
    lastStatus = status
    if (status === 'starting') {
      startFailure = null
      live = []
      setTrayStatusLine('')
      publish()
    } else if (status === 'stopping' || status === 'idle') {
      setTrayStatusLine('')
      if (live.length) {
        live = []
        publish()
      }
    }
  })
}
