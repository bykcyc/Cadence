import { BrowserWindow, shell, nativeTheme } from 'electron'
import { basename, join } from 'node:path'
import { is } from '@electron-toolkit/utils'
import type { AppSettings } from '@shared/types'
import { resourcePath } from './resources'
import { log } from './logger'
import { RepeatFilter } from './repeat-filter'
import { recordingStore } from './state'

let mainWindow: BrowserWindow | null = null
let quitting = false
let themeListenerAttached = false
// Renderer warnings/errors forwarded to main.log: the same text at most once per 10 s (backing off
// to once an hour while it keeps repeating), and at most 30 lines per 10 s overall, so a renderer
// stuck in a loop can't flood the log during a days-long tray session.
const rendererConsole = new RepeatFilter(10_000, 30)
// Told when the main window's page process is gone (the recorder: meeting capture runs there).
const rendererGoneListeners: Array<() => void> = []
// When the page was last reloaded after its process was gone (0 = never).
let lastGoneReload = 0

/** Subscribe to the main window's page process going away (crash, kill, out of memory). */
export function onRendererGone(fn: () => void): void {
  rendererGoneListeners.push(fn)
}

/** How long after did-finish-load a window still waiting for 'ready-to-show' is shown anyway. */
const READY_TO_SHOW_GRACE_MS = 500

function overlayColors(dark: boolean): { color: string; symbolColor: string; height: number } {
  return dark
    ? { color: '#171717', symbolColor: '#e5e5ea', height: 40 }
    : { color: '#ffffff', symbolColor: '#3f3f46', height: 40 }
}

/** Sync the native window controls (min/max/close) + dialogs to the app theme. */
export function applyThemeToWindow(theme: AppSettings['theme']): void {
  nativeTheme.themeSource = theme
  if (process.platform === 'win32' && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setTitleBarOverlay(overlayColors(nativeTheme.shouldUseDarkColors))
  }
}

export function setQuitting(value: boolean): void {
  quitting = value
}

export function getMainWindow(): BrowserWindow | null {
  return mainWindow && !mainWindow.isDestroyed() ? mainWindow : null
}

export function createMainWindow(show = true): BrowserWindow {
  const existing = getMainWindow()
  if (existing) {
    if (show) showMainWindow()
    return existing
  }

  mainWindow = new BrowserWindow({
    width: 1140,
    height: 780,
    minWidth: 900,
    minHeight: 600,
    show: false,
    backgroundColor: '#f5f5f7',
    title: 'Cadence',
    icon: resourcePath('icon.png'),
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#ffffff',
      symbolColor: '#3f3f46',
      height: 40
    },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      backgroundThrottling: false,
      // Needed so the recorder running inside this window keeps capturing audio
      // while the window is hidden to the tray.
      webSecurity: true
    }
  })

  // Shown once its first paint is ready. electron#54025: since 44.4, a window created with
  // show: false and a titleBarOverlay may never get 'ready-to-show' on Windows, which left the app
  // invisible: did-finish-load (which does fire) shows it a moment later if it is still hidden.
  // Either way it is shown once, and only when this start asked for it (not a --hidden start).
  if (show) {
    let shown = false
    const showOnce = (why: string): void => {
      const win = mainWindow
      if (shown || !win || win.isDestroyed()) return
      shown = true
      if (why !== 'ready-to-show') log('warn', `window: no ready-to-show, shown after ${why}`)
      win.show()
    }
    mainWindow.once('ready-to-show', () => showOnce('ready-to-show'))
    mainWindow.webContents.once('did-finish-load', () => {
      setTimeout(() => showOnce('did-finish-load'), READY_TO_SHOW_GRACE_MS)
    })
  }

  // Close button hides to tray instead of quitting (app lives in the tray).
  mainWindow.on('close', (e) => {
    if (!quitting) {
      e.preventDefault()
      mainWindow?.hide()
    }
  })

  // Minimize also goes to the tray (tray-centric app).
  mainWindow.on('minimize', () => {
    mainWindow?.hide()
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })

  // Keep native window controls in sync when the OS theme changes (theme: system).
  if (!themeListenerAttached) {
    themeListenerAttached = true
    nativeTheme.on('updated', () => {
      if (process.platform === 'win32' && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setTitleBarOverlay(overlayColors(nativeTheme.shouldUseDarkColors))
      }
    })
  }

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  // Renderer console (since Electron 35 the details come on the event, level 'debug' | 'info' |
  // 'warning' | 'error'). Warnings and errors go to main.log, since console output is lost in a
  // packaged build; lower levels are printed in dev only, as before.
  mainWindow.webContents.on('console-message', (e) => {
    const { level, message, lineNumber, sourceId } = e
    if (level === 'warning' || level === 'error') {
      const where = sourceId ? ` (${basename(sourceId.split('?')[0])}:${lineNumber})` : ''
      const text = `${message.slice(0, 500)}${where}`
      const pass = rendererConsole.check(text)
      if (!pass) return
      const notes = [
        pass.repeats ? `repeated ${pass.repeats} more times` : '',
        pass.rateDropped ? `${pass.rateDropped} other renderer messages dropped` : ''
      ].filter(Boolean)
      log(
        level === 'error' ? 'error' : 'warn',
        `renderer: ${text}${notes.length ? ` [${notes.join('; ')}]` : ''}`
      )
    } else if (is.dev) {
      console.log('[renderer]', message)
    }
  })

  // Meeting capture runs in this renderer. If it crashes or hangs, capture just stops (no 'error'
  // or 'stopped' event), so record why, and whether a recording was running. When it is gone, the
  // recorder saves what it got (listener) and the page is reloaded.
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    log(
      details.reason === 'clean-exit' ? 'warn' : 'error',
      `renderer gone: ${details.reason} (exit code ${details.exitCode}), recorder ${recordingStore.get().status}`
    )
    for (const fn of rendererGoneListeners) fn()
    if (quitting) return
    // Reload the page: until then the window stays blank and nothing can be recorded. Not again
    // within a minute of the last such reload, so a page that keeps crashing can't loop.
    const now = Date.now()
    if (now - lastGoneReload < 60_000) {
      log('error', 'renderer gone again within a minute of its reload: not reloading, restart the app')
      return
    }
    lastGoneReload = now
    setTimeout(() => {
      const win = getMainWindow()
      if (!win || quitting) return
      log('info', 'renderer: reloading the page after its process was gone')
      win.webContents.reload()
    }, 1000)
  })
  mainWindow.webContents.on('unresponsive', () => {
    log('warn', `renderer not responding, recorder ${recordingStore.get().status}`)
  })
  mainWindow.webContents.on('responsive', () => {
    log('info', 'renderer responding again')
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }

  return mainWindow
}

export function showMainWindow(): void {
  const win = getMainWindow() ?? createMainWindow(true)
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

export function toggleMainWindow(): void {
  const win = getMainWindow()
  if (win && win.isVisible() && !win.isMinimized()) {
    win.hide()
  } else {
    showMainWindow()
  }
}
