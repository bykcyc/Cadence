import { app, BrowserWindow, dialog } from 'electron'
import { writeFile, mkdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { electronApp, optimizer } from '@electron-toolkit/utils'
import { IPC } from '@shared/ipc'
import { registerDisplayMediaHandler } from './display-media'
import { initSettings, getSettings, settingsResetCopy, getRecordsDir } from './settings'
import { ensureRecordsDir } from './meetings'
import { createMainWindow, showMainWindow, setQuitting, getMainWindow, applyThemeToWindow } from './windows'
import { createTray, notifyFromTray } from './tray'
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
  watchCapturePage,
  stopDictation,
  scheduleAsrPrewarm,
  dictationInProgress,
  settleDictationForQuit,
  flushDictationForQuit
} from './dictation'
import { registerTts } from './tts'
import { ensureTtsPython } from './ml-manager'
import { destroyOverlay } from './overlay'
import { startStallWatch } from './stall-watch'
import { initLogger, log } from './logger'
import { quitPromptKeys } from './quit-prompt'

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/**
 * The app cannot start (no settings, no window): say why in a dialog and exit. Before this, a failed
 * start left a process with no window and no tray that held the single-instance lock, so every later
 * start did nothing until it was ended in the Task Manager.
 */
function failStartup(e: unknown): void {
  log('error', 'startup failed:', e instanceof Error ? (e.stack ?? e.message) : String(e))
  try {
    dialog.showErrorBox('Cadence', mt('startup.fatal', { error: errText(e).slice(0, 300) }))
  } catch {
    // no dialog either: the log has it
  }
  app.exit(1)
}

/** A verification flag (--screenshots, --selftest-record, --selftest-transcribe). An installed build
 *  takes them only with CADENCE_DEBUG=1 in its environment: a shortcut with such a flag would
 *  otherwise record or transcribe on its own. */
function debugFlag(flag: string): boolean {
  return process.argv.includes(flag) && (!app.isPackaged || process.env.CADENCE_DEBUG === '1')
}

// Verification runs: no autostart entry, no watcher or local API, no quit prompt.
const automation = debugFlag('--selftest-record') || debugFlag('--screenshots') || debugFlag('--selftest-transcribe')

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
    try {
      electronApp.setAppUserModelId('com.cadence.app')
      app.on('browser-window-created', (_, window) => {
        optimizer.watchWindowShortcuts(window)
      })
      try {
        initLogger()
      } catch {
        // no log file: the app works on without one
      }
      startStallWatch()
      // Without settings nothing works. A settings.json that cannot be read is put aside and the
      // app starts from the defaults (told below); any other failure ends the start (failStartup).
      initSettings()
    } catch (e) {
      failStartup(e)
      return
    }

    // Steps after the settings: each on its own, so one that fails is logged and the others still
    // run. The window and the tray come first, so that whatever fails after them the app is there
    // to say so.
    let failed = 0
    const step = async (name: string, fn: () => unknown): Promise<boolean> => {
      try {
        await fn()
        return true
      } catch (e) {
        failed++
        log('error', `startup: ${name} failed:`, e instanceof Error ? (e.stack ?? e.message) : String(e))
        return false
      }
    }

    // Until unfinished recordings are repaired (runStartupRepair, below), Start is disabled.
    recordingStore.set({ repairing: true })
    await step('content security policy', () => applyContentSecurityPolicy())
    await step('media protocol', () => registerMediaProtocol())
    // System audio (loopback of the Windows default output) for every getDisplayMedia of the
    // recorder, for the whole run: a re-open after a device change needs no round-trip.
    await step('display media handler', () => registerDisplayMediaHandler())
    // Before the window: its first calls (settings, meetings) need the handlers. A job started from
    // the window before the job recovery below waits until it is done (waitForJobRecovery).
    await step('IPC', () => registerIpc())
    // Also before the window: dictation must see the page's first "capture ready" signal, while
    // the dictation step itself (key hook, overlay) runs after the window.
    await step('capture page watch', () => watchCapturePage())
    try {
      const launchedHidden = process.argv.includes('--hidden')
      createMainWindow(!launchedHidden)
      applyThemeToWindow(getSettings().theme)
    } catch (e) {
      failStartup(e)
      return
    }
    await step('tray', () => createTray())
    await step('session end watch', () => watchSessionEnd())

    await step('dictation history', () => initHistory())
    // Skip autostart registration in automation runs so a temp build path
    // never gets written into Windows startup.
    if (!automation) {
      await step('autostart', () => syncAutoStartFromSettings(getSettings().autoStart, getSettings().startMinimized))
    }
    if (!automation) {
      // Before the records folder and the job recovery below: on a slow or unreachable records folder
      // (a network share) those can take long, and the API, read-aloud and dictation must not wait.
      // The folder watcher starts after the startup repair (runStartupRepair).
      await step('local API', () => startLocalApi())
      await step('read-aloud', () => registerTts()) // TTS playback-ended IPC; hotkey bindings applied via dictation manager
      await step('dictation', () => registerDictation()) // starts the global key hook; bindings active only if enabled
      // Dictation on and used lately: load the speech model a few seconds after launch (it holds
      // VRAM from then on). Set up here, not after the records folder: that can take long.
      scheduleAsrPrewarm()
      // Pre-warm the lightweight read-aloud engine in the background so the first use is fast.
      if (getSettings().ttsEnabled) void ensureTtsPython().catch(() => {})
    }
    const recordsOk = await step('records folder', () => ensureRecordsDir())
    // Un-stick meetings left "running" by a previous run that was cut short; the window, open by
    // now, gets the corrected list.
    await step('job recovery', async () => {
      if (await recoverInterruptedJobs()) broadcast(IPC.meetingsChangedEvent)
    })

    repairDone = runStartupRepair(!automation)
    // One notification (a second one would replace the first): the most important problem.
    const resetCopy = settingsResetCopy()
    const problem = resetCopy
      ? mt('startup.settingsReset', { file: basename(resetCopy) })
      : !recordsOk
        ? mt('startup.recordsDirFailed', { path: getRecordsDir() })
        : failed > 0
          ? mt('startup.partial')
          : null
    if (problem) notifyFromTray(mt('startup.problemTitle'), problem)

    if (debugFlag('--selftest-record')) {
      void runSelfTestRecord()
    }
    if (debugFlag('--screenshots')) {
      void runScreenshots()
    }
    if (debugFlag('--selftest-transcribe')) {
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
