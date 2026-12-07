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

  mainWindow.on('ready-to-show', () => {
    if (show) mainWindow?.show()
  })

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

  // Renderer console (Electron 33: level 0 verbose, 1 info, 2 warning, 3 error). Warnings and errors
  // go to main.log, since console output is lost in a packaged build; lower levels are printed in
  // dev only, as before.
  mainWindow.webContents.on('console-message', (_e, level, message, line, sourceId) => {
    if (level >= 2) {
      const where = sourceId ? ` (${basename(sourceId.split('?')[0])}:${line})` : ''
      const text = `${message.slice(0, 500)}${where}`
      const pass = rendererConsole.check(text)
      if (!pass) return
      const notes = [
        pass.repeats ? `repeated ${pass.repeats} more times` : '',
        pass.rateDropped ? `${pass.rateDropped} other renderer messages dropped` : ''
      ].filter(Boolean)
      log(
        level >= 3 ? 'error' : 'warn',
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
