import { describe, it, expect, afterAll } from 'vitest'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileRangeStream, fileResponse, mediaType, parseRange } from './media-range'

const root = mkdtempSync(join(tmpdir(), 'cadence-media-range-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

/** A synthetic "audio" file: byte i is i % 251, so any slice can be checked. */
function makeFile(name: string, size: number): string {
  const buf = Buffer.alloc(size)
  for (let i = 0; i < size; i++) buf[i] = i % 251
  const path = join(root, name)
  writeFileSync(path, buf)
  return path
}
const expectedSlice = (start: number, end: number): Buffer => {
  const b = Buffer.alloc(end - start + 1)
  for (let i = start; i <= end; i++) b[i - start] = i % 251
  return b
}

describe('parseRange', () => {
  it('reads the three forms a player sends', () => {
    expect(parseRange('bytes=0-', 100)).toEqual({ start: 0, end: 99 })
    expect(parseRange('bytes=10-19', 100)).toEqual({ start: 10, end: 19 })
    expect(parseRange('bytes=90-500', 100)).toEqual({ start: 90, end: 99 })
    expect(parseRange('bytes=-30', 100)).toEqual({ start: 70, end: 99 })
    expect(parseRange('bytes=-500', 100)).toEqual({ start: 0, end: 99 })
  })

  it('ignores what it cannot read, and refuses a range past the end', () => {
    for (const h of [null, '', 'bytes=', 'bytes=-', 'items=0-1', 'bytes=0-1,5-6', 'bytes=20-10', 'bytes=a-b']) {
      expect(parseRange(h, 100), String(h)).toBeNull()
    }
    expect(parseRange('bytes=100-', 100)).toBe('unsatisfiable')
    expect(parseRange('bytes=0-', 0)).toBe('unsatisfiable')
    expect(parseRange('bytes=-0', 100)).toBe('unsatisfiable')
  })
})

describe('mediaType', () => {
  it('names audio and text types by extension', () => {
    expect(mediaType('mic.flac')).toBe('audio/flac')
    expect(mediaType('MIXED.WAV')).toBe('audio/wav')
    expect(mediaType('notes.md')).toMatch(/^text\/markdown/)
    expect(mediaType('x.bin')).toBe('application/octet-stream')
  })
})

describe('fileResponse', () => {
  it('answers a Range request with 206 and the asked bytes, so the player can seek', async () => {
    makeFile('mic.flac', 3_000_000)
    const r = await fileResponse(join(root, 'mic.flac'), 'mic.flac', 'bytes=2000000-2000999')
    expect(r.status).toBe(206)
    expect(r.headers.get('content-range')).toBe('bytes 2000000-2000999/3000000')
    expect(r.headers.get('content-length')).toBe('1000')
    expect(r.headers.get('accept-ranges')).toBe('bytes')
    expect(r.headers.get('content-type')).toBe('audio/flac')
    expect(Buffer.from(await r.arrayBuffer()).equals(expectedSlice(2_000_000, 2_000_999))).toBe(true)

    const open = await fileResponse(join(root, 'mic.flac'), 'mic.flac', 'bytes=1500000-')
    expect(open.status).toBe(206)
    expect(Buffer.from(await open.arrayBuffer()).equals(expectedSlice(1_500_000, 2_999_999))).toBe(true)
  })

  it('sends the whole file without a Range header, and 416 past the end', async () => {
    makeFile('notes.md', 1234)
    const r = await fileResponse(join(root, 'notes.md'), 'notes.md', null)
    expect(r.status).toBe(200)
    expect(r.headers.get('content-length')).toBe('1234')
    expect(Buffer.from(await r.arrayBuffer()).equals(expectedSlice(0, 1233))).toBe(true)
    const past = await fileResponse(join(root, 'notes.md'), 'notes.md', 'bytes=5000-')
    expect(past.status).toBe(416)
    expect(past.headers.get('content-range')).toBe('bytes */1234')
  })

  it('answers 404 for a missing file or a folder', async () => {
    expect((await fileResponse(join(root, 'nothing.flac'), 'nothing.flac', null)).status).toBe(404)
    mkdirSync(join(root, 'dir.flac'))
    expect((await fileResponse(join(root, 'dir.flac'), 'dir.flac', null)).status).toBe(404)
  })

  it('keeps no file open between reads: a request dropped halfway does not block deleting the meeting', async () => {
    // Windows refuses to move a folder (to the Recycle Bin) while a file in it is open.
    const folder = join(root, 'meeting')
    mkdirSync(folder)
    const path = join(folder, 'system.flac')
    writeFileSync(path, Buffer.alloc(2_000_000, 7))
    const reader = fileRangeStream(path, 0, 1_999_999).getReader()
    expect((await reader.read()).done).toBe(false)
    await new Promise((r) => setTimeout(r, 50)) // a read-ahead, if any, is over
    // The player went elsewhere: the stream is left as it is, neither read to the end nor cancelled.
    renameSync(folder, join(root, 'meeting-moved'))
    // At most the one chunk read ahead is still served; the next read finds the file gone.
    const next = async (): Promise<unknown> => {
      await reader.read()
      return reader.read()
    }
    await expect(next()).rejects.toThrow()
  })
})
