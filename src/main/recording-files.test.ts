import { describe, it, expect, vi, beforeEach, afterAll, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Meeting, MeetingAudio } from '@shared/types'

// The files are written for real on temp folders. Only the log is replaced; the stream of a WavWriter
// can go through a faulty fs (see faultyFs), and a rename can be made to fail.
const h = vi.hoisted(() => ({
  logged: [] as string[],
  streamFs: null as import('./audio/faulty-fs').WriteStreamOptions['fs'],
  failRename: false
}))
vi.mock('./logger', () => ({
  log: (...args: unknown[]) => h.logged.push(args.map(String).join(' '))
}))
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>()
  return {
    ...real,
    createWriteStream: (path: import('node:fs').PathLike, options?: import('./audio/faulty-fs').WriteStreamOptions) =>
      real.createWriteStream(path, h.streamFs ? { ...options, fs: h.streamFs } : options),
    renameSync: (from: import('node:fs').PathLike, to: import('node:fs').PathLike) => {
      if (h.failRename) throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })
      real.renameSync(from, to)
    }
  }
})

import {
  clip,
  finishedMeeting,
  isStartFile,
  removeUnusedFolder,
  withTrackHealth,
  writeFailedOf,
  writeTrackHealthSync
} from './recording-files'
import { WavWriter } from './audio/wav-writer'
import { ENOSPC_MESSAGE, faultyFs } from './audio/faulty-fs'

const tick = (ms = 50): Promise<void> => new Promise((r) => setTimeout(r, ms))

const tracks: MeetingAudio['tracks'] = {
  mic: { status: 'ok', device: 'Headset', endedAtSec: 1800, writeError: ENOSPC_MESSAGE, gaps: [[300, 1500]] },
  system: { status: 'failed', error: 'NotReadableError: busy' }
}

/** meeting.json as the start writes it (the audio names the WAVs), with fields changed meanwhile. */
function meeting(): Meeting {
  return {
    schemaVersion: 1,
    id: '2026-12-07_10-00-00',
    title: 'Weekly',
    createdAt: '2026-12-07T09:00:00.000Z',
    durationSec: 0,
    language: null,
    audio: { mic: 'mic.wav', system: 'system.wav', mixed: null, format: 'wav', sampleRate: 48_000 },
    artifacts: {
      transcript: { status: 'none', path: null },
      diarizedTranscript: { status: 'none', path: null },
      notes: { status: 'none', path: null }
    },
    speakers: { me: 'Me' },
    processed: true,
    processedAt: '2026-12-07T09:30:00.000Z',
    processedBy: 'bot',
    tags: ['x']
  }
}

const roots: string[] = []
let root = ''
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cadence-recording-files-'))
  roots.push(root)
  h.logged.length = 0
})
afterEach(() => {
  h.streamFs = null
  h.failRename = false
})
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true })
})

/** A meeting folder with these files (a name to its content; an object is written as JSON). */
function makeFolder(files: Record<string, string | object>): string {
  const folder = join(root, '2026-12-07_10-00-00')
  mkdirSync(folder, { recursive: true })
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(folder, name), typeof content === 'string' ? content : JSON.stringify(content, null, 2))
  }
  return folder
}

const readJson = (file: string): unknown => JSON.parse(readFileSync(file, 'utf8'))

describe('withTrackHealth()', () => {
  it('puts the track health next to the duration, and changes nothing else', () => {
    const m = withTrackHealth(meeting(), 1799.6, tracks)
    expect(m).toEqual({ ...meeting(), durationSec: 1800, audio: { ...meeting().audio, tracks } })
  })

  it('without track health writes the duration only, keeping track health written before', () => {
    expect(withTrackHealth(meeting(), 61.2, undefined)).toEqual({ ...meeting(), durationSec: 61 })
    const before = { ...meeting(), audio: { ...meeting().audio, tracks } }
    expect(withTrackHealth(before, 61.2, undefined).audio.tracks).toEqual(tracks)
  })
})

describe('finishedMeeting()', () => {
  const flac = {
    mic: 'mic.flac',
    system: 'system.flac',
    mixed: 'mixed.flac',
    format: 'flac' as const,
    sampleRate: 48_000
  }

  it('keeps the track health next to the final audio names, and changes nothing else', () => {
    // As read again at the end of the save: the WAV names of the start, the track health written with
    // the length before, and a rename made meanwhile.
    const early = { mic: { status: 'ok' as const }, system: { status: 'ok' as const } }
    const read = { ...meeting(), title: 'Renamed', durationSec: 1800, audio: { ...meeting().audio, tracks: early } }
    const m = finishedMeeting(read, 1799.6, flac, tracks)
    expect(m).toEqual({ ...meeting(), title: 'Renamed', durationSec: 1800, audio: { ...flac, tracks } })
    // meeting.json lists the audio as before, the track health last
    expect(Object.keys(m.audio)).toEqual(['mic', 'system', 'mixed', 'format', 'sampleRate', 'tracks'])
  })

  it('without track health saves the final audio alone', () => {
    const read = { ...meeting(), audio: { ...meeting().audio, tracks } }
    const m = finishedMeeting(read, 61.2, flac, undefined)
    expect(m).toEqual({ ...meeting(), durationSec: 61, audio: flac })
    expect(Object.keys(m.audio)).toEqual(['mic', 'system', 'mixed', 'format', 'sampleRate'])
  })
})

describe('writeTrackHealthSync()', () => {
  it('changes only audio.tracks, through a temp file that does not stay behind', () => {
    const before = { ...meeting(), futureField: { kept: true } }
    const folder = makeFolder({ 'meeting.json': before, 'mic.wav': 'RIFF', 'system.wav': 'RIFF' })
    writeTrackHealthSync(folder, tracks)
    expect(readJson(join(folder, 'meeting.json'))).toEqual({ ...before, audio: { ...before.audio, tracks } })
    expect(readdirSync(folder).sort()).toEqual(['meeting.json', 'mic.wav', 'system.wav'])
    expect(h.logged).toEqual([])
  })

  it('replaces the track health written before', () => {
    const old = { mic: { status: 'ok' as const } }
    const folder = makeFolder({ 'meeting.json': { ...meeting(), audio: { ...meeting().audio, tracks: old } } })
    writeTrackHealthSync(folder, tracks)
    expect((readJson(join(folder, 'meeting.json')) as Meeting).audio.tracks).toEqual(tracks)
  })

  it('leaves a meeting.json it cannot use as it is, and no temp file', () => {
    const half = '{ "id": "half'
    const unreadable = makeFolder({ 'meeting.json': half })
    writeTrackHealthSync(unreadable, tracks)
    expect(readFileSync(join(unreadable, 'meeting.json'), 'utf8')).toBe(half)
    expect(readdirSync(unreadable)).toEqual(['meeting.json'])
    expect(h.logged.some((l) => l.includes('could not write the track health of 2026-12-07_10-00-00'))).toBe(true)

    rmSync(unreadable, { recursive: true })
    const { audio: _, ...noAudio } = meeting()
    const folder = makeFolder({ 'meeting.json': noAudio })
    const raw = readFileSync(join(folder, 'meeting.json'), 'utf8')
    writeTrackHealthSync(folder, tracks)
    expect(readFileSync(join(folder, 'meeting.json'), 'utf8')).toBe(raw)
    expect(readdirSync(folder)).toEqual(['meeting.json'])
  })

  it('removes its temp file when the rename fails', () => {
    const folder = makeFolder({ 'meeting.json': meeting() })
    const raw = readFileSync(join(folder, 'meeting.json'), 'utf8')
    h.failRename = true
    writeTrackHealthSync(folder, tracks)
    expect(readFileSync(join(folder, 'meeting.json'), 'utf8')).toBe(raw)
    expect(readdirSync(folder)).toEqual(['meeting.json'])
    expect(h.logged.some((l) => l.includes('EPERM'))).toBe(true)
  })

  it('does nothing without track health', () => {
    const folder = makeFolder({ 'meeting.json': meeting() })
    const raw = readFileSync(join(folder, 'meeting.json'), 'utf8')
    writeTrackHealthSync(folder, undefined)
    expect(readFileSync(join(folder, 'meeting.json'), 'utf8')).toBe(raw)
  })
})

describe('writeFailedOf()', () => {
  it('maps a closed WavWriter with a write error to where its file ends, and why', async () => {
    const faulty = faultyFs({ failFrom: 2 }) // the header and the first second reach the disk
    h.streamFs = faulty.fs
    const w = new WavWriter(join(root, 'mic.wav'), 48_000)
    w.start()
    w.write(Buffer.alloc(96_000, 1))
    await tick()
    w.write(Buffer.alloc(96_000, 2)) // the disk is full
    await tick()
    w.write(Buffer.alloc(96_000, 3))
    await w.finalize()
    expect(w.durationSec).toBe(1)
    expect(writeFailedOf(w)).toEqual({ atSec: 1, error: ENOSPC_MESSAGE })

    // The same when the failure came out only at Stop, flushing the chunks still queued then.
    const atStop = faultyFs({ failFrom: 2, holdWrites: true })
    h.streamFs = atStop.fs
    const late = new WavWriter(join(root, 'system.wav'), 48_000)
    late.start()
    late.write(Buffer.alloc(96_000, 1))
    late.write(Buffer.alloc(96_000, 2))
    late.write(Buffer.alloc(96_000, 3))
    await atStop.whenHeld // Stop comes while the second second is being written
    const closing = late.finalize()
    atStop.release()
    await closing
    expect(writeFailedOf(late)).toEqual({ atSec: 1, error: ENOSPC_MESSAGE })
  })

  it('is undefined for a track written to the end, also one that failed only at its close', async () => {
    const whole = new WavWriter(join(root, 'whole.wav'), 48_000)
    whole.start()
    whole.write(Buffer.alloc(96_000, 1))
    await whole.finalize()
    expect(writeFailedOf(whole)).toBeUndefined()

    const file = join(root, 'gone-at-close.wav')
    const closeFailed = new WavWriter(file, 48_000)
    closeFailed.start()
    closeFailed.write(Buffer.alloc(96_000, 1))
    await tick()
    rmSync(file) // the header can no longer be patched
    await closeFailed.finalize()
    expect(closeFailed.failed).toBe(true)
    expect(writeFailedOf(closeFailed)).toBeUndefined()
  })

  it('bounds the reason, and names an error that has no message', () => {
    const long = writeFailedOf({ writeError: new Error('x'.repeat(500)), durationSec: 2 })
    expect(long?.atSec).toBe(2)
    expect(long?.error).toBe(clip('x'.repeat(500)))
    expect(long?.error).toHaveLength(300)
    const nameless = Object.assign(new Error(''), { name: 'EIO' })
    expect(writeFailedOf({ writeError: nameless, durationSec: 0 })).toEqual({ atSec: 0, error: 'EIO' })
  })
})

describe('removeUnusedFolder()', () => {
  it('removes a folder that holds only what a start creates', async () => {
    const folder = makeFolder({
      'mic.wav': 'RIFF',
      'system.wav': 'RIFF',
      'meeting.json': meeting(),
      'meeting.json.tmp-123-1': '{'
    })
    expect(await removeUnusedFolder(folder)).toBe(true)
    expect(existsSync(folder)).toBe(false)
  })

  it('keeps a folder with anything else in it', async () => {
    const folder = makeFolder({ 'mic.wav': 'RIFF', 'meeting.json': meeting(), 'notes.md': '# mine' })
    expect(await removeUnusedFolder(folder)).toBe(false)
    expect(readdirSync(folder).sort()).toEqual(['meeting.json', 'mic.wav', 'notes.md'])
  })

  it('counts a folder that was never created as removed', async () => {
    expect(await removeUnusedFolder(join(root, 'never-created'))).toBe(true)
  })

  it('keeps what it cannot list', async () => {
    const file = join(root, 'a-file')
    writeFileSync(file, 'x')
    expect(await removeUnusedFolder(file)).toBe(false)
    expect(existsSync(file)).toBe(true)
  })

  it('knows the files a start creates', () => {
    for (const name of ['mic.wav', 'system.wav', 'meeting.json', 'meeting.json.tmp-4242-session-end']) {
      expect(isStartFile(name), name).toBe(true)
    }
    for (const name of ['mic.flac', 'mixed.wav', 'transcript.json', 'notes.md', 'meeting.json.bak']) {
      expect(isStartFile(name), name).toBe(false)
    }
  })
})
