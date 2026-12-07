// How each recorded track turned out, for meeting.json (audio.tracks) at Stop. Pure: the recording
// code passes in what it measured.

import type { TrackHealth } from '@shared/types'

/** The latest start report of a track: how it opened, which device, and why it fell back or failed. */
export interface TrackStart {
  status: 'live' | 'fallback' | 'failed'
  /** Label of the device that was opened ('' or absent when none). */
  device?: string
  /** "Name: message" of the error that made it fall back or fail. */
  error?: string
}

export interface TrackOutcome {
  /** Samples written to the track's file. */
  samples: number
  /** Highest live level seen over the recording; 0 = only digital silence. */
  peak: number
  /** The latest start report, or null when none arrived. */
  start: TrackStart | null
  /** Where in the track (seconds) its device went away; absent when it lasted until Stop. */
  endedAtSec?: number
  /** Stretches [start, end] (seconds) with no device, after which a device was recorded again. One
   *  that a write cut came in ends at the length written then: the device came back only after it. */
  gaps?: ReadonlyArray<readonly [number, number]>
  /** The track's file could not be written past `atSec` seconds (a full disk, a drive that went
   *  away) and ends there; `error` says why. Absent when it was written until Stop. */
  writeFailed?: { atSec: number; error: string }
}

/** Seconds to 0.1 s. */
const tenths = (sec: number): number => Math.round(sec * 10) / 10

/** A point in the track that can be kept: finite and not negative. */
const isSec = (sec: unknown): sec is number => typeof sec === 'number' && Number.isFinite(sec) && sec >= 0

/** 'failed' (never opened) wins over the sample counts, since a failed track is zero-filled; then
 *  'empty' (no samples), 'silent' (peak exactly 0), 'fallback' (audio from the default mic) and 'ok'.
 *  A device that went away before Stop adds endedAtSec, and so does a file that could not be written
 *  further (with writeError), whichever came first; breaks after which a device was recorded again
 *  add gaps (all to 0.1 s), whatever the status. Past a write cut the file holds nothing, so a break
 *  that the cut came in ends there: the last gap then ends at endedAtSec, and the real audio of the
 *  track ends where that gap starts. */
export function trackHealth({ samples, peak, start, endedAtSec, gaps, writeFailed }: TrackOutcome): TrackHealth {
  const device = start?.device ? start.device : undefined
  const error = start?.error ? start.error : undefined
  const deviceEnd = isSec(endedAtSec) ? endedAtSec : undefined
  // The file ends where it could not be written further: the track holds nothing after that, unless
  // its device had already gone (silence from there on).
  const writeEnd = writeFailed && isSec(writeFailed.atSec) ? writeFailed.atSec : undefined
  const cutByWrite = writeEnd !== undefined && (deviceEnd === undefined || writeEnd <= deviceEnd)
  const endSec = cutByWrite ? writeEnd : deviceEnd
  const ended = endSec !== undefined ? tenths(endSec) : undefined
  const writeError = cutByWrite ? writeFailed?.error || 'write failed' : undefined
  // Nothing of the track is kept past a write cut, so a break after it is not in the file.
  const keptUntil = cutByWrite && endSec !== undefined ? endSec : Number.POSITIVE_INFINITY
  const stretches = (gaps ?? [])
    .filter(([from, to]) => Number.isFinite(from) && Number.isFinite(to) && from >= 0 && to > from && from < keptUntil)
    .map(([from, to]): [number, number] => [tenths(from), tenths(Math.min(to, keptUntil))])
  const health = (status: TrackHealth['status']): TrackHealth => ({
    status,
    ...(device ? { device } : {}),
    ...(error ? { error } : {}),
    ...(ended !== undefined ? { endedAtSec: ended } : {}),
    ...(writeError ? { writeError } : {}),
    ...(stretches.length > 0 ? { gaps: stretches } : {})
  })
  if (start?.status === 'failed') return health('failed')
  if (!(samples > 0)) return health('empty')
  if (!(peak > 0)) return health('silent')
  if (start?.status === 'fallback') return health('fallback')
  return health('ok')
}
