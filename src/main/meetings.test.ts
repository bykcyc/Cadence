import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// meetings.ts on a temp records folder. Electron, the settings and the log are replaced; the rename
// of a meeting.json write can be made to fail with a Windows lock error.
const h = vi.hoisted(() => ({
  records: '',
  logged: [] as string[],
  renameErrors: [] as string[],
  trashErrors: 0,
  trashed: [] as string[],
  statErrors: [] as string[]
}))
vi.mock('electron', () => ({
  app: { getLocale: () => 'en', isPackaged: false },
  shell: {
    openPath: async () => '',
    trashItem: async (path: string) => {
      if (h.trashErrors > 0) {
        h.trashErrors--
        throw new Error('The process cannot access the file')
      }
      h.trashed.push(path)
    }
  }
}))
vi.mock('./settings', () => ({
  getRecordsDir: () => h.records,
  getSettings: () => ({ language: 'en' })
}))
vi.mock('./logger', () => ({
  log: (...args: unknown[]) => h.logged.push(args.map(String).join(' '))
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...real,
    rename: async (from: string, to: string) => {
      const code = h.renameErrors.shift()
      if (code) throw Object.assign(new Error(`${code}: simulated`), { code })
      return real.rename(from, to)
    },
    stat: (async (...args: Parameters<typeof real.stat>) => {
      const code = h.statErrors.shift()
      if (code) throw Object.assign(new Error(`${code}: simulated`), { code })
      return real.stat(...args)
    }) as typeof real.stat
  }
})

import {
  MeetingUnreadableError,
  createMeeting,
  defaultMeeting,
  deleteMeeting,
  deleteMeetingPermanently,
  getMeeting,
  listMeetings,
  meetingErrorText,
  meetingFolder,
  unreadableError,
  readArtifact,
  readTextArtifact,
  renameMeeting,
  setProcessed,
  setSpeakerLabels,
  updateMeeting
} from './meetings'

const root = mkdtempSync(join(tmpdir(), 'cadence-meetings-'))
h.records = join(root, 'Records')
mkdirSync(h.records)
afterAll(() => rmSync(root, { recursive: true, force: true }))

let seq = 0
/** A fresh meeting id (and its folder, unless `make` is false). */
function newId(make = true): string {
  seq++
  const id = `2026-12-${String(1 + Math.floor(seq / 60)).padStart(2, '0')}_10-00-${String(seq % 60).padStart(2, '0')}`
  if (make) mkdirSync(join(h.records, id))
  return id
}

async function newMeeting(): Promise<string> {
  const id = newId()
  await createMeeting(defaultMeeting(id, '2026-12-08T09:00:00.000Z'))
  return id
}

function fileOf(id: string): string {
  return join(h.records, id, 'meeting.json')
}

function readJson(id: string): Record<string, unknown> {
  return JSON.parse(readFileSync(fileOf(id), 'utf8'))
}

beforeEach(() => {
  h.logged = []
  h.renameErrors = []
  h.trashErrors = 0
  h.trashed = []
  h.statErrors = []
})

describe('updateMeeting', () => {
  it('keeps every change when many run at once', async () => {
    const id = await newMeeting()
    await Promise.all([
      ...Array.from({ length: 25 }, (_, i) =>
        updateMeeting(id, (m) => {
          m.tags = [...m.tags, `t${i}`]
        })
      ),
      renameMeeting(id, 'Synthetic title'),
      setProcessed(id, true, 'bot'),
      setSpeakerLabels(id, { S1: 'Speaker one' })
    ])
    const data = readJson(id)
    expect((data.tags as string[]).sort()).toEqual(Array.from({ length: 25 }, (_, i) => `t${i}`).sort())
    expect(data.title).toBe('Synthetic title')
    expect(data.processed).toBe(true)
    expect(data.processedBy).toBe('bot')
    expect((data.speakers as Record<string, string>).S1).toBe('Speaker one')
  })

  it('reads the file again, so a field an external tool wrote meanwhile stays', async () => {
    const id = await newMeeting()
    writeFileSync(fileOf(id), JSON.stringify({ ...readJson(id), botState: { step: 2 } }))
    await renameMeeting(id, 'Synthetic title')
    const data = readJson(id)
    expect(data.botState).toEqual({ step: 2 })
    expect(data.title).toBe('Synthetic title')
  })

  it('never writes over a meeting.json it cannot read', async () => {
    const id = newId()
    const broken = '{"title": "Synthetic title", "processed": tru'
    writeFileSync(fileOf(id), broken)
    const err = await updateMeeting(id, (m) => {
      m.processed = true
    }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(MeetingUnreadableError)
    expect(readFileSync(fileOf(id), 'utf8')).toBe(broken)
    await expect(setProcessed(id, true)).rejects.toBeInstanceOf(MeetingUnreadableError)
    await expect(renameMeeting(id, 'x')).rejects.toBeInstanceOf(MeetingUnreadableError)
    expect(readFileSync(fileOf(id), 'utf8')).toBe(broken)

    // The list still shows it, with the reason and without its content.
    const m = await getMeeting(id)
    expect(m?.readError).toMatch(/^not valid JSON/)
    expect(m?.readError).not.toContain('Synthetic')
    expect(m?.readErrorKind).toBe('damaged')
    expect(m?.title).toBe(id)
    expect(meetingErrorText(err)).toContain(m?.readError ?? '?')
    expect(unreadableError(m!).transient).toBe(false)
  })

  it('tells a file that cannot be read right now from a damaged one', () => {
    const busy = unreadableError({ readError: 'EBUSY', readErrorKind: 'unavailable' })
    expect(busy.transient).toBe(true)
    expect(busy.message).toContain('right now')
    const busyText = meetingErrorText(busy)
    const damagedText = meetingErrorText(new MeetingUnreadableError('EBUSY'))
    expect(busyText).toContain('EBUSY')
    expect(damagedText).toContain('EBUSY')
    expect(busyText).not.toBe(damagedText)
  })

  it('reads a file with a byte order mark and writes it back without one', async () => {
    const id = newId()
    const data = { ...defaultMeeting(id, '2026-12-08T09:00:00.000Z'), botState: 'kept' }
    writeFileSync(fileOf(id), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(data))]))
    await setProcessed(id, true)
    const text = readFileSync(fileOf(id), 'utf8')
    expect(text.charCodeAt(0)).not.toBe(0xfeff)
    expect(JSON.parse(text)).toMatchObject({ processed: true, botState: 'kept' })
  })

  it('reads a UTF-16 file (Windows PowerShell 5.1 writes those)', async () => {
    const id = newId()
    const json = JSON.stringify({ ...defaultMeeting(id, '2026-12-08T09:00:00.000Z'), title: 'Заголовок' })
    writeFileSync(fileOf(id), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(json, 'utf16le')]))
    expect((await getMeeting(id))?.title).toBe('Заголовок')
    await setProcessed(id, true)
    expect(readJson(id)).toMatchObject({ title: 'Заголовок', processed: true })
  })

  it('tries the write again while Windows keeps meeting.json locked', async () => {
    const id = await newMeeting()
    h.renameErrors = ['EPERM', 'EBUSY']
    await setProcessed(id, true)
    expect(readJson(id).processed).toBe(true)
  })

  it('returns null, and makes no folder, when the meeting folder is gone', async () => {
    const id = newId(false)
    expect(
      await updateMeeting(id, (m) => {
        m.processed = true
      })
    ).toBeNull()
    expect(existsSync(join(h.records, id))).toBe(false)
  })

  it('gives a folder without meeting.json one, from the files in it', async () => {
    const id = newId()
    writeFileSync(join(h.records, id, 'mic.flac'), '')
    await setProcessed(id, true)
    const data = readJson(id)
    expect(data.processed).toBe(true)
    expect((data.audio as Record<string, unknown>).mic).toBe('mic.flac')
    expect(data.title).toBe(id)
  })

  it('writes nothing when the change says so', async () => {
    const id = await newMeeting()
    const before = readFileSync(fileOf(id), 'utf8')
    const mtime = statSync(fileOf(id)).mtimeMs
    const m = await updateMeeting(id, () => false)
    expect(m?.id).toBe(id)
    expect(readFileSync(fileOf(id), 'utf8')).toBe(before)
    expect(statSync(fileOf(id)).mtimeMs).toBe(mtime)
  })

  it('keeps the id of the folder whatever the change returns', async () => {
    const id = await newMeeting()
    await updateMeeting(id, (m) => ({ ...m, id: '../elsewhere' }))
    expect(readJson(id).id).toBe(id)
  })
})

describe('meeting ids from outside', () => {
  it('refuses anything but a meeting id before it reaches the disk', async () => {
    await expect(updateMeeting('..', () => {})).rejects.toThrow('invalid meeting id')
    await expect(updateMeeting('../x', () => {})).rejects.toThrow('invalid meeting id')
    expect(() => meetingFolder('2026-12-08_10-00-00/..')).toThrow('invalid meeting id')
    expect(await getMeeting('..')).toBeNull()
    expect(await readArtifact('..', 'meeting.json')).toBeNull()
    const id = await newMeeting()
    expect(await readArtifact(id, '../../secret.json')).toBeNull()
    expect(await readArtifact(id, 'meeting.json')).toMatchObject({ id })
    expect(await deleteMeeting('../x')).toBe('invalid meeting id')
    expect(h.trashed).toEqual([])
  })

  it('reads a text file of a meeting (notes.md) only inside its folder', async () => {
    const id = await newMeeting()
    writeFileSync(join(h.records, id, 'notes.md'), '# Notes' + String.fromCharCode(10) + '- one', 'utf8')
    expect(await readTextArtifact(id, 'notes.md')).toBe('# Notes' + String.fromCharCode(10) + '- one')
    expect(await readTextArtifact(id, 'missing.md')).toBeNull()
    expect(await readTextArtifact(id, '../notes.md')).toBeNull()
    expect(await readTextArtifact('..', 'notes.md')).toBeNull()
  })
})

describe('renameMeeting', () => {
  it('marks a typed title as the user’s, so an automatic one never replaces it', async () => {
    const id = await newMeeting()
    await renameMeeting(id, '  Synthetic\n title  ')
    expect(readJson(id)).toMatchObject({ title: 'Synthetic title', titleSource: 'user' })
  })

  it('puts the date back for an empty title, still as the user’s choice', async () => {
    const id = await newMeeting()
    await renameMeeting(id, 'Synthetic title')
    await renameMeeting(id, '   ')
    expect(readJson(id)).toMatchObject({ title: id, titleSource: 'user' })
  })

  it('keeps at most 200 characters, and writes nothing for an unchanged title', async () => {
    const id = await newMeeting()
    await renameMeeting(id, 'x'.repeat(500))
    expect((readJson(id).title as string).length).toBe(200)
    await updateMeeting(id, (m) => {
      m.title = 'Synthetic title'
      m.titleSource = 'auto'
    })
    await renameMeeting(id, 'Synthetic title')
    expect(readJson(id).titleSource).toBe('auto')
  })
})

describe('listMeetings', () => {
  it('lists only folders named as a meeting id', async () => {
    const id = await newMeeting()
    mkdirSync(join(h.records, 'not-a-meeting'))
    writeFileSync(join(h.records, 'not-a-meeting', 'meeting.json'), JSON.stringify({ title: 'x' }))
    const ids = (await listMeetings()).map((m) => m.id)
    expect(ids).toContain(id)
    expect(ids).not.toContain('not-a-meeting')
  })
})

describe('deleteMeeting', () => {
  it('moves the folder to the Recycle Bin, trying again while a file is held open', async () => {
    const id = await newMeeting()
    h.trashErrors = 2
    expect(await deleteMeeting(id)).toBeNull()
    expect(h.trashed).toEqual([join(h.records, id)])
  })

  it('does nothing for a folder that is already gone', async () => {
    expect(await deleteMeeting(newId(false))).toBeNull()
    expect(h.trashed).toEqual([])
  })

  it('does not report a folder it cannot reach as deleted', async () => {
    const id = await newMeeting()
    h.statErrors = ['ETIMEDOUT']
    expect(await deleteMeeting(id)).toContain('ETIMEDOUT')
    expect(h.trashed).toEqual([])
    expect(existsSync(join(h.records, id))).toBe(true)
  })

  it('does not report a meeting as deleted when the records folder cannot be reached', async () => {
    const id = await newMeeting()
    const records = h.records
    h.records = join(records, 'drive-not-connected')
    try {
      expect(await deleteMeeting(id)).toContain('ENOENT')
      expect(await deleteMeetingPermanently(id)).toContain('ENOENT')
      expect(h.trashed).toEqual([])
    } finally {
      h.records = records
    }
    expect(existsSync(join(h.records, id))).toBe(true)
  })

  it('says why when the move keeps failing', async () => {
    const id = await newMeeting()
    h.trashErrors = 100
    expect(await deleteMeeting(id)).toContain('cannot access')
    expect(existsSync(join(h.records, id))).toBe(true)
  })

  it('deletes for good only when asked to, and only a meeting folder', async () => {
    const id = await newMeeting()
    writeFileSync(join(h.records, id, 'mic.flac'), 'synthetic')
    expect(await deleteMeetingPermanently(id)).toBeNull()
    expect(existsSync(join(h.records, id))).toBe(false)
    expect(h.trashed).toEqual([])
    expect(await deleteMeetingPermanently(id)).toBeNull() // already gone
    expect(await deleteMeetingPermanently('..')).toBe('invalid meeting id')
    expect(existsSync(h.records)).toBe(true)
  })
})

describe('listMeetings', () => {
  it('gives an empty list for a records folder it cannot read, or an error when strict', async () => {
    const file = join(h.records, 'not-a-folder')
    writeFileSync(file, 'synthetic')
    const keep = h.records
    h.records = file
    try {
      expect(await listMeetings()).toEqual([])
      await expect(listMeetings({ strict: true })).rejects.toThrow('records folder cannot be read')
    } finally {
      h.records = keep
    }
  })
})
