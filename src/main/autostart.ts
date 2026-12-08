import { app } from 'electron'

/** The program Windows should start at login. The portable build runs from a copy it unpacks to
 *  %TEMP% and deletes on exit, so its own path (execPath) is gone by the next login: the launcher's
 *  path is in PORTABLE_EXECUTABLE_FILE. */
export function loginItemPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.PORTABLE_EXECUTABLE_FILE || process.execPath
}

/** Register/unregister launch-at-login. Guarded to packaged builds so we never
 *  register the dev Electron binary as a startup item during development. */
export function applyAutoStart(enabled: boolean, startMinimized: boolean): void {
  if (!app.isPackaged) return
  app.setLoginItemSettings({
    openAtLogin: enabled,
    openAsHidden: startMinimized,
    path: loginItemPath(),
    args: startMinimized ? ['--hidden'] : []
  })
}

export function syncAutoStartFromSettings(enabled: boolean, startMinimized: boolean): void {
  applyAutoStart(enabled, startMinimized)
}
