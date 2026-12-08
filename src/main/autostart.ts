import { app } from 'electron'

/** The program Windows should start at login. The portable build runs from a copy it unpacks to
 *  %TEMP% and deletes on exit, so its own path (execPath) is gone by the next login: the launcher's
 *  path is in PORTABLE_EXECUTABLE_FILE. */
export function loginItemPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.PORTABLE_EXECUTABLE_FILE || process.execPath
}

/** What to register for launch at login. A minimized start is the --hidden argument (index.ts reads
 *  it): Electron 44 removed openAsHidden, which only ever worked on macOS 12 and older. */
export function loginItemSettings(
  enabled: boolean,
  startMinimized: boolean,
  env: NodeJS.ProcessEnv = process.env
): Electron.Settings {
  return {
    openAtLogin: enabled,
    path: loginItemPath(env),
    args: startMinimized ? ['--hidden'] : []
  }
}

/** Register/unregister launch-at-login. Guarded to packaged builds so we never
 *  register the dev Electron binary as a startup item during development. */
export function applyAutoStart(enabled: boolean, startMinimized: boolean): void {
  if (!app.isPackaged) return
  app.setLoginItemSettings(loginItemSettings(enabled, startMinimized))
}

export function syncAutoStartFromSettings(enabled: boolean, startMinimized: boolean): void {
  applyAutoStart(enabled, startMinimized)
}
