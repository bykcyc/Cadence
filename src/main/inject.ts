import { clipboard, ClipboardItem } from 'electron'
import { uIOhook } from 'uiohook-napi'
import { heldKeycodes } from './hotkeys'
import { copySteps, pasteSteps, runKeySteps, type KeyStep } from './key-steps'
import {
  restoreIfUnchanged,
  snapshotClipboard,
  type ClipboardRecord,
  type ClipboardSnapshot
} from './clipboard-snapshot'
import { log } from './logger'

// Since Electron 44 every clipboard call is async (W3C Clipboard API), so each one is awaited.

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

const makeItem = (record: ClipboardRecord): ClipboardItem =>
  new ClipboardItem(record as ConstructorParameters<typeof ClipboardItem>[0])

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** Send the keys in-process through uiohook-napi (SendInput). It needs no running key hook, and the
 *  hook does not see these keys (it reports real keys only). Replaces a PowerShell process per paste,
 *  which compiled C# with Add-Type each time (0.7-0.9 s). */
function sendKeys(steps: KeyStep[]): Promise<void> {
  return runKeySteps(steps, (key, dir) => uIOhook.keyToggle(key, dir), sleep)
}

export async function copyToClipboard(text: string): Promise<void> {
  await clipboard.writeText(text)
}

/** Every format on the clipboard now, for a restore later; null when it could not be read at all. */
async function takeSnapshot(what: string): Promise<ClipboardSnapshot | null> {
  try {
    const snap = await snapshotClipboard(clipboard)
    if (snap.textOnly) log('info', `${what}: the clipboard is kept as text only (too large, or not readable)`)
    else if (snap.skipped.length) log('info', `${what}: clipboard formats not kept: ${snap.skipped.join(', ').slice(0, 300)}`)
    return snap
  } catch (e) {
    log('warn', `${what}: could not read the clipboard to restore it later:`, errText(e))
    return null
  }
}

/** Put the snapshot back if the clipboard still holds `ours` (never over something copied since). */
async function putBack(what: string, snap: ClipboardSnapshot, ours: string): Promise<void> {
  try {
    if (!(await restoreIfUnchanged(clipboard, snap, ours, makeItem))) {
      log('info', `${what}: the clipboard changed meanwhile, not restored`)
    }
  } catch (e) {
    log('warn', `${what}: could not restore the clipboard:`, errText(e))
  }
}

/** Paste `text` at the cursor: put it on the clipboard and synthesize Ctrl+V into the foreground app
 *  (our windows never take focus). Optionally restore the clipboard afterwards, all its formats. */
export async function insertText(text: string, restoreClipboard: boolean): Promise<void> {
  const previous = restoreClipboard ? await takeSnapshot('paste') : null
  await clipboard.writeText(text)
  await sendKeys(pasteSteps(heldKeycodes()))
  if (previous) {
    // The target app reads the clipboard when it handles the Ctrl+V: give it time first.
    setTimeout(() => void putBack('paste', previous, text), 600)
  }
}

/** Copy the current selection (Ctrl+C) and return its text, restoring the prior clipboard (all its
 *  formats). */
export async function copySelection(): Promise<string> {
  const previous = await takeSnapshot('copy selection')
  const sentinel = `__cadence_sel_${Date.now()}__`
  await clipboard.writeText(sentinel)
  await sendKeys(copySteps(heldKeycodes()))
  let text = ''
  for (let i = 0; i < 24; i++) {
    await sleep(50)
    const cur = await clipboard.readText()
    if (cur && cur !== sentinel) {
      text = cur
      break
    }
  }
  // Nothing copied: the sentinel is still there and goes too.
  if (previous) setTimeout(() => void putBack('copy selection', previous, text || sentinel), 60)
  return text.trim()
}
