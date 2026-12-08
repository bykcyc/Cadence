import { describe, it, expect } from 'vitest'
import {
  restoreIfUnchanged,
  restoreSnapshot,
  snapshotClipboard,
  type ClipboardEntryLike,
  type ClipboardLike,
  type ClipboardRecord
} from './clipboard-snapshot'

/** A clipboard stand-in that holds entries the way Electron 44+ reads them: types, lazily read. */
class FakeClipboard implements ClipboardLike {
  entries: ClipboardRecord[] = []
  failRead = false
  failTypes = new Set<string>()
  cleared = 0
  writes = 0

  async read(): Promise<ClipboardEntryLike[]> {
    if (this.failRead) throw new Error('read failed')
    // Lazy, as in Electron: a payload is read from the clipboard as it is when getType runs.
    return this.entries.map((_, i) => ({
      types: Object.keys(this.entries[i] ?? {}),
      getType: async (type: string) => {
        if (this.failTypes.has(type)) throw new Error(`no ${type}`)
        const now = this.entries[i]
        if (!now || !(type in now)) throw new Error('gone')
        return now[type]
      }
    }))
  }
  async write(items: unknown[]): Promise<void> {
    this.writes++
    this.entries = items.map((it) => ({ ...(it as { record: ClipboardRecord }).record }))
  }
  async readText(): Promise<string> {
    const t = this.entries[0]?.['text/plain']
    return typeof t === 'string' ? t : t instanceof Blob ? await t.text() : ''
  }
  async writeText(text: string): Promise<void> {
    this.entries = [{ 'text/plain': text }]
  }
  clear(): void {
    this.cleared++
    this.entries = []
  }
}

const makeItem = (record: ClipboardRecord): { record: ClipboardRecord } => ({ record })

const png = new Blob([new Uint8Array([137, 80, 78, 71, 1, 2, 3])], { type: 'image/png' })
const RAW = 'electron application/osclipboard;format="Biff12"'

describe('snapshotClipboard()', () => {
  it('keeps every format of every entry, raw Windows formats too', async () => {
    const cb = new FakeClipboard()
    cb.entries = [{ 'text/plain': 'synthetic', 'image/png': png, [RAW]: new Blob(['xl']) }]
    const snap = await snapshotClipboard(cb)
    expect(snap.textOnly).toBe(false)
    expect(Object.keys(snap.entries[0])).toEqual(['text/plain', 'image/png', RAW])
    expect(snap.entries[0]['image/png']).toBe(png)
    expect(snap.bytes).toBe(png.size + 2)
  })

  it('reads the payloads now, so a later write cannot change what is restored', async () => {
    const cb = new FakeClipboard()
    cb.entries = [{ 'image/png': png }]
    const snap = await snapshotClipboard(cb)
    await cb.writeText('dictated text')
    await restoreSnapshot(cb, snap, makeItem)
    expect(cb.entries).toEqual([{ 'image/png': png }])
  })

  it('leaves out a format that cannot be read and names it', async () => {
    const cb = new FakeClipboard()
    cb.entries = [{ 'text/plain': 'a', 'text/rtf': 'b' }]
    cb.failTypes.add('text/rtf')
    const snap = await snapshotClipboard(cb)
    expect(snap.entries).toEqual([{ 'text/plain': 'a' }])
    expect(snap.skipped).toEqual(['text/rtf'])
  })

  it('keeps only the text past the size limit', async () => {
    const cb = new FakeClipboard()
    cb.entries = [{ 'text/plain': 'caption', 'image/png': png }]
    const snap = await snapshotClipboard(cb, 4)
    expect(snap).toMatchObject({ textOnly: true, entries: [{ 'text/plain': 'caption' }] })
  })

  it('keeps only the text when the clipboard cannot be listed', async () => {
    const cb = new FakeClipboard()
    cb.entries = [{ 'text/plain': 'caption' }]
    cb.failRead = true
    expect((await snapshotClipboard(cb)).entries).toEqual([{ 'text/plain': 'caption' }])
  })

  it('is empty for an empty clipboard', async () => {
    const snap = await snapshotClipboard(new FakeClipboard())
    expect(snap.entries).toEqual([])
  })
})

describe('restoreSnapshot()', () => {
  it('clears the clipboard when it held nothing before', async () => {
    const cb = new FakeClipboard()
    const snap = await snapshotClipboard(cb)
    await cb.writeText('dictated text')
    await restoreSnapshot(cb, snap, makeItem)
    expect(cb.cleared).toBe(1)
    expect(cb.entries).toEqual([])
  })
})

describe('restoreIfUnchanged()', () => {
  it('restores while the clipboard still holds what was put there', async () => {
    const cb = new FakeClipboard()
    cb.entries = [{ 'text/plain': 'before', 'text/html': '<b>before</b>' }]
    const snap = await snapshotClipboard(cb)
    await cb.writeText('dictated text')
    expect(await restoreIfUnchanged(cb, snap, 'dictated text', makeItem)).toBe(true)
    expect(cb.entries).toEqual([{ 'text/plain': 'before', 'text/html': '<b>before</b>' }])
  })

  it('does not overwrite something copied meanwhile', async () => {
    const cb = new FakeClipboard()
    cb.entries = [{ 'text/plain': 'before' }]
    const snap = await snapshotClipboard(cb)
    await cb.writeText('dictated text')
    await cb.writeText('copied by the user')
    expect(await restoreIfUnchanged(cb, snap, 'dictated text', makeItem)).toBe(false)
    expect(cb.writes).toBe(0)
    expect(await cb.readText()).toBe('copied by the user')
  })
})
