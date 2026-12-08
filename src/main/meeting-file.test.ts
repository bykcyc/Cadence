import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MEETING_SCHEMA_VERSION, type Meeting } from '@shared/types'

// The rename of each write can be made to fail with a Windows lock error (EPERM etc.) a few times.
// A read of meeting.json can be made to fail the same way (another program holds it).
const h = vi.hoisted(() => ({ renameErrors: [] as string[], renameCalls: 0, readErrors: [] as string[] }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...real,
    rename: async (from: string, to: string) => {
      h.renameCalls++
      const code = h.renameErrors.shift()
      if (code) throw Object.assign(new Error(`${code}: simulated`), { code })
      return real.rename(from, to)
    },
    readFile: (async (...args: Parameters<typeof real.readFile>) => {
      const code = h.readErrors.shift()
      if (code) throw Object.assign(new Error(`${code}: simulated`), { code })
      return real.readFile(...args)
    }) as typeof real.readFile
  }
})

import {
  MEETING_FILE,
  decodeJsonText,
  isPlainFileName,
  normalizeMeeting,
  parseMeetingJson,
  readMeetingFile,
  withFolderLock,
  writeMeetingFile
} from './meeting-file'

const root = mkdtempSync(join(tmpdir(), 'cadence-meeting-file-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

let n = 0
function newFolder(): string {
  const dir = join(root, `m${++n}`)
  mkdirSync(dir)
  return dir
}

const ID = '2026-12-08_10-00-00'
function defaults(): Meeting {
  return {
    schemaVersion: MEETING_SCHEMA_VERSION,
    id: ID,
    title: ID,
    createdAt: '2026-12-08T09:00:00.000Z',
    durationSec: 0,
    language: null,
    audio: { mic: null, system: null, mixed: null, format: 'flac', sampleRate: 48000 },
    artifacts: {
      transcript: { status: 'none', path: null },
      diarizedTranscript: { status: 'none', path: null },
      notes: { status: 'none', path: null }
    },
    speakers: { me: 'Me' },
    processed: false,
    processedAt: null,
    processedBy: null,
    tags: []
  }
}

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf])

beforeEach(() => {
  h.renameErrors = []
  h.renameCalls = 0
  h.readErrors = []
})

describe('decodeJsonText', () => {
  it('drops a UTF-8 byte order mark', () => {
    expect(decodeJsonText(Buffer.concat([UTF8_BOM, Buffer.from('{"a":1}')]))).toBe('{"a":1}')
  })

  it('reads UTF-16 with a byte order mark, both byte orders', () => {
    const le = Buffer.from('{"a":"ж"}', 'utf16le')
    expect(decodeJsonText(Buffer.concat([Buffer.from([0xff, 0xfe]), le]))).toBe('{"a":"ж"}')
    const be = Buffer.from(le).swap16()
    expect(decodeJsonText(Buffer.concat([Buffer.from([0xfe, 0xff]), be]))).toBe('{"a":"ж"}')
  })

  it('leaves plain UTF-8 as it is', () => {
    expect(decodeJsonText(Buffer.from('{"a":"ж"}'))).toBe('{"a":"ж"}')
  })
})

describe('parseMeetingJson', () => {
  it('parses a file with a byte order mark', () => {
    expect(parseMeetingJson(Buffer.concat([UTF8_BOM, Buffer.from('{"title":"x"}')]))).toEqual({ title: 'x' })
  })

  it('throws for what is not one JSON object', () => {
    for (const text of ['', '[]', '42', 'null', '{"title":', 'not json']) {
      expect(() => parseMeetingJson(Buffer.from(text)), text).toThrow()
    }
  })
})

describe('readMeetingFile', () => {
  it('reads a meeting.json', async () => {
    const dir = newFolder()
    writeFileSync(join(dir, MEETING_FILE), JSON.stringify({ title: 'x' }))
    expect(await readMeetingFile(dir)).toEqual({ kind: 'ok', data: { title: 'x' } })
  })

  it('tells a folder without meeting.json from a folder that is gone', async () => {
    expect(await readMeetingFile(newFolder())).toEqual({ kind: 'missing' })
    expect(await readMeetingFile(join(root, 'no-such-folder'))).toEqual({ kind: 'no-folder' })
    const file = join(newFolder(), 'a-file')
    writeFileSync(file, 'x')
    expect(await readMeetingFile(file)).toEqual({ kind: 'no-folder' })
  })

  it('does not call a meeting gone when the folder that holds it is not there (a drive not connected)', async () => {
    // Records folder deleted, the drive still there: the meeting is gone.
    expect(await readMeetingFile(join(root, 'no-records', '2026-12-08_10-00-00'))).toEqual({ kind: 'no-folder' })
    // A drive letter that is not there: it cannot be read now.
    const letter = 'QRSTUVWXYZ'.split('').find((l) => !existsSync(`${l}:/`))
    if (!letter) return
    const read = await readMeetingFile(`${letter}:/Records/2026-12-08_10-00-00`)
    expect(read).toMatchObject({ kind: 'unreadable', transient: true })
  })

  it('reports a broken file without quoting what is in it', async () => {
    const cases: [string, RegExp][] = [
      ['', /^not valid JSON \(it ends too early\)$/],
      ['{"title": "Synthetic title QX7', /^not valid JSON/],
      ['{"title": Synthetic title QX7}', /^not valid JSON/],
      ['["Synthetic title QX7"]', /^not a JSON object$/]
    ]
    for (const [text, expected] of cases) {
      const dir = newFolder()
      writeFileSync(join(dir, MEETING_FILE), text)
      const r = await readMeetingFile(dir)
      expect(r.kind, text).toBe('unreadable')
      if (r.kind !== 'unreadable') continue
      expect(r.error, text).toMatch(expected)
      expect(r.error, text).not.toContain('Synthetic')
      expect(r.transient, text).toBe(false)
    }
  })

  it('tells a file it cannot read right now (locked) from a damaged one', async () => {
    const dir = newFolder()
    writeFileSync(join(dir, MEETING_FILE), JSON.stringify({ title: 'x' }))
    h.readErrors = ['EBUSY', 'EBUSY', 'EBUSY']
    expect(await readMeetingFile(dir)).toEqual({ kind: 'unreadable', error: 'EBUSY', transient: true })
    h.readErrors = ['EBUSY']
    expect(await readMeetingFile(dir)).toEqual({ kind: 'ok', data: { title: 'x' } })
  })

  it('reads again a file that an external tool is still writing', async () => {
    const dir = newFolder()
    const file = join(dir, MEETING_FILE)
    writeFileSync(file, '{"title": "x", "pro')
    const read = readMeetingFile(dir)
    setTimeout(() => writeFileSync(file, '{"title": "x", "processed": true}'), 10)
    expect(await read).toEqual({ kind: 'ok', data: { title: 'x', processed: true } })
  })
})

describe('normalizeMeeting', () => {
  it('keeps the fields the app does not know, at every level', () => {
    const m = normalizeMeeting(
      {
        title: 'Plan',
        botState: { step: 3 },
        audio: { mic: 'mic.flac', format: 'flac', sampleRate: 48000, tracks: { mic: { ok: true } }, extra: 1 },
        artifacts: { transcript: { status: 'done', path: 'transcript.json', reviewer: 'bot' }, custom: { a: 1 } }
      },
      defaults()
    ) as unknown as Record<string, unknown>
    expect(m.botState).toEqual({ step: 3 })
    expect((m.audio as Record<string, unknown>).extra).toBe(1)
    expect((m.audio as Record<string, unknown>).tracks).toEqual({ mic: { ok: true } })
    const artifacts = m.artifacts as Record<string, Record<string, unknown>>
    expect(artifacts.custom).toEqual({ a: 1 })
    expect(artifacts.transcript.reviewer).toBe('bot')
  })

  it('gives each field of the wrong type its default, and the id is always the folder', () => {
    const m = normalizeMeeting(
      {
        id: '../elsewhere',
        title: 42,
        createdAt: 'yesterday',
        durationSec: -5,
        language: '',
        processed: 'yes',
        processedAt: 1,
        tags: ['a', 2, null, 'b'],
        speakers: { me: 'Me', S1: 7, S2: 'Speaker two' },
        artifacts: { transcript: { status: 'finished', path: 'transcript.json', error: { x: 1 } }, notes: 'done' },
        audio: 'mic.flac',
        schemaVersion: 'one'
      },
      defaults()
    )
    const d = defaults()
    expect(m.id).toBe(ID)
    expect(m.title).toBe(d.title)
    expect(m.createdAt).toBe(d.createdAt)
    expect(m.durationSec).toBe(0)
    expect(m.language).toBeNull()
    expect(m.processed).toBe(false)
    expect(m.processedAt).toBeNull()
    expect(m.tags).toEqual(['a', 'b'])
    expect(m.speakers).toEqual({ me: 'Me', S2: 'Speaker two' })
    expect(m.artifacts.transcript.status).toBe('none')
    expect(m.artifacts.transcript.error).toBeUndefined()
    expect(m.artifacts.notes).toEqual({ status: 'none', path: null })
    expect(m.audio).toEqual(d.audio)
    expect(m.schemaVersion).toBe(d.schemaVersion)
  })

  it('takes only plain file names in the folder as paths', () => {
    const m = normalizeMeeting(
      {
        audio: { mic: '../other/mic.flac', system: 'C:\\Windows\\system.flac', mixed: 'mixed.flac', format: 'wav' },
        artifacts: {
          transcript: { status: 'done', path: '..' },
          diarizedTranscript: { status: 'done', path: 'a/b.json' },
          notes: { status: 'done', path: 'notes.md' }
        }
      },
      defaults()
    )
    expect(m.audio.mic).toBeNull()
    expect(m.audio.system).toBeNull()
    expect(m.audio.mixed).toBe('mixed.flac')
    expect(m.audio.format).toBe('wav')
    expect(m.artifacts.transcript.path).toBeNull()
    expect(m.artifacts.diarizedTranscript.path).toBeNull()
    expect(m.artifacts.notes.path).toBe('notes.md')
  })

  it('never takes readError from a file, and only a known titleSource', () => {
    expect(normalizeMeeting({ readError: 'x' }, defaults()).readError).toBeUndefined()
    expect(normalizeMeeting({ readErrorKind: 'damaged' }, defaults()).readErrorKind).toBeUndefined()
    expect(normalizeMeeting({ titleSource: 'robot' }, defaults()).titleSource).toBeUndefined()
    expect(normalizeMeeting({ titleSource: 'auto' }, defaults()).titleSource).toBe('auto')
    expect(normalizeMeeting({ titleSource: 'user' }, defaults()).titleSource).toBe('user')
    expect(normalizeMeeting({ language: 'ru' }, defaults()).language).toBe('ru')
  })
})

describe('isPlainFileName', () => {
  it('accepts a file name and nothing that leads out of the folder', () => {
    expect(isPlainFileName('notes.md')).toBe(true)
    for (const v of ['', '.', '..', 'a/b', 'a\\b', 'a\0b', null, 5]) expect(isPlainFileName(v)).toBe(false)
  })
})

describe('writeMeetingFile', () => {
  it('writes the record as JSON, without readError, and leaves no temp file', async () => {
    const dir = newFolder()
    await writeMeetingFile(dir, { ...defaults(), title: 'Plan', readError: 'x', readErrorKind: 'damaged' })
    const text = readFileSync(join(dir, MEETING_FILE), 'utf8')
    expect(text.charCodeAt(0)).not.toBe(0xfeff)
    const data = JSON.parse(text)
    expect(data.title).toBe('Plan')
    expect('readError' in data).toBe(false)
    expect('readErrorKind' in data).toBe(false)
    expect(readdirSync(dir)).toEqual([MEETING_FILE])
  })

  it('tries the rename again while Windows keeps the file locked', async () => {
    const dir = newFolder()
    h.renameErrors = ['EPERM', 'EBUSY', 'EACCES']
    await writeMeetingFile(dir, { ...defaults(), title: 'After a lock' })
    expect(h.renameCalls).toBe(4)
    expect(JSON.parse(readFileSync(join(dir, MEETING_FILE), 'utf8')).title).toBe('After a lock')
    expect(readdirSync(dir)).toEqual([MEETING_FILE])
  })

  it('gives up on another error at once, and on a lock that stays, keeping the old file', async () => {
    const dir = newFolder()
    writeFileSync(join(dir, MEETING_FILE), JSON.stringify({ title: 'Old' }))

    h.renameErrors = ['ENOSPC']
    await expect(writeMeetingFile(dir, { ...defaults(), title: 'New' })).rejects.toMatchObject({ code: 'ENOSPC' })
    expect(h.renameCalls).toBe(1)

    h.renameCalls = 0
    h.renameErrors = Array(20).fill('EPERM')
    await expect(writeMeetingFile(dir, { ...defaults(), title: 'New' })).rejects.toMatchObject({ code: 'EPERM' })
    expect(h.renameCalls).toBe(8)

    expect(JSON.parse(readFileSync(join(dir, MEETING_FILE), 'utf8')).title).toBe('Old')
    expect(readdirSync(dir)).toEqual([MEETING_FILE])
  })

  it('does not make a folder that is gone', async () => {
    const dir = join(root, 'gone-folder')
    await expect(writeMeetingFile(dir, defaults())).rejects.toThrow()
    expect(existsSync(dir)).toBe(false)
  })
})

describe('withFolderLock', () => {
  it('runs the changes of one folder one after another', async () => {
    const dir = newFolder()
    const events: string[] = []
    let release!: () => void
    const first = withFolderLock(dir, async () => {
      events.push('first start')
      await new Promise<void>((r) => (release = r))
      events.push('first end')
    })
    const second = withFolderLock(dir, async () => {
      events.push('second')
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(events).toEqual(['first start'])
    release()
    await Promise.all([first, second])
    expect(events).toEqual(['first start', 'first end', 'second'])
  })

  it('goes on after a change that failed', async () => {
    const dir = newFolder()
    const failed = withFolderLock(dir, async () => {
      throw new Error('boom')
    })
    await expect(failed).rejects.toThrow('boom')
    expect(await withFolderLock(dir, async () => 'next')).toBe('next')
  })

  it('does not hold up another folder', async () => {
    let release!: () => void
    const slow = withFolderLock(newFolder(), () => new Promise<void>((r) => (release = r)))
    expect(await withFolderLock(newFolder(), async () => 'other')).toBe('other')
    release()
    await slow
  })

  it.runIf(process.platform === 'win32')('treats two spellings of one Windows path as one folder', async () => {
    const dir = newFolder()
    const events: string[] = []
    let release!: () => void
    const first = withFolderLock(dir.toLowerCase(), async () => {
      await new Promise<void>((r) => (release = r))
      events.push('first')
    })
    const second = withFolderLock(dir.toUpperCase(), async () => {
      events.push('second')
    })
    await new Promise((r) => setTimeout(r, 20))
    release()
    await Promise.all([first, second])
    expect(events).toEqual(['first', 'second'])
  })
})
