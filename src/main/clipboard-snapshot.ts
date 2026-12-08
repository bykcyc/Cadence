// A copy of everything on the clipboard, taken before a paste or a copy puts text there and written
// back afterwards (inject.ts). Since Electron 44 the clipboard follows the W3C Clipboard API:
// clipboard.read() lists every format the clipboard holds, the standard MIME types plus each raw
// Windows format as 'electron application/osclipboard;format="..."', so an image, copied files
// (text/uri-list) or an Excel range come back as they were, not only their text. Pure: the clipboard
// and the ClipboardItem constructor are passed in, so this is unit-tested without Electron.

/** What inject.ts needs of Electron's clipboard module. */
export interface ClipboardLike {
  read(): Promise<ReadonlyArray<ClipboardEntryLike>>
  write(items: unknown[]): Promise<void>
  readText(): Promise<string>
  writeText(text: string): Promise<void>
  clear(): void
}

/** An entry of clipboard.read(). Its payloads are read lazily: they must be read before the clipboard
 *  changes. */
export interface ClipboardEntryLike {
  readonly types: readonly string[]
  getType(type: string): Promise<unknown>
}

/** One clipboard entry, read out: payload (a Blob, or the bookmark object) per type. */
export type ClipboardRecord = Record<string, unknown>

export interface ClipboardSnapshot {
  entries: ClipboardRecord[]
  /** Bytes held (Blob sizes). */
  bytes: number
  /** Kept only the text: the formats would have taken more than the limit, or could not be read. */
  textOnly: boolean
  /** Types that could not be read (left out). */
  skipped: string[]
}

/** Past this, only the text is kept: a huge image or an Office copy must not hold hundreds of MB. */
export const SNAPSHOT_MAX_BYTES = 64 * 1024 * 1024

function payloadBytes(payload: unknown): number {
  return payload && typeof payload === 'object' && 'size' in payload && typeof payload.size === 'number'
    ? payload.size
    : 0
}

async function textOnly(cb: ClipboardLike, skipped: string[]): Promise<ClipboardSnapshot> {
  let text = ''
  try {
    text = await cb.readText()
  } catch {
    text = ''
  }
  return { entries: text ? [{ 'text/plain': text }] : [], bytes: 0, textOnly: true, skipped }
}

/**
 * Read every format of every clipboard entry now. A type that fails to read is left out (and named in
 * `skipped`); when the whole read fails, or the formats exceed `maxBytes`, only the text is kept.
 */
export async function snapshotClipboard(
  cb: ClipboardLike,
  maxBytes = SNAPSHOT_MAX_BYTES
): Promise<ClipboardSnapshot> {
  let items: ReadonlyArray<ClipboardEntryLike>
  try {
    items = await cb.read()
  } catch {
    return textOnly(cb, ['(clipboard.read failed)'])
  }
  const entries: ClipboardRecord[] = []
  const skipped: string[] = []
  let bytes = 0
  for (const item of items) {
    const record: ClipboardRecord = {}
    for (const type of item.types) {
      try {
        const payload = await item.getType(type)
        bytes += payloadBytes(payload)
        if (bytes > maxBytes) return textOnly(cb, skipped)
        record[type] = payload
      } catch {
        skipped.push(type)
      }
    }
    if (Object.keys(record).length) entries.push(record)
  }
  return { entries, bytes, textOnly: false, skipped }
}

/** Put the snapshot back: its entries, or an empty clipboard when it held nothing. */
export async function restoreSnapshot(
  cb: ClipboardLike,
  snap: ClipboardSnapshot,
  makeItem: (record: ClipboardRecord) => unknown
): Promise<void> {
  if (snap.entries.length === 0) {
    cb.clear()
    return
  }
  await cb.write(snap.entries.map(makeItem))
}

/**
 * Restore the snapshot only if the clipboard still holds `ours` (what the paste or the copy left
 * there): text the user copied meanwhile is never overwritten. Returns whether it restored.
 */
export async function restoreIfUnchanged(
  cb: ClipboardLike,
  snap: ClipboardSnapshot,
  ours: string,
  makeItem: (record: ClipboardRecord) => unknown
): Promise<boolean> {
  let now: string
  try {
    now = await cb.readText()
  } catch {
    return false
  }
  if (now !== ours) return false
  await restoreSnapshot(cb, snap, makeItem)
  return true
}
