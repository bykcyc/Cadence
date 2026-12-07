import { Tray, Menu, Notification, nativeImage, app } from 'electron'
import type { RecorderNotice, RecordingStatus } from '@shared/types'
import { recordingStore } from './state'
import { showMainWindow, toggleMainWindow, setQuitting } from './windows'
import { startRecording, stopRecording } from './recording'
import { openRecordsFolder } from './meetings'
import { resourcePath } from './resources'
import { mt } from './i18n'
import { log } from './logger'
import { nextBalloon, type Balloon } from './tray-balloon'

let tray: Tray | null = null
/** The last balloon shown: a message soon after it is shown together with it (see nextBalloon). */
let lastBalloon: Balloon | null = null
/** The recorder status at the last change: a new start forgets the last balloon. */
let lastStatus: RecordingStatus = 'idle'
// The tray refreshes every second while recording: report a missing icon once, not every refresh.
const missingIcons = new Set<string>()

function loadIcon(file: string): Electron.NativeImage {
  const img = nativeImage.createFromPath(resourcePath(file))
  if (img.isEmpty() && !missingIcons.has(file)) {
    missingIcons.add(file)
    log('error', 'tray: icon failed to load:', resourcePath(file))
  }
  return img.isEmpty() ? img : img.resize({ width: 16, height: 16 })
}

const idleImage = (): Electron.NativeImage => loadIcon('tray-idle.png')
const recordingImage = (): Electron.NativeImage => loadIcon('tray-recording.png')

// Tooltip: the status line from refresh(), plus a second line with live levels while recording.
let baseTooltip = ''
let statusLine = ''

function applyTooltip(): void {
  tray?.setToolTip(statusLine ? `${baseTooltip}\n${statusLine}` : baseTooltip)
}

/** Second tooltip line (plain text, e.g. live track levels); '' removes it. */
export function setTrayStatusLine(line: string): void {
  if (line === statusLine) return
  statusLine = line
  applyTooltip()
}

/** A balloon from the tray icon. Every notification goes through here: a second balloon can replace
 *  the first one still on screen, so a message raised within seconds of the last joins it. */
function showBalloon(title: string, text: string, warning: boolean): void {
  if (!tray) return
  const balloon = nextBalloon(lastBalloon, text, warning, Date.now())
  lastBalloon = balloon
  tray.displayBalloon({ title, content: balloon.text, iconType: balloon.warning ? 'warning' : 'info' })
}

/** One OS notification from the tray icon. On Windows a balloon, which Windows 10/11 show as a toast;
 *  unlike Notification it needs no Start-menu shortcut, so it works in the portable build too. */
export function notifyFromTray(title: string, content: string): void {
  if (tray && process.platform === 'win32') {
    showBalloon(title, content, true)
  } else if (Notification.isSupported()) {
    new Notification({ title, body: content }).show()
  }
}

export function createTray(): void {
  if (tray) return
  tray = new Tray(idleImage())
  tray.setToolTip(mt('tray.idle'))
  refresh()

  tray.on('click', () => toggleMainWindow())

  lastStatus = recordingStore.get().status
  recordingStore.on('change', () => {
    const { status } = recordingStore.get()
    // A new start: what the last balloon said (e.g. why the last attempt did not start) is over, so
    // the start's own messages are not joined to it.
    if (status === 'starting' && lastStatus !== 'starting') lastBalloon = null
    lastStatus = status
    refresh()
  })
  recordingStore.on('notice', (n: RecorderNotice) => showNotice(n))
}

/** A Windows notification from the tray icon: works for the installed and the portable build alike
 *  (a toast needs a Start-menu shortcut with the app id). */
function showNotice(n: RecorderNotice): void {
  if (!tray) return
  try {
    showBalloon('Cadence', n.body, n.level === 'warning')
  } catch (e) {
    log('warn', 'tray: could not show a notification:', e instanceof Error ? e.message : String(e))
  }
}

function refresh(): void {
  if (!tray) return
  const state = recordingStore.get()
  const active = recordingStore.isActive()
  // The last recording is still being saved (FLAC and mix take tens of seconds after a long
  // meeting). A new one can't start until then, so say so instead of offering a Start that does
  // nothing.
  const stopping = state.status === 'stopping'
  // At startup, until recordings an earlier run left unfinished are repaired.
  const repairing = state.status === 'idle' && state.repairing
  tray.setImage(active ? recordingImage() : idleImage())
  baseTooltip = active
    ? mt('tray.recording')
    : stopping
      ? `Cadence: ${mt('record.finishing')}`
      : repairing
        ? `Cadence: ${mt('record.repairing')}`
        : mt('tray.idle')
  applyTooltip() // plus the live levels line while recording (setTrayStatusLine)

  const menu = Menu.buildFromTemplate([
    active
      ? { label: `⏹  ${mt('tray.stop')}`, click: () => void stopRecording() }
      : stopping
        ? { label: mt('record.finishing'), enabled: false }
        : repairing
          ? { label: mt('record.repairing'), enabled: false }
          : { label: `▶  ${mt('tray.start')}`, click: () => void startRecording() },
    { type: 'separator' },
    { label: mt('tray.open'), click: () => showMainWindow() },
    { label: mt('tray.openFolder'), click: () => void openRecordsFolder() },
    { type: 'separator' },
    {
      label: mt('tray.quit'),
      click: () => {
        // While recording or saving, the app's before-quit handler asks first (see index.ts).
        setQuitting(true)
        app.quit()
      }
    }
  ])
  tray.setContextMenu(menu)
}

export function destroyTray(): void {
  tray?.destroy()
  tray = null
}
