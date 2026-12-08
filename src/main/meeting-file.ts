// meeting.json on disk, below the meeting logic of meetings.ts.
//  - Read: tolerant of a byte order mark (Windows PowerShell 5.1 writes UTF-8 with one, or UTF-16)
//    and of hand-edited files, whose fields are checked one by one (normalizeMeeting). A file that
//    cannot be read is reported as such and never overwritten.
//  - Write: atomic (a temp file, then a rename), tried again while Windows keeps the file locked
//    for a moment (an antivirus scan, the search indexer, a script that reads it without sharing it
//    for deletion).
//  - Lock: one change of a folder's meeting.json at a time in this process (withFolderLock).
// Plain node: no Electron and no settings, so the tests use it as it is.

import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, parse, resolve } from 'node:path'
import type { ArtifactState, ArtifactStatus, Meeting, MeetingAudio } from '@shared/types'

export const MEETING_FILE = 'meeting.json'

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function errCode(e: unknown): string {
  return isRecord(e) && typeof e.code === 'string' ? e.code : ''
}

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

// ---- Reading ------------------------------------------------------------------------------------

/** The text of a JSON file: UTF-8, or UTF-16 with a byte order mark. The mark itself is dropped
 *  (JSON.parse fails on it). */
export function decodeJsonText(buf: Buffer): string {
  let text: string
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    text = buf.subarray(2).toString('utf16le')
  } else if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    // UTF-16 big endian: Node decodes only little endian, so swap each pair (an odd last byte is
    // a cut-off file; it is dropped and the parse fails on what is left).
    const body = Buffer.from(buf.subarray(2, 2 + ((buf.length - 2) & ~1)))
    text = body.swap16().toString('utf16le')
  } else {
    text = buf.toString('utf8')
  }
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/** The JSON object in a meeting.json. Throws when the file holds no such object (empty, cut off,
 *  not JSON, an array). */
export function parseMeetingJson(buf: Buffer): Record<string, unknown> {
  const parsed: unknown = JSON.parse(decodeJsonText(buf))
  if (!isRecord(parsed)) throw new Error('not a JSON object')
  return parsed
}

export type MeetingFileRead =
  | { kind: 'ok'; data: Record<string, unknown> }
  /** The folder is there, meeting.json is not. */
  | { kind: 'missing' }
  /** meeting.json is there but holds no JSON object (transient: false), or could not be read at
   *  all, for example locked by another program or a cloud file not downloaded (transient: true). */
  | { kind: 'unreadable'; error: string; transient: boolean }
  /** No such folder (deleted, moved), or not a folder; the folder that holds it is there. */
  | { kind: 'no-folder' }

/** A failed read is tried this often in all: an external tool that writes meeting.json in place
 *  (not through a temp file) leaves it empty or half written for a moment, and Windows can keep it
 *  locked for a moment. */
const READ_ATTEMPTS = 3
const READ_RETRY_MS = 60

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

export async function readMeetingFile(folder: string): Promise<MeetingFileRead> {
  let lastError = ''
  let transient = false
  for (let attempt = 1; attempt <= READ_ATTEMPTS; attempt++) {
    if (attempt > 1) await delay(READ_RETRY_MS)
    let buf: Buffer
    try {
      buf = await readFile(join(folder, MEETING_FILE))
    } catch (e) {
      const code = errCode(e)
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        if (await isDirectory(folder)) return { kind: 'missing' }
        // Not even the folder that holds it is there: when the drive or network share itself does not
        // answer either, it is not connected now, and the meeting is not gone, it cannot be read now.
        if (await isDirectory(dirname(folder))) return { kind: 'no-folder' }
        if (await isDirectory(parse(resolve(folder)).root)) return { kind: 'no-folder' }
        return { kind: 'unreadable', error: `${code}: the records folder cannot be reached`, transient: true }
      }
      lastError = code || errMessage(e)
      transient = true
      continue
    }
    try {
      return { kind: 'ok', data: parseMeetingJson(buf) }
    } catch (e) {
      lastError = parseFailure(e)
      transient = false
    }
  }
  return { kind: 'unreadable', error: lastError, transient }
}

/** Why a meeting.json did not parse, without the piece of the file that V8 puts in its message
 *  (it may hold a title or a name: this text goes to the window and to main.log). */
function parseFailure(e: unknown): string {
  if (!(e instanceof SyntaxError)) return errMessage(e)
  if (/end of JSON input/i.test(e.message)) return 'not valid JSON (it ends too early)'
  const at = /position (\d+)/.exec(e.message)
  return at ? `not valid JSON (at character ${at[1]})` : 'not valid JSON'
}

// ---- Shape --------------------------------------------------------------------------------------

const STATUSES: ReadonlySet<unknown> = new Set<ArtifactStatus>(['none', 'queued', 'running', 'done', 'error'])
const ARTIFACT_KEYS = ['transcript', 'diarizedTranscript', 'notes'] as const

/** A file name inside the meeting folder: never a path that leads out of it. */
export function isPlainFileName(v: unknown): v is string {
  return typeof v === 'string' && v !== '' && v !== '.' && v !== '..' && !/[\\/]/.test(v) && !v.includes('\0')
}

function plainFile(v: unknown): string | null {
  return isPlainFileName(v) ? v : null
}

function normalizeArtifact(v: unknown): ArtifactState {
  if (!isRecord(v)) return { status: 'none', path: null }
  const out: Record<string, unknown> = { ...v }
  out.status = STATUSES.has(v.status) ? v.status : 'none'
  out.path = plainFile(v.path)
  // Shown as text: anything but a string (or null) would break the list.
  for (const k of ['engine', 'model', 'completedAt', 'error'] as const) {
    if (k in v && v[k] !== null && typeof v[k] !== 'string') delete out[k]
  }
  if ('partial' in v && typeof v.partial !== 'boolean') delete out.partial
  return out as unknown as ArtifactState
}

function normalizeAudio(v: unknown, d: MeetingAudio): MeetingAudio {
  if (!isRecord(v)) return d
  const out: Record<string, unknown> = { ...v }
  out.mic = plainFile(v.mic)
  out.system = plainFile(v.system)
  out.mixed = plainFile(v.mixed)
  out.format = v.format === 'wav' || v.format === 'flac' ? v.format : d.format
  out.sampleRate =
    typeof v.sampleRate === 'number' && Number.isFinite(v.sampleRate) && v.sampleRate > 0 ? v.sampleRate : d.sampleRate
  if ('tracks' in v && !isRecord(v.tracks)) delete out.tracks
  return out as unknown as MeetingAudio
}

/**
 * A meeting record from the object in a meeting.json, over `d` (the defaults for this folder).
 * Each known field of the wrong type gets its default; fields the app does not know (an external
 * tool's) are kept as they are, so they survive the app's next write. The id is always the folder's.
 */
export function normalizeMeeting(data: Record<string, unknown>, d: Meeting): Meeting {
  const out: Record<string, unknown> = { ...d, ...data }
  out.id = d.id
  out.schemaVersion =
    typeof data.schemaVersion === 'number' && Number.isFinite(data.schemaVersion) ? data.schemaVersion : d.schemaVersion
  out.title = typeof data.title === 'string' && data.title.trim() ? data.title : d.title
  out.createdAt =
    typeof data.createdAt === 'string' && !Number.isNaN(Date.parse(data.createdAt)) ? data.createdAt : d.createdAt
  out.durationSec =
    typeof data.durationSec === 'number' && Number.isFinite(data.durationSec) && data.durationSec >= 0
      ? data.durationSec
      : d.durationSec
  out.language = typeof data.language === 'string' && data.language.trim() ? data.language : null
  out.audio = normalizeAudio(data.audio, d.audio)
  const artifacts: Record<string, unknown> = isRecord(data.artifacts) ? { ...data.artifacts } : {}
  for (const k of ARTIFACT_KEYS) artifacts[k] = normalizeArtifact(artifacts[k])
  out.artifacts = artifacts
  out.speakers = isRecord(data.speakers)
    ? Object.fromEntries(Object.entries(data.speakers).filter(([, name]) => typeof name === 'string'))
    : d.speakers
  out.processed = typeof data.processed === 'boolean' ? data.processed : d.processed
  out.processedAt = typeof data.processedAt === 'string' ? data.processedAt : null
  out.processedBy = typeof data.processedBy === 'string' ? data.processedBy : null
  out.tags = Array.isArray(data.tags) ? data.tags.filter((t) => typeof t === 'string') : d.tags
  if (data.titleSource !== 'auto' && data.titleSource !== 'user') delete out.titleSource
  // Only ever set by the app on a record it could not read; never taken from a file.
  delete out.readError
  delete out.readErrorKind
  return out as unknown as Meeting
}

// ---- Writing ------------------------------------------------------------------------------------

/** meeting.json is there but cannot be read: nothing is written over it (it may hold what a person
 *  or a tool wrote and the app does not understand); it waits to be fixed or removed by hand.
 *  `transient`: it could not be read at all right now (locked, a cloud file not downloaded), so it
 *  may well be fine: try again later. */
export class MeetingUnreadableError extends Error {
  constructor(
    readonly reason: string,
    readonly transient = false
  ) {
    super(
      transient
        ? `meeting.json cannot be read right now (${reason}), nothing is written to it`
        : `meeting.json cannot be read (${reason}), it is left as it is`
    )
    this.name = 'MeetingUnreadableError'
  }
}

/** Windows refuses to replace a file that someone holds open without sharing it for deletion. */
const BUSY_CODES: ReadonlySet<string> = new Set(['EPERM', 'EBUSY', 'EACCES'])
/** Attempts of the rename in all; the waits between them add up to about 1.4 s. */
const WRITE_ATTEMPTS = 8

let tmpSeq = 0

/** Writes meeting.json in an existing folder: a temp file first (unique per write: two writes in
 *  flight never share one), then a rename over meeting.json, so a reader sees the old file or the
 *  new one, never half of one. */
export async function writeMeetingFile(folder: string, meeting: Meeting): Promise<void> {
  const target = join(folder, MEETING_FILE)
  const tmp = join(folder, `${MEETING_FILE}.tmp-${process.pid}-${++tmpSeq}`)
  const data: Record<string, unknown> = { ...meeting }
  delete data.readError
  delete data.readErrorKind
  await writeFile(tmp, JSON.stringify(data, null, 2), 'utf8')
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(tmp, target)
      return
    } catch (e) {
      if (attempt >= WRITE_ATTEMPTS || !BUSY_CODES.has(errCode(e))) {
        await rm(tmp, { force: true }).catch(() => {})
        throw e
      }
      await delay(50 * attempt)
    }
  }
}

// ---- Lock ---------------------------------------------------------------------------------------

const locks = new Map<string, Promise<void>>()

function lockKey(folder: string): string {
  const abs = resolve(folder)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

/** Runs `fn` once every earlier call for the same folder has settled, so two read-change-write
 *  sequences of this process never overlap and neither change is lost. */
export function withFolderLock<T>(folder: string, fn: () => Promise<T>): Promise<T> {
  const key = lockKey(folder)
  const prev = locks.get(key) ?? Promise.resolve()
  const run = prev.then(fn)
  const tail = run.then(
    () => {},
    () => {}
  )
  locks.set(key, tail)
  void tail.then(() => {
    if (locks.get(key) === tail) locks.delete(key)
  })
  return run
}
