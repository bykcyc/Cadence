/** The message of an error from a main-process handler, as the user should read it. Electron puts
 *  "Error invoking remote method 'channel': Error: " in front of what the handler threw. */
export function ipcErrorText(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e)
  return text.replace(/^Error invoking remote method '[^']*':\s*(?:[A-Za-z]*Error:\s*)?/, '')
}
