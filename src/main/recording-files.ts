// What a recording writes into its folder besides the audio, and the check that removes the folder of
// a start that captured nothing. Apart from recording.ts (which needs Electron), so that it can be
// tested on temp folders.

import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { readdir, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { Meeting, MeetingAudio } from '@shared/types'
import type { WavWriter } from './audio/wav-writer'
import type { TrackOutcome } from './track-health'
import { parseMeetingJson } from './meeting-file'
import { log } from './logger'

/** Text bounded before it goes into main.log or meeting.json (renderer-supplied, or an error). */
export function clip(v: unknown, max = 300): string {
  const s = typeof v === 'string' ? v : String(v ?? '')
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** Where the file of a closed track ends because it could not be written further, and why: once
 *  closed, durationSec is what reached the disk. Undefined when it was written to the end. */
export function writeFailedOf(writer: Pick<WavWriter, 'writeError' | 'durationSec'>): TrackOutcome['writeFailed'] {
  const e = writer.writeError
  return e ? { atSec: writer.durationSec, error: clip(e.message || e.name) } : undefined
}

/** `meeting` (as just read from its meeting.json) with the recording's length, and the track health
 *  when there is one, to be written back: the startup repair keeps the track health, but cannot work
 *  it out from the files. */
export function withTrackHealth(meeting: Meeting, durationSec: number, tracks: MeetingAudio['tracks']): Meeting {
  meeting.durationSec = Math.round(durationSec)
  if (tracks) meeting.audio = { ...meeting.audio, tracks }
  return meeting
}

/** `meeting` (as read again at the end of the save) with the audio it is saved with (the FLAC names,
 *  the mix) in place of what the start wrote, and with the length and the track health as in
 *  withTrackHealth: the track health written with the length before went with the old audio, so it
 *  is written again next to the new one. */
export function finishedMeeting(
  meeting: Meeting,
  durationSec: number,
  audio: Omit<MeetingAudio, 'tracks'>,
  tracks: MeetingAudio['tracks']
): Meeting {
  meeting.audio = { ...audio }
  return withTrackHealth(meeting, durationSec, tracks)
}

/** The track health into the meeting.json of `folder` at once, synchronously (when Windows ends the
 *  session, no asynchronous write may complete before the process is killed): re-read first, only
 *  audio.tracks changes, through a temp file and a rename. Best-effort. */
export function writeTrackHealthSync(folder: string, tracks: MeetingAudio['tracks']): void {
  if (!tracks) return
  const file = join(folder, 'meeting.json')
  const tmp = `${file}.tmp-${process.pid}-session-end`
  try {
    const meeting = parseMeetingJson(readFileSync(file)) as unknown as Meeting
    if (!meeting.audio || typeof meeting.audio !== 'object') return
    meeting.audio = { ...meeting.audio, tracks }
    writeFileSync(tmp, JSON.stringify(meeting, null, 2), 'utf8')
    renameSync(tmp, file)
  } catch (e) {
    log('warn', `recorder: could not write the track health of ${basename(folder)}:`, errText(e))
    try {
      rmSync(tmp, { force: true })
    } catch {
      // a leftover temp file is harmless
    }
  }
}

/** What a start creates before its capture runs: the two WAVs, meeting.json and its temp file. */
export function isStartFile(name: string): boolean {
  return (
    name === 'mic.wav' ||
    name === 'system.wav' ||
    name === 'meeting.json' ||
    name.startsWith('meeting.json.tmp-')
  )
}

/** Remove the folder of a start that never captured anything, so it doesn't show up as an empty
 *  0:00 meeting. Only when it holds nothing but what the start created. Best-effort: true once the
 *  folder is gone. */
export async function removeUnusedFolder(folder: string): Promise<boolean> {
  let names: string[]
  try {
    names = await readdir(folder)
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === 'ENOENT' // never created
  }
  if (!names.every(isStartFile)) return false
  try {
    // Retries: on Windows a WAV that was just closed can stay locked for a moment.
    await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    return true
  } catch (e) {
    log('warn', `recorder: could not remove the unused folder ${basename(folder)}:`, errText(e))
    return false
  }
}
