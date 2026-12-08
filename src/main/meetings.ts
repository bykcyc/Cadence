import { shell } from 'electron'
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { getRecordsDir } from './settings'
import { MEETING_SCHEMA_VERSION, type AudioFormat, type Meeting } from '@shared/types'
import { isMeetingId } from '@shared/meeting-id'
import {
  MeetingUnreadableError,
  isPlainFileName,
  normalizeMeeting,
  readMeetingFile,
  withFolderLock,
  writeMeetingFile,
  type MeetingFileRead
} from './meeting-file'
import { mt } from './i18n'
import { log } from './logger'

export { MeetingUnreadableError }

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** The text of an error for the user: a meeting.json that cannot be read gets a translated one. */
export function meetingErrorText(e: unknown): string {
  if (!(e instanceof MeetingUnreadableError)) return errText(e)
  return mt(e.transient ? 'meeting.unavailable' : 'meeting.unreadable', { reason: e.reason })
}

/** The error for a change of a meeting whose meeting.json could not be read (see readError). */
export function unreadableError(m: Pick<Meeting, 'readError' | 'readErrorKind'>): MeetingUnreadableError {
  return new MeetingUnreadableError(m.readError ?? '', m.readErrorKind === 'unavailable')
}

export async function ensureRecordsDir(): Promise<string> {
  const dir = getRecordsDir()
  await mkdir(dir, { recursive: true })
  return dir
}

export async function openRecordsFolder(): Promise<void> {
  const dir = await ensureRecordsDir()
  await shell.openPath(dir)
}

/** The folder of a meeting in the records folder. Throws for anything but a meeting id: a path, "..",
 *  or an encoded slash from the window or a local API client never reaches the disk. */
export function meetingFolder(id: string): string {
  if (!isMeetingId(id)) throw new Error('invalid meeting id')
  return join(getRecordsDir(), id)
}

export async function openMeetingFolder(id: string): Promise<void> {
  if (!isMeetingId(id)) return
  await shell.openPath(meetingFolder(id))
}

/** Folder id format: YYYY-MM-DD_HH-MM-SS (local time). */
export function folderIdToDate(id: string): Date | null {
  const m = id.match(/^(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})$/)
  if (!m) return null
  const [, y, mo, d, h, mi, s] = m
  const date = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s))
  return Number.isNaN(date.getTime()) ? null : date
}

export function defaultMeeting(id: string, createdAt: string): Meeting {
  return {
    schemaVersion: MEETING_SCHEMA_VERSION,
    id,
    title: id,
    createdAt,
    durationSec: 0,
    language: null,
    audio: { mic: null, system: null, mixed: null, format: 'flac', sampleRate: 48000 },
    artifacts: {
      transcript: { status: 'none', path: null },
      diarizedTranscript: { status: 'none', path: null },
      notes: { status: 'none', path: null }
    },
    speakers: { me: mt('speaker.me') },
    processed: false,
    processedAt: null,
    processedBy: null,
    tags: []
  }
}

async function detectAudio(folder: string): Promise<Meeting['audio']> {
  let mic: string | null = null
  let system: string | null = null
  let mixed: string | null = null
  let format: AudioFormat = 'flac'
  try {
    const files = await readdir(folder)
    for (const f of files) {
      const lower = f.toLowerCase()
      if (/^mic\.(wav|flac)$/.test(lower)) {
        mic = f
        format = lower.endsWith('.wav') ? 'wav' : 'flac'
      } else if (/^system\.(wav|flac)$/.test(lower)) {
        system = f
      } else if (/^mixed\.(wav|flac)$/.test(lower)) {
        mixed = f
      }
    }
  } catch {
    // folder unreadable -> leave nulls
  }
  return { mic, system, mixed, format, sampleRate: 48000 }
}

/** The record of a meeting from a read of its meeting.json; null when the folder is gone. A folder
 *  without meeting.json (an early version's, one made by hand), or with one that cannot be read, gets
 *  a record from what is in it; the second also says why (readError), and is never written. */
async function toMeeting(id: string, folder: string, read: MeetingFileRead): Promise<Meeting | null> {
  if (read.kind === 'no-folder') return null
  const defaults = defaultMeeting(id, (folderIdToDate(id) ?? new Date()).toISOString())
  if (read.kind === 'ok') return normalizeMeeting(read.data, defaults)
  defaults.audio = await detectAudio(folder)
  if (read.kind === 'unreadable') {
    defaults.readError = read.error
    defaults.readErrorKind = read.transient ? 'unavailable' : 'damaged'
  }
  return defaults
}

/** `folder`: where the meeting is, when that need not be in the records folder of now (a recording
 *  keeps its folder when the records folder is changed while it runs). */
export async function getMeeting(id: string, folder?: string): Promise<Meeting | null> {
  if (!isMeetingId(id)) return null
  const dir = folder ?? meetingFolder(id)
  return toMeeting(id, dir, await readMeetingFile(dir))
}

/** When the records folder last could not be read, for the log: the window lists the meetings on
 *  every change, so a missing drive is logged once a minute, not each time. */
let lastListFailureLogged = 0

/** Every meeting in the records folder, newest first: only folders named as a meeting id. When the
 *  records folder cannot be read (a drive that is not there): an empty list, or with `strict` an
 *  error (the local API answers 500, as an empty list would tell a bot there is nothing to do). */
export async function listMeetings(opts: { strict?: boolean } = {}): Promise<Meeting[]> {
  let names: string[]
  try {
    names = await readdir(await ensureRecordsDir())
  } catch (e) {
    if (Date.now() - lastListFailureLogged >= 60_000) {
      lastListFailureLogged = Date.now()
      log('warn', 'meetings: the records folder cannot be read:', errText(e))
    }
    if (opts.strict) throw new Error(`the records folder cannot be read: ${errText(e)}`)
    return []
  }
  const meetings: Meeting[] = []
  for (const name of names) {
    if (!isMeetingId(name)) continue
    const m = await getMeeting(name)
    if (m) meetings.push(m)
  }
  meetings.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  return meetings
}

/** What a change of a meeting does with the record it gets: edits it in place (returns nothing),
 *  returns the record to write, or returns false to leave meeting.json as it is. */
export type MeetingChange = (meeting: Meeting) => Meeting | false | void | Promise<Meeting | false | void>

/**
 * The one way to change a meeting.json. Under the folder's lock (one change at a time in the app),
 * reads the file again, lets `change` edit the record and writes it atomically. A change made
 * meanwhile by another part of the app or by an external tool stays, as long as `change` touches
 * only its own fields; fields the app does not know are kept.
 * Returns the record as it is now, or null when the meeting folder is gone (deleted, moved): no
 * folder is made again. A folder without meeting.json gets one, from what is in the folder.
 * Throws MeetingUnreadableError, and writes nothing, when meeting.json is there but cannot be read.
 * `folder`: as for getMeeting.
 */
export async function updateMeeting(
  id: string,
  change: MeetingChange,
  opts: { folder?: string } = {}
): Promise<Meeting | null> {
  if (!isMeetingId(id)) throw new Error('invalid meeting id')
  const folder = opts.folder ?? meetingFolder(id)
  return withFolderLock(folder, async () => {
    const read = await readMeetingFile(folder)
    if (read.kind === 'unreadable') throw new MeetingUnreadableError(read.error, read.transient)
    const meeting = await toMeeting(id, folder, read)
    if (!meeting) return null
    const result = await change(meeting)
    if (result === false) return meeting
    const next: Meeting = { ...(result ?? meeting), id }
    await writeMeetingFile(folder, next)
    return next
  })
}

/** The meeting.json of a new recording, in the folder the recorder has just made. */
export async function createMeeting(meeting: Meeting, folder = meetingFolder(meeting.id)): Promise<Meeting> {
  await withFolderLock(folder, () => writeMeetingFile(folder, meeting))
  return meeting
}

/** At most this many characters of a title or a speaker name typed by the user. */
const MAX_NAME_CHARS = 200

/** One line, trimmed, of at most `max` characters (whole characters, not halves of an emoji). */
export function oneLine(text: string, max = MAX_NAME_CHARS): string {
  return [...text.replace(/\s+/g, ' ').trim()].slice(0, max).join('').trim()
}

/** A title typed by the user. An empty one puts the folder id back. Either way an automatic title
 *  never replaces it (titleSource 'user'); an unchanged title keeps its source. */
export async function renameMeeting(id: string, title: string): Promise<Meeting | null> {
  const t = typeof title === 'string' ? oneLine(title) : ''
  return updateMeeting(id, (m) => {
    const next = t || id
    if (next === m.title) return false
    m.title = next
    m.titleSource = 'user'
  })
}

export async function setSpeakerLabels(id: string, labels: Record<string, string>): Promise<Meeting | null> {
  const clean: Record<string, string> = {}
  if (labels && typeof labels === 'object') {
    for (const [key, name] of Object.entries(labels)) {
      if (typeof name === 'string') clean[key] = oneLine(name, 100)
    }
  }
  return updateMeeting(id, (m) => {
    m.speakers = { ...m.speakers, ...clean }
  })
}

/** Read and parse a JSON artifact (transcript / diarized / notes meta) from a meeting folder. */
export async function readArtifact(id: string, relPath: string): Promise<unknown | null> {
  // Only a file name inside the meeting's own folder.
  if (!isMeetingId(id) || !isPlainFileName(relPath)) return null
  try {
    const raw = await readFile(join(meetingFolder(id), relPath), 'utf8')
    return JSON.parse(raw)
  } catch {
    return null
  }
}

/** A text file of a meeting (notes.md) for the window, or null when it cannot be read. Read here and
 *  sent over IPC: since Electron 45 (Chromium 156) the page may not fetch() a tmedia:// URL. */
export async function readTextArtifact(id: string, relPath: string): Promise<string | null> {
  if (!isMeetingId(id) || !isPlainFileName(relPath)) return null
  try {
    return await readFile(join(meetingFolder(id), relPath), 'utf8')
  } catch {
    return null
  }
}

/** Tries `act` up to 10 times, 200 ms apart: on Windows the window's <audio> can keep a recording
 *  file open, and the OS may free the handle a beat after the window lets go of it. Returns the last
 *  error's text, or null once it worked. */
async function retried(act: () => Promise<void>): Promise<string | null> {
  for (let attempt = 1; ; attempt++) {
    try {
      await act()
      return null
    } catch (e) {
      if (attempt >= 10) return errText(e)
      await new Promise((r) => setTimeout(r, 200))
    }
  }
}

/** Null when the records folder is there, else why not. A meeting folder that is not found on a
 *  drive or share that is not connected now was not deleted, so a delete must not say it was. */
async function recordsDirError(): Promise<string | null> {
  try {
    if ((await stat(getRecordsDir())).isDirectory()) return null
    return 'the records folder is not a folder'
  } catch (e) {
    return errText(e)
  }
}

/** Moves a meeting's folder to the Recycle Bin; a refused move is tried again for about 2 s (see
 *  retried). Returns null when done (or already gone), else why not; a folder with no Recycle Bin
 *  (a network share) cannot go there at all (see deleteMeetingPermanently). */
export async function deleteMeeting(id: string): Promise<string | null> {
  if (!isMeetingId(id)) return 'invalid meeting id'
  const target = meetingFolder(id)
  try {
    await stat(target)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      // Gone, unless the records folder itself is not there now (a drive or share not connected):
      // then nothing was deleted.
      const rootError = await recordsDirError()
      if (rootError) log('warn', `deleteMeeting: the records folder cannot be reached for ${id}:`, rootError)
      return rootError
    }
    // Not reachable (a network share that does not answer): it was not deleted, say so.
    log('warn', `deleteMeeting: cannot reach ${id}:`, errText(e))
    return errText(e)
  }
  const error = await retried(() => shell.trashItem(target))
  if (error) log('warn', `deleteMeeting: could not move ${id} to the Recycle Bin:`, error)
  return error
}

/** Deletes a meeting's folder for good, after the user agreed to it because the Recycle Bin did not
 *  take it. Returns null when done (or already gone), else why not. */
export async function deleteMeetingPermanently(id: string): Promise<string | null> {
  if (!isMeetingId(id)) return 'invalid meeting id'
  const target = meetingFolder(id)
  // rm with force reports a folder it does not find as done, also on a drive that is not connected.
  const rootError = await recordsDirError()
  if (rootError) {
    log('warn', `deleteMeeting: the records folder cannot be reached for ${id}:`, rootError)
    return rootError
  }
  const error = await retried(() => rm(target, { recursive: true, force: true }))
  if (error) log('warn', `deleteMeeting: could not delete ${id}:`, error)
  else log('info', `deleteMeeting: ${id} deleted for good (the Recycle Bin did not take it)`)
  return error
}

export async function setProcessed(
  id: string,
  processed: boolean,
  by: string | null = 'app'
): Promise<Meeting | null> {
  return updateMeeting(id, (m) => {
    m.processed = processed
    m.processedAt = processed ? new Date().toISOString() : null
    m.processedBy = processed ? by : null
  })
}
