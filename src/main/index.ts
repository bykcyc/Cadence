import { app, BrowserWindow, dialog } from 'electron'
import { writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { electronApp, optimizer } from '@electron-toolkit/utils'
import { IPC } from '@shared/ipc'
import { registerDisplayMediaHandler } from './display-media'
import { initSettings, getSettings, onSettingsReloaded } from './settings'
import { ensureRecordsDir } from './meetings'
import { createMainWindow, showMainWindow, setQuitting, getMainWindow, applyThemeToWindow } from './windows'
import { createTray } from './tray'
import { syncAutoStartFromSettings } from './autostart'
import { registerIpc } from './ipc'
import { recordingStore } from './state'
import {
  startRecording,
  stopRecording,
  isRecordingFolder,
  recordingInProgress,
  saveRecordingForQuit,
  patchRecordingOnSessionEnd
} from './recording'
import { listMeetings, getMeeting } from './meetings'
import { runTranscription } from './jobs/transcribe'
import { recoverInterruptedJobs, repairUnfinishedRecordings } from './jobs/recover'
import { broadcast } from './broadcast'
import { mt } from './i18n'
import { registerMediaSchemePrivileges, registerMediaProtocol } from './media-protocol'
import { applyContentSecurityPolicy } from './security'
import { shutdownWorkers } from './ml-manager'
import { startWatcher, stopWatcher } from './watcher'
import { startLocalApi, stopLocalApi } from './local-api'
import { initHistory } from './dictation-history'
import {
  registerDictation,
  stopDictation,
  applyDictationBindings,
  scheduleAsrPrewarm,
  dictationInProgress,
  settleDictationForQuit,
  flushDictationForQuit
} from './dictation'
import { registerTts } from './tts'
import { ensureTtsPython } from './ml-manager'
import { destroyOverlay } from './overlay'
import { initLogger, log } from './logger'
import { quitPromptKeys } from './quit-prompt'

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

// Verification runs: no autostart entry, no watcher or local API, no quit prompt.
const automation =
  process.argv.includes('--selftest-record') ||
  process.argv.includes('--screenshots') ||
  process.argv.includes('--selftest-transcribe')

/** Settles once recordings an earlier run left unfinished are repaired (see runStartupRepair). */
let repairDone: Promise<void> = Promise.resolve()

/**
 * Startup repair of recordings an earlier run left unfinished (crash, power loss, quit while
 * saving), once the window and the tray are up. Until it is done a new recording cannot start (the
 * window and the tray say why), and the folder watcher is started only after it, so the watcher
 * never sees a folder half-repaired. Never rejects.
 */
async function runStartupRepair(watch: boolean): Promise<void> {
  try {
    await repairUnfinishedRecordings(isRecordingFolder)
  } catch (e) {
    log('error', 'recording repair failed:', e instanceof Error ? e.message : String(e))
  }
  recordingStore.set({ repairing: false })
  broadcast(IPC.meetingsChangedEvent)
  if (watch) startWatcher()
}

/** Windows ending the session (shutdown, restart, sign-out) sends no before-quit: note it in
 *  main.log and write the WAV sizes reached so far. The startup repair finishes the recording. A
 *  dictation still open keeps the text recognized so far (history and clipboard). */
function watchSessionEnd(): void {
  getMainWindow()?.on('session-end', () => {
    const rec = recordingStore.get()
    log(rec.status === 'idle' ? 'info' : 'warn', `Windows is ending the session, recorder ${rec.status}`)
    patchRecordingOnSessionEnd()
    flushDictationForQuit('Windows is ending the session')
  })
}

/** How long a quit may wait for the recording to be saved before it goes ahead anyway. */
const QUIT_SAVE_LIMIT_MS = 10_000
// The user agreed to quit while recording or saving, and that save is over: before-quit lets it through.
let quitApproved = false
let quitPromptOpen = false
// The user agreed to quit and the recording is being saved: another Quit meanwhile is held back
// (it would cut the save short), the agreed one quits when the save is over.
let quitSaving = false

/**
 * A quit while recording, saving or dictating: ask first (Cancel is the default). Agreed: stop the
 * capture, close the WAVs with their real sizes and write the duration, and let a dictation finish
 * its recognition (its text goes to the history and the clipboard, see settleDictationForQuit),
 * then quit. The FLAC step is left to the next start. All of it gets at most QUIT_SAVE_LIMIT_MS,
 * so a quit can never hang on it; the before-quit handler then keeps what the dictation has.
 */
async function confirmQuit(
  phase: 'recording' | 'saving' | null,
  dictation: 'recording' | 'finishing' | null
): Promise<void> {
  if (quitPromptOpen || quitSaving) return
  quitPromptOpen = true
  const what = [phase ? `recorder ${phase}` : '', dictation ? `dictation ${dictation}` : ''].filter(Boolean).join(', ')
  try {
    if (!automation) {
      const keys = quitPromptKeys(phase, dictation)
      const opts: Electron.MessageBoxOptions = {
        type: 'warning',
        buttons: [mt(keys.button), mt('dialog.cancel')],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        title: 'Cadence',
        message: mt(keys.title),
        detail: keys.detail.map((key) => mt(key)).join('\n\n')
      }
      // Parented only to a visible window: on the hidden (tray) window the dialog would not show.
      const win = getMainWindow()
      const res = win?.isVisible() ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts)
      if (res.response !== 0) {
        log('info', `quit cancelled by the user (${what})`)
        return
      }
    }
  } finally {
    quitPromptOpen = false
  }
  quitSaving = true
  log('warn', `app quitting during ${what}: saving first`)
  const t0 = Date.now()
  // Both, whatever was asked about: a recording or a dictation may have started while the dialog
  // was open. Each is a no-op when it has nothing to save.
  const saved = await Promise.race([
    Promise.all([
      saveRecordingForQuit().catch((e) =>
        log('error', 'recorder: saving before the quit failed:', e instanceof Error ? e.message : String(e))
      ),
      settleDictationForQuit().catch((e) =>
        log('error', 'dictation: finishing before the quit failed:', e instanceof Error ? e.message : String(e))
      )
    ]).then(() => true),
    delay(QUIT_SAVE_LIMIT_MS).then(() => false)
  ])
  if (saved) log('info', `saving before the quit took ${Date.now() - t0} ms (${what})`)
  else log('error', `saving before the quit took over ${QUIT_SAVE_LIMIT_MS / 1000} s (${what}), quitting anyway`)
  quitApproved = true
  setQuitting(true)
  app.quit()
}

/** Headless capture check: record ~6s then quit. Enabled only via --selftest-record. */
async function runSelfTestRecord(): Promise<void> {
  await delay(2500) // let the renderer + audio graph initialise
  await repairDone // a start is refused until then
  await startRecording()
  await delay(6000)
  await stopRecording()
  await new Promise<void>((resolve) => {
    const started = Date.now()
    const timer = setInterval(() => {
      if (recordingStore.get().status === 'idle' || Date.now() - started > 9000) {
        clearInterval(timer)
        resolve()
      }
    }, 200)
  })
  setQuitting(true)
  app.quit()
}

/** Transcribe the newest meeting(s) then quit. Verification only (--selftest-transcribe).
 *  `--selftest-count=N` starts the N newest at once (exercises the one-at-a-time job queue). */
async function runSelfTestTranscribe(): Promise<void> {
  await delay(800)
  await repairDone // never transcribe a meeting the startup repair is still working on
  const meetings = await listMeetings()
  if (meetings.length === 0) {
    console.log('[selftest] no meetings')
    setQuitting(true)
    app.quit()
    return
  }
  const countArg = process.argv.find((a) => a.startsWith('--selftest-count='))
  const count = Math.max(1, Number(countArg?.split('=')[1]) || 1)
  const ids = meetings.slice(0, count).map((m) => m.id)
  console.log('[selftest] transcribing', ids.join(', '))
  await Promise.all(ids.map((id) => runTranscription(id, false)))
  for (const id of ids) {
    const m = await getMeeting(id)
    const a = m?.artifacts.transcript
    console.log(`[selftest] ${id} transcript status: ${a?.status}${a?.error ? ` (${a.error})` : ''}`)
  }
  setQuitting(true)
  app.quit()
}

/** Capture the meetings + settings screens to PNGs, then quit. Dev/verification only. */
async function runScreenshots(): Promise<void> {
  const win = getMainWindow()
  if (!win) return
  if (win.webContents.isLoading()) {
    await new Promise<void>((r) => win.webContents.once('did-finish-load', () => r()))
  }
  await delay(1500)
  const out = join(app.getAppPath(), 'screenshots')
  await mkdir(out, { recursive: true })
  const meetings = await win.webContents.capturePage()
  await writeFile(join(out, 'meetings.png'), meetings.toPNG())

  await win.webContents.executeJavaScript("location.hash = '#settings'")
  await delay(900)
  await writeFile(join(out, 'settings.png'), (await win.webContents.capturePage()).toPNG())

  const all = await listMeetings()
  if (all[0]) {
    await win.webContents.executeJavaScript(`location.hash = '#meeting/${all[0].id}'`)
    await delay(1200)
    await writeFile(join(out, 'detail.png'), (await win.webContents.capturePage()).toPNG())
  }
  setQuitting(true)
  app.quit()
}

// Must run before app is ready: registers the tmedia:// scheme as privileged.
registerMediaSchemePrivileges()

const gotLock = app.requestSingleInstanceLock()

if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    showMainWindow()
  })

  app.whenReady().then(async () => {
    electronApp.setAppUserModelId('com.cadence.app')
    app.on('browser-window-created', (_, window) => {
      optimizer.watchWindowShortcuts(window)
    })

    initLogger()
    initSettings()
    initHistory()
    await ensureRecordsDir()
    // Before any job can start: un-stick meetings left "running" by a previous run that was cut short.
    await recoverInterruptedJobs()
    // Until unfinished recordings are repaired (runStartupRepair, below), Start is disabled.
    recordingStore.set({ repairing: true })
    applyContentSecurityPolicy()
    registerMediaProtocol()
    // System audio (loopback of the Windows default output) for every getDisplayMedia of the
    // recorder, for the whole run: a re-open after a device change needs no round-trip.
    registerDisplayMediaHandler()
    // Skip autostart registration in automation runs so a temp build path
    // never gets written into Windows startup.
    if (!automation) syncAutoStartFromSettings(getSettings().autoStart, getSettings().startMinimized)
    registerIpc()
    if (!automation) {
      // The folder watcher starts after the startup repair (runStartupRepair).
      startLocalApi()
      registerTts() // TTS playback-ended IPC; hotkey bindings applied via dictation manager
      registerDictation() // starts the global key hook; bindings active only if enabled
      // If settings.json is changed by another process (e.g. a freshly-installed instance, or one
      // that lingered after an update), reload it and re-apply hotkey bindings so this instance can
      // never keep serving a stale API key / hotkey set. The key itself is read fresh per request.
      onSettingsReloaded(() => applyDictationBindings())
      // Pre-warm the lightweight read-aloud engine in the background so the first use is fast.
      if (getSettings().ttsEnabled) void ensureTtsPython().catch(() => {})
    }

    const launchedHidden = process.argv.includes('--hidden')
    createMainWindow(!launchedHidden)
    applyThemeToWindow(getSettings().theme)
    createTray()
    watchSessionEnd()
    repairDone = runStartupRepair(!automation)
    // Dictation on and used lately: load the speech model a few seconds after launch (it holds VRAM
    // from then on).
    if (!automation) scheduleAsrPrewarm()

    if (process.argv.includes('--selftest-record')) {
      void runSelfTestRecord()
    }
    if (process.argv.includes('--screenshots')) {
      void runScreenshots()
    }
    if (process.argv.includes('--selftest-transcribe')) {
      void runSelfTestTranscribe()
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow(true)
      else showMainWindow()
    })
  })

  // App lives in the tray; closing the window hides it. Keep running when no
  // windows are visible. (We never reach the macOS-only quit path on Windows.)
  app.on('window-all-closed', () => {
    // intentionally empty: stay alive in tray
  })

  app.on('before-quit', (e) => {
    // Another Quit while an agreed one saves the recording: held back, the agreed one quits when
    // the save is over (or its time is up). Going through now would cut the save short.
    if (quitSaving && !quitApproved) {
      e.preventDefault()
      setQuitting(false)
      return
    }
    const phase = recordingInProgress()
    const dictation = dictationInProgress()
    if ((phase || dictation) && !quitApproved) {
      // Ask first (tray Quit, or any other app.quit). Until the user agrees the app keeps running,
      // so the main window, which runs the capture, must go on hiding on close.
      e.preventDefault()
      setQuitting(false)
      void confirmQuit(phase, dictation)
      return
    }
    // A quit cuts short a recording or its finalize: say so, or main.log just stops mid-finalize.
    const rec = recordingStore.get()
    if (rec.status === 'idle') log('info', 'app quitting')
    else log('warn', `app quitting while the recorder is ${rec.status}${rec.meetingId ? ` (${rec.meetingId})` : ''}`)
    // Before the speech worker stops: a dictation still open keeps the text recognized so far.
    flushDictationForQuit('the app is quitting')
    shutdownWorkers()
    stopWatcher()
    stopLocalApi()
    stopDictation()
    destroyOverlay()
  })
}
