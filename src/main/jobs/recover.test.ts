import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

// The repair runs for real on temp folders, with the ffmpeg binary from ffmpeg-static. Only
// Electron, the settings store and the log are replaced, and every meeting.json write of the repair
// can be followed (afterWrite) to look at the disk at that moment.
const h = vi.hoisted(() => ({
  root: '',
  settings: { audioFormat: 'flac', captureSampleRate: 48_000, keepMixed: true, language: 'en' } as Record<
    string,
    unknown
  >,
  logged: [] as string[],
  afterWrite: null as null | ((folder: string) => void)
}))
vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => process.cwd(),
    getPath: () => join(h.root, 'userData'),
    getLocale: () => 'en'
  },
  shell: { openPath: async () => '' }
}))
vi.mock('../settings', () => ({
  getSettings: () => h.settings,
  getRecordsDir: () => join(h.root, 'Records')
}))
vi.mock('../logger', () => ({
  log: (...args: unknown[]) => h.logged.push(args.map(String).join(' '))
}))
vi.mock('../meeting-file', async (importOriginal) => {
  const real = await importOriginal<typeof import('../meeting-file')>()
  return {
    ...real,
    writeMeetingFile: async (...args: Parameters<typeof real.writeMeetingFile>) => {
      const out = await real.writeMeetingFile(...args)
      h.afterWrite?.(args[0])
      return out
    }
  }
})

import {
  decideRepair,
  markUnfinished,
  repairFolder,
  repairUnfinishedRecordings,
  repairedDurationSec,
  type FolderFacts
} from './recover'
import { mixTracks, transcodeToFlac } from '../audio/ffmpeg'
import { buildWavHeader, parseWavHeader, readFlacInfo } from '../audio/audio-files'

const base: FolderFacts = {
  hasWav: true,
  durationSec: 0,
  meetingUnreadable: false,
  listed: false,
  live: false,
  wavUnsupported: false
}

describe('decideRepair', () => {
  it('repairs a folder with WAV audio and no duration', () => {
    expect(decideRepair(base)).toBe('repair')
    expect(decideRepair({ ...base, durationSec: null })).toBe('repair')
    expect(decideRepair({ ...base, durationSec: Number.NaN })).toBe('repair')
  })

  it('repairs a listed folder even with a duration (quit or crash while saving)', () => {
    expect(decideRepair({ ...base, durationSec: 3725, listed: true })).toBe('repair')
  })

  it('leaves finished WAV meetings and folders without WAV alone', () => {
    expect(decideRepair({ ...base, durationSec: 3725 })).toBe('nothing-to-do')
    expect(decideRepair({ ...base, hasWav: false })).toBe('nothing-to-do')
    expect(decideRepair({ ...base, hasWav: false, listed: true })).toBe('nothing-to-do')
  })

  it('never touches a live recording, nor a meeting.json it cannot read', () => {
    expect(decideRepair({ ...base, live: true })).toBe('skip-live')
    expect(decideRepair({ ...base, live: true, listed: true })).toBe('skip-live')
    expect(decideRepair({ ...base, meetingUnreadable: true })).toBe('skip-unreadable')
  })

  it('never rewrites a WAV the recorder did not write', () => {
    expect(decideRepair({ ...base, wavUnsupported: true })).toBe('skip-unsupported')
    expect(decideRepair({ ...base, wavUnsupported: true, listed: true, durationSec: 60 })).toBe('skip-unsupported')
    // A finished meeting with such a file is simply nothing to do.
    expect(decideRepair({ ...base, wavUnsupported: true, durationSec: 60 })).toBe('nothing-to-do')
  })
})

describe('repairedDurationSec', () => {
  it('takes the longer track, rounded', () => {
    expect(repairedDurationSec([3.4, 7.6], null)).toBe(8)
    expect(repairedDurationSec([], null)).toBe(0)
  })

  it('never shrinks a duration already saved', () => {
    expect(repairedDurationSec([3], 7)).toBe(7)
    expect(repairedDurationSec([9], 7)).toBe(9)
    expect(repairedDurationSec([3], 0)).toBe(3)
    expect(repairedDurationSec([3], Number.NaN)).toBe(3)
  })
})

// ---- integration ----

const HOUR_AGO = Date.now() / 1000 - 3600

function records(): string {
  return join(h.root, 'Records')
}

/** A mono 16-bit WAV with a tone. sizes: 'ok' (finalized), 'zero' (cut off while recording),
 *  'broken' (header zeroed). Dated an hour back, as a recording from an earlier run. */
function writeWav(file: string, seconds: number, sizes: 'ok' | 'zero' | 'broken', rate = 48_000): void {
  const n = Math.round(seconds * rate)
  const pcm = Buffer.alloc(n * 2)
  for (let i = 0; i < n; i++) pcm.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 330 * i) / rate) * 6000), i * 2)
  let header = buildWavHeader({ sampleRate: rate, channels: 1, bitsPerSample: 16 }, pcm.length)
  if (sizes === 'zero') {
    header.writeUInt32LE(0, 4)
    header.writeUInt32LE(0, 40)
  }
  if (sizes === 'broken') header = Buffer.alloc(44)
  writeFileSync(file, Buffer.concat([header, pcm]))
  utimesSync(file, HOUR_AGO, HOUR_AGO)
}

function makeFolder(id: string, meeting: Record<string, unknown> | null, parent = records()): string {
  const folder = join(parent, id)
  mkdirSync(folder, { recursive: true })
  if (meeting) {
    writeFileSync(
      join(folder, 'meeting.json'),
      JSON.stringify({
        schemaVersion: 1,
        id,
        title: id,
        createdAt: '2026-12-01T10:00:00.000Z',
        durationSec: 0,
        audio: { mic: 'mic.wav', system: 'system.wav', mixed: null, format: 'wav', sampleRate: 48_000 },
        ...meeting
      })
    )
  }
  return folder
}

function readMeeting(folder: string): Record<string, any> {
  return JSON.parse(readFileSync(join(folder, 'meeting.json'), 'utf8'))
}

function journal(): string[] {
  const file = join(h.root, 'userData', 'unfinished-recordings.json')
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).folders : []
}

const notLive = (): boolean => false

describe('startup repair (integration, real ffmpeg)', () => {
  const roots: string[] = []
  beforeEach(() => {
    h.root = mkdtempSync(join(tmpdir(), 'cadence-repair-'))
    roots.push(h.root)
    mkdirSync(join(h.root, 'userData'), { recursive: true })
    mkdirSync(records(), { recursive: true })
    h.settings.audioFormat = 'flac'
    h.logged.length = 0
    h.afterWrite = null
  })
  afterAll(() => {
    for (const r of roots) rmSync(r, { recursive: true, force: true })
  })

  it('finishes a recording cut off mid-way: duration, FLAC, WAVs deleted, other fields kept', async () => {
    const folder = makeFolder('2026-12-01_10-00-00', { title: 'Weekly', processed: true, tags: ['x'] })
    writeWav(join(folder, 'mic.wav'), 3, 'zero')
    writeWav(join(folder, 'system.wav'), 2, 'zero')

    await repairUnfinishedRecordings(notLive)

    expect(readdirSync(folder).sort()).toEqual(['meeting.json', 'mic.flac', 'system.flac'])
    expect((await readFlacInfo(join(folder, 'mic.flac')))?.durationSec).toBe(3)
    expect((await readFlacInfo(join(folder, 'system.flac')))?.durationSec).toBe(2)
    const m = readMeeting(folder)
    expect(m.durationSec).toBe(3)
    expect(m.audio).toEqual({ mic: 'mic.flac', system: 'system.flac', mixed: null, format: 'flac', sampleRate: 48_000 })
    expect(m).toMatchObject({ title: 'Weekly', processed: true, tags: ['x'] })
    expect(journal()).toEqual([])
    expect(h.logged.some((l) => l.includes('recording repair: 1 repaired, 0 failed, 0 skipped'))).toBe(true)
  }, 60_000)

  it('is idempotent: a second run changes nothing', async () => {
    const folder = makeFolder('2026-12-01_11-00-00', {})
    writeWav(join(folder, 'mic.wav'), 1, 'zero')
    writeWav(join(folder, 'system.wav'), 1, 'zero')
    await repairUnfinishedRecordings(notLive)
    const first = statSync(join(folder, 'meeting.json')).mtimeMs
    const raw = readFileSync(join(folder, 'meeting.json'), 'utf8')

    await repairUnfinishedRecordings(notLive)
    expect(statSync(join(folder, 'meeting.json')).mtimeMs).toBe(first)
    expect(readFileSync(join(folder, 'meeting.json'), 'utf8')).toBe(raw)
    expect(h.logged.filter((l) => l.includes('repairing')).length).toBe(1)
  }, 60_000)

  it('never touches the folder of a live recording', async () => {
    const folder = makeFolder('2026-12-01_12-00-00', {})
    writeWav(join(folder, 'mic.wav'), 1, 'zero')
    const before = readFileSync(join(folder, 'mic.wav'))

    await repairUnfinishedRecordings((f) => f === folder)

    expect(readdirSync(folder).sort()).toEqual(['meeting.json', 'mic.wav'])
    expect(readFileSync(join(folder, 'mic.wav')).equals(before)).toBe(true)
    expect(readMeeting(folder).durationSec).toBe(0)
  }, 60_000)

  it('leaves a WAV alone that is still growing (recorded by another instance)', async () => {
    const folder = makeFolder('2026-12-01_12-30-00', {})
    writeWav(join(folder, 'mic.wav'), 1, 'zero')
    const now = Date.now() / 1000
    utimesSync(join(folder, 'mic.wav'), now, now)
    const grow = setInterval(() => appendFileSync(join(folder, 'mic.wav'), Buffer.alloc(9600)), 100)
    try {
      await repairUnfinishedRecordings(notLive)
    } finally {
      clearInterval(grow)
    }
    expect(readdirSync(folder).sort()).toEqual(['meeting.json', 'mic.wav'])
    expect(readMeeting(folder).durationSec).toBe(0)
    expect(h.logged.some((l) => l.includes('still being recorded'))).toBe(true)
  }, 60_000)

  it('leaves meetings without WAV files and finished WAV meetings alone', async () => {
    const noAudio = makeFolder('2026-10-07_09-00-00', { audio: { mic: null, system: null, mixed: null, format: 'flac', sampleRate: 48_000 } })
    const finishedWav = makeFolder('2026-12-01_13-00-00', { durationSec: 2 })
    writeWav(join(finishedWav, 'mic.wav'), 2, 'ok')
    const notAMeeting = join(records(), 'my notes')
    mkdirSync(notAMeeting)
    writeWav(join(notAMeeting, 'mic.wav'), 1, 'zero')

    await repairUnfinishedRecordings(notLive)

    expect(readdirSync(noAudio)).toEqual(['meeting.json'])
    expect(readMeeting(noAudio).durationSec).toBe(0)
    expect(readdirSync(finishedWav).sort()).toEqual(['meeting.json', 'mic.wav'])
    expect(readdirSync(notAMeeting)).toEqual(['mic.wav'])
  }, 60_000)

  it('rebuilds a broken header from the sample rate in meeting.json', async () => {
    const folder = makeFolder('2026-12-01_14-00-00', {
      audio: { mic: 'mic.wav', system: 'system.wav', mixed: null, format: 'wav', sampleRate: 16_000 }
    })
    writeWav(join(folder, 'mic.wav'), 2, 'broken', 16_000)

    await repairUnfinishedRecordings(notLive)

    const info = await readFlacInfo(join(folder, 'mic.flac'))
    expect(info).toMatchObject({ sampleRate: 16_000, durationSec: 2 })
    const m = readMeeting(folder)
    expect(m.durationSec).toBe(2)
    // No system track on disk: the meeting does not name one.
    expect(m.audio).toMatchObject({ mic: 'mic.flac', system: null, format: 'flac', sampleRate: 16_000 })
    expect(existsSync(join(folder, 'mic.wav'))).toBe(false)
  }, 60_000)

  it('finishes a listed folder whose duration was written at quit, keeping that duration', async () => {
    const folder = makeFolder('2026-12-01_15-00-00', { durationSec: 5 })
    writeWav(join(folder, 'mic.wav'), 3, 'ok')
    writeWav(join(folder, 'system.wav'), 4, 'ok')
    await markUnfinished(folder)
    expect(journal()).toHaveLength(1)

    await repairUnfinishedRecordings(notLive)

    expect(readdirSync(folder).sort()).toEqual(['meeting.json', 'mic.flac', 'system.flac'])
    expect(readMeeting(folder)).toMatchObject({ durationSec: 5, audio: { format: 'flac' } })
    expect(journal()).toEqual([])
  }, 60_000)

  it('keeps the track health that a quit or the end of the Windows session wrote', async () => {
    // Only the running app knew it: the repair cannot work it out from the files.
    const tracks = {
      mic: { status: 'ok', device: 'Headset', endedAtSec: 2, writeError: 'ENOSPC: no space left on device, write' },
      system: { status: 'ok', gaps: [[1, 2]] }
    }
    const folder = makeFolder('2026-12-01_15-30-00', {
      durationSec: 4,
      audio: { mic: 'mic.wav', system: 'system.wav', mixed: null, format: 'wav', sampleRate: 48_000, tracks }
    })
    writeWav(join(folder, 'mic.wav'), 2, 'zero')
    writeWav(join(folder, 'system.wav'), 4, 'zero')
    await markUnfinished(folder)

    await repairUnfinishedRecordings(notLive)

    expect(readMeeting(folder)).toMatchObject({
      durationSec: 4,
      audio: { mic: 'mic.flac', system: 'system.flac', mixed: null, format: 'flac', sampleRate: 48_000, tracks }
    })
    expect(journal()).toEqual([])
  }, 60_000)

  it('resumes after a crash: drops a half-written temp, reuses a complete FLAC, keeps the mix', async () => {
    const folder = makeFolder('2026-12-01_16-00-00', {})
    writeWav(join(folder, 'mic.wav'), 2, 'ok')
    writeWav(join(folder, 'system.wav'), 2, 'zero')
    writeWav(join(folder, 'mixed.wav'), 2, 'ok')
    await transcodeToFlac(join(folder, 'mic.wav'), join(folder, 'mic.flac'))
    writeFileSync(join(folder, 'system.flac.tmp'), 'half an encode')
    const micFlacTime = statSync(join(folder, 'mic.flac')).mtimeMs
    // meeting.json as finalize would have left it had it got as far as the mix
    const m0 = readMeeting(folder)
    writeFileSync(join(folder, 'meeting.json'), JSON.stringify({ ...m0, audio: { ...m0.audio, mixed: 'mixed.wav' } }))

    await repairUnfinishedRecordings(notLive)

    expect(readdirSync(folder).sort()).toEqual(['meeting.json', 'mic.flac', 'mixed.wav', 'system.flac'])
    expect(statSync(join(folder, 'mic.flac')).mtimeMs).toBe(micFlacTime)
    expect(readMeeting(folder).audio).toEqual({
      mic: 'mic.flac',
      system: 'system.flac',
      mixed: 'mixed.wav',
      format: 'flac',
      sampleRate: 48_000
    })
  }, 60_000)

  it('with the WAV format setting it only fixes the headers and meeting.json', async () => {
    h.settings.audioFormat = 'wav'
    const folder = makeFolder('2026-12-01_17-00-00', {})
    writeWav(join(folder, 'mic.wav'), 1, 'zero')
    writeWav(join(folder, 'system.wav'), 2, 'zero')

    await repairUnfinishedRecordings(notLive)

    expect(readdirSync(folder).sort()).toEqual(['meeting.json', 'mic.wav', 'system.wav'])
    expect(parseWavHeader(readFileSync(join(folder, 'system.wav')))?.declaredDataBytes).toBe(2 * 96_000)
    expect(readMeeting(folder)).toMatchObject({
      durationSec: 2,
      audio: { mic: 'mic.wav', system: 'system.wav', format: 'wav' }
    })
  }, 60_000)

  it('skips a folder whose meeting.json cannot be read, and repairs one that has none', async () => {
    const unreadable = makeFolder('2026-12-01_18-00-00', null)
    writeFileSync(join(unreadable, 'meeting.json'), '{ "id": "half')
    writeWav(join(unreadable, 'mic.wav'), 1, 'zero')
    const missing = makeFolder('2026-12-01_19-00-00', null)
    writeWav(join(missing, 'mic.wav'), 1, 'zero')
    writeWav(join(missing, 'system.wav'), 1, 'zero')

    await repairUnfinishedRecordings(notLive)

    expect(readdirSync(unreadable).sort()).toEqual(['meeting.json', 'mic.wav'])
    expect(readFileSync(join(unreadable, 'meeting.json'), 'utf8')).toBe('{ "id": "half')
    expect(readdirSync(missing).sort()).toEqual(['meeting.json', 'mic.flac', 'system.flac'])
    expect(readMeeting(missing)).toMatchObject({ id: '2026-12-01_19-00-00', durationSec: 1 })
  }, 60_000)

  it('drops a listed folder that no longer exists', async () => {
    await markUnfinished(join(records(), '2026-11-30_09-00-00'))
    expect(journal()).toHaveLength(1)
    await repairUnfinishedRecordings(notLive)
    expect(journal()).toEqual([])
  }, 60_000)

  it('lists a cut-off folder before writing its duration, so a kill before the WAVs go is resumed', async () => {
    const id = '2026-12-02_09-00-00'
    const folder = makeFolder(id, {})
    writeWav(join(folder, 'mic.wav'), 1, 'zero')
    writeWav(join(folder, 'system.wav'), 2, 'zero')
    const listedAtWrite: string[][] = []
    // The app is killed right after meeting.json got the FLAC names and the duration.
    h.afterWrite = () => {
      listedAtWrite.push(journal().map((f) => basename(f)))
      throw new Error('killed')
    }
    await repairUnfinishedRecordings(notLive)
    expect(listedAtWrite).toEqual([[id]])
    expect(readdirSync(folder).sort()).toEqual(['meeting.json', 'mic.flac', 'mic.wav', 'system.flac', 'system.wav'])
    expect(readMeeting(folder)).toMatchObject({ durationSec: 2, audio: { mic: 'mic.flac', system: 'system.flac' } })

    // The next start finishes it: the FLACs are reused, the WAVs deleted.
    h.afterWrite = null
    await repairUnfinishedRecordings(notLive)
    expect(readdirSync(folder).sort()).toEqual(['meeting.json', 'mic.flac', 'system.flac'])
    expect(journal()).toEqual([])
  }, 60_000)

  it('keeps the WAVs when another writer put their names back after the repair named the FLACs', async () => {
    const id = '2026-12-02_10-00-00'
    const folder = makeFolder(id, { title: 'Sync' })
    writeWav(join(folder, 'mic.wav'), 1, 'zero')
    writeWav(join(folder, 'system.wav'), 1, 'zero')
    const stale = readMeeting(folder) // read by that writer before the repair wrote
    h.afterWrite = () => writeFileSync(join(folder, 'meeting.json'), JSON.stringify(stale))

    await repairUnfinishedRecordings(notLive)
    expect(existsSync(join(folder, 'mic.wav'))).toBe(true)
    expect(existsSync(join(folder, 'system.wav'))).toBe(true)
    expect(journal().map((f) => basename(f))).toEqual([id])
    expect(h.logged.some((l) => l.includes('does not name the FLACs'))).toBe(true)

    h.afterWrite = null
    await repairUnfinishedRecordings(notLive)
    expect(readdirSync(folder).sort()).toEqual(['meeting.json', 'mic.flac', 'system.flac'])
    expect(readMeeting(folder)).toMatchObject({ title: 'Sync', durationSec: 1, audio: { mic: 'mic.flac', format: 'flac' } })
    expect(journal()).toEqual([])
  }, 60_000)

  it('names a finished mix that meeting.json does not name yet, and only one of the full length', async () => {
    const withMix = makeFolder('2026-12-02_11-00-00', { durationSec: 2 })
    writeWav(join(withMix, 'mic.wav'), 2, 'ok')
    writeWav(join(withMix, 'system.wav'), 1, 'ok')
    // finalize had made the mix, then the app quit before its last meeting.json write
    await mixTracks(join(withMix, 'mic.wav'), join(withMix, 'system.wav'), join(withMix, 'mixed.flac'), 'flac')
    await markUnfinished(withMix)
    const otherMix = makeFolder('2026-12-02_12-00-00', {})
    writeWav(join(otherMix, 'mic.wav'), 3, 'zero')
    writeWav(join(otherMix, 'mixed.wav'), 1, 'ok')

    await repairUnfinishedRecordings(notLive)

    expect(readdirSync(withMix).sort()).toEqual(['meeting.json', 'mic.flac', 'mixed.flac', 'system.flac'])
    expect(readMeeting(withMix).audio).toMatchObject({ mixed: 'mixed.flac', format: 'flac' })
    expect(readMeeting(otherMix).audio).toMatchObject({ mic: 'mic.flac', mixed: null })
    expect(existsSync(join(otherMix, 'mixed.wav'))).toBe(true)
  }, 60_000)

  it('never rewrites or deletes a WAV the recorder did not write', async () => {
    const folder = makeFolder('2026-12-02_13-00-00', {})
    writeWav(join(folder, 'mic.wav'), 1, 'ok')
    const bytes = readFileSync(join(folder, 'mic.wav'))
    bytes.writeUInt16LE(3, 20) // IEEE float: someone else's file
    writeFileSync(join(folder, 'mic.wav'), bytes)
    utimesSync(join(folder, 'mic.wav'), HOUR_AGO, HOUR_AGO)

    await repairUnfinishedRecordings(notLive)

    expect(readdirSync(folder).sort()).toEqual(['meeting.json', 'mic.wav'])
    expect(readFileSync(join(folder, 'mic.wav')).equals(bytes)).toBe(true)
    expect(readMeeting(folder).durationSec).toBe(0)
    expect(h.logged.some((l) => l.includes('skipped (a WAV has a header the recorder does not write)'))).toBe(true)
  }, 60_000)

  it('reads and writes meeting.json in the folder it repairs, also outside the records folder of now', async () => {
    const id = '2026-12-02_14-00-00'
    const folder = makeFolder(id, { title: 'Old place' }, join(h.root, 'OldRecords'))
    writeWav(join(folder, 'mic.wav'), 1, 'zero')
    writeWav(join(folder, 'system.wav'), 1, 'zero')

    const result = await repairFolder(folder, { audioFormat: 'flac', fallbackSampleRate: 48_000 })

    expect(result.final).toBe(true)
    expect(readdirSync(folder).sort()).toEqual(['meeting.json', 'mic.flac', 'system.flac'])
    expect(readMeeting(folder)).toMatchObject({ title: 'Old place', durationSec: 1, audio: { mic: 'mic.flac' } })
    expect(existsSync(join(records(), id))).toBe(false)
  }, 60_000)
})

describe('job recovery at startup', () => {
  const roots: string[] = []
  beforeEach(() => {
    h.root = mkdtempSync(join(tmpdir(), 'cadence-jobs-'))
    roots.push(h.root)
    mkdirSync(join(h.root, 'userData'), { recursive: true })
    mkdirSync(join(h.root, 'Records'), { recursive: true })
    h.logged.length = 0
    h.afterWrite = null
  })
  afterAll(() => {
    for (const r of roots) rmSync(r, { recursive: true, force: true })
  })

  /** Fresh modules: the startup gate (busy.ts) opens once per module instance. */
  async function fresh(): Promise<{
    recover: typeof import('./recover')
    busy: typeof import('./busy')
    meetings: typeof import('../meetings')
  }> {
    vi.resetModules()
    return { recover: await import('./recover'), busy: await import('./busy'), meetings: await import('../meetings') }
  }

  /** A meeting whose transcript a run cut short left "running", with its temp audio. */
  async function leftover(meetings: typeof import('../meetings')): Promise<{ id: string; dir: string }> {
    const id = '2026-12-01_10-00-00'
    const dir = join(h.root, 'Records', id)
    mkdirSync(dir, { recursive: true })
    const m = meetings.defaultMeeting(id, '2026-12-01T09:00:00.000Z')
    m.artifacts.transcript = { status: 'running', path: null }
    await meetings.createMeeting(m)
    writeFileSync(join(dir, '_asr16.wav'), 'synthetic')
    return { id, dir }
  }

  const statusOf = (dir: string): string =>
    JSON.parse(readFileSync(join(dir, 'meeting.json'), 'utf8')).artifacts.transcript.status

  it('fixes what a cut-off run left, also for a meeting a waiting job holds, then lets jobs go', async () => {
    const { recover, busy, meetings } = await fresh()
    const { id, dir } = await leftover(meetings)
    // A job started from the window before the recovery is over: it waits, and is no leftover.
    const release = busy.markBusy(id)
    let through = false
    const waiting = busy.waitForJobRecovery().then(() => {
      through = true
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(through).toBe(false)
    expect(await recover.recoverInterruptedJobs()).toBe(true) // changed: the window list is refreshed
    await waiting
    expect(through).toBe(true)
    expect(statusOf(dir)).toBe('error')
    expect(existsSync(join(dir, '_asr16.wav'))).toBe(false)
    release()
  })

  it('opens the gate even when the records folder cannot be listed', async () => {
    const { recover, busy } = await fresh()
    rmSync(join(h.root, 'Records'), { recursive: true, force: true })
    writeFileSync(join(h.root, 'Records'), 'a file where the folder should be')
    expect(await recover.recoverInterruptedJobs()).toBe(false)
    await busy.waitForJobRecovery(1)
    expect(busy.recoveryWaitExpired()).toBe(false)
    expect(h.logged.join('\n')).toContain('could not list meetings')
  })

  it('leaves a meeting with a job alone once jobs stopped waiting for it', async () => {
    const { recover, busy, meetings } = await fresh()
    const { id, dir } = await leftover(meetings)
    const release = busy.markBusy(id)
    await busy.waitForJobRecovery(1) // the wait runs out: jobs go ahead
    expect(busy.recoveryWaitExpired()).toBe(true)
    expect(await recover.recoverInterruptedJobs()).toBe(false)
    expect(statusOf(dir)).toBe('running')
    expect(existsSync(join(dir, '_asr16.wav'))).toBe(true)
    release()
  })
})
