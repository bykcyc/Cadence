import Store from 'electron-store'
import { app } from 'electron'
import { readdirSync, renameSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { DictationHistoryItem } from '@shared/types'
import { getSettings } from './settings'
import { log } from './logger'

/** What the history needs of electron-store; memoryStore stands in when the file cannot be used. */
interface HistoryStore {
  get(key: 'items'): DictationHistoryItem[]
  set(key: 'items', items: DictationHistoryItem[]): void
}

/** The history of this run only: dictation goes on, and the next start tries the file again. */
function memoryStore(): HistoryStore {
  let items: DictationHistoryItem[] = []
  return {
    get: () => items,
    set: (_key, next) => {
      items = next
    }
  }
}

// In memory until initHistory opens the file.
let store: HistoryStore = memoryStore()

function makeStore(): HistoryStore {
  return new Store<{ items: DictationHistoryItem[] }>({
    name: 'dictation-history',
    defaults: { items: [] }
  })
}

/** The code of an error (EPERM, ENOSPC) or its kind, never its message: a JSON syntax error quotes
 *  the text of the file, and that is dictated text. */
function codeOf(e: unknown): string {
  const code = (e as NodeJS.ErrnoException | null)?.code
  if (typeof code === 'string' && code) return code
  return e instanceof Error ? e.name : 'error'
}

const HISTORY_FILE = 'dictation-history.json'
/** A damaged history file put aside is named this, then the time in ms. */
const BROKEN_PREFIX = `${HISTORY_FILE}.broken-`

/** What the history functions throw: the code of the failure only (see codeOf). */
class HistoryError extends Error {
  constructor(readonly code: string) {
    super(`the dictation history cannot be used (${code})`)
    this.name = 'HistoryError'
  }
}

/** The text of an error from addHistory for the log, without anything the error may quote. */
export function historyErrorText(e: unknown): string {
  return e instanceof HistoryError ? e.message : codeOf(e)
}

/** Puts a dictation-history.json that cannot be read aside (as .broken-<time>, for the user to look
 *  at) and opens a fresh one; when that fails, the history of this run stays in memory. Returns
 *  null, or the code of what failed. */
function putBrokenFileAside(): string | null {
  const file = join(app.getPath('userData'), HISTORY_FILE)
  const copy = join(app.getPath('userData'), `${BROKEN_PREFIX}${Date.now()}`)
  try {
    renameSync(file, copy)
    log('warn', `dictation history: dictation-history.json cannot be read, moved aside as ${basename(copy)}`)
    store = makeStore()
    return null
  } catch (e) {
    store = memoryStore()
    return codeOf(e)
  }
}

/** Opens dictation-history.json. A file that cannot be read (cut off, edited by hand) is put aside
 *  and the history starts empty; when even that fails, the history of this run stays in memory.
 *  Either way dictation keeps working, and the file's text is never logged (a JSON syntax error
 *  quotes it). Throws, for the startup notice, only after the memory store is in place. */
export function initHistory(): void {
  try {
    store = makeStore()
    return
  } catch (e) {
    if (!(e instanceof SyntaxError)) {
      store = memoryStore()
      throw e // a file system error: its message has the path, not the text
    }
  }
  const failed = putBrokenFileAside()
  if (failed) {
    throw new Error(
      `dictation-history.json cannot be read, and putting it aside failed (${failed}); the history is kept in memory for this run`
    )
  }
}

/** Runs a read or write of the history. electron-store reads the file again at every access, so a
 *  file damaged while the app runs (a sync tool, a hand edit) is put aside here, as at startup, and
 *  the access tried once more. What it throws says only the error code, never the file's text. */
function withStore<T>(act: (s: HistoryStore) => T): T {
  try {
    return act(store)
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw new HistoryError(codeOf(e))
  }
  const failed = putBrokenFileAside()
  if (failed) {
    log('warn', `dictation history: dictation-history.json cannot be read, and putting it aside failed (${failed}); the history is kept in memory for this run`)
  }
  try {
    return act(store)
  } catch (e) {
    throw new HistoryError(codeOf(e))
  }
}

/** The saved items; a file that holds something else (edited by hand) counts as empty, and an item
 *  without its text is left out (the window would fail to draw an object as text). */
function itemsOf(s: HistoryStore): DictationHistoryItem[] {
  const items: unknown = s.get('items')
  if (!Array.isArray(items)) return []
  return items.filter(
    (i): i is DictationHistoryItem =>
      !!i && typeof i === 'object' && typeof i.text === 'string' && typeof i.at === 'string'
  )
}

export function addHistory(item: DictationHistoryItem): void {
  const limit = getSettings().dictationHistoryLimit || 5
  withStore((s) => s.set('items', [item, ...itemsOf(s)].slice(0, limit)))
}

export function getHistory(): DictationHistoryItem[] {
  return withStore(itemsOf)
}

/** True when the newest saved dictation result is less than `ms` old (the speech model is prewarmed
 *  at launch only for people who dictate). */
export function dictatedWithin(ms: number, now = Date.now()): boolean {
  try {
    const newest = withStore(itemsOf)[0]
    const at = newest ? Date.parse(newest.at) : NaN
    return Number.isFinite(at) && now - at < ms
  } catch {
    return false
  }
}

/** Empties the history, and deletes the copies of a damaged history file put aside earlier (they
 *  hold dictated text too). */
export function clearHistory(): void {
  try {
    withStore((s) => s.set('items', []))
  } finally {
    removeBrokenCopies()
  }
}

function removeBrokenCopies(): void {
  const dir = app.getPath('userData')
  let removed = 0
  try {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(BROKEN_PREFIX)) continue
      try {
        rmSync(join(dir, name), { force: true })
        removed++
      } catch (e) {
        log('warn', `dictation history: a put-aside copy cannot be deleted (${codeOf(e)})`)
      }
    }
  } catch (e) {
    log('warn', `dictation history: the put-aside copies cannot be listed (${codeOf(e)})`)
  }
  if (removed) log('info', `dictation history: ${removed} put-aside copies deleted`)
}
