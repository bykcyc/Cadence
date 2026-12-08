// Live watch over the two capture tracks of one recording (pure: no Electron, time passed in).
// Fed with the track start reports and the ~8/s level events, it decides which warnings are up:
//   micFailed / systemFailed  the track did not open (it is recorded as silence) or its device went away
//   micFallback               the default mic is recorded instead of the chosen one
//   micFlat                   the mic has been flat for MIC_FLAT_SEC in a row (MIC_FLAT_AGAIN_MS
//                             once an earlier one in this recording has cleared)
//   systemFlat                the meeting audio has been flat for SYSTEM_FLAT_MS, or for
//                             SYSTEM_FLAT_TALK_MS while the mic heard speech most of that time
//   outputSplit               the Windows default and default communications outputs are different
//                             devices, so a call may play where it is not recorded (set from outside)
//   allOutputsFallback        all output devices were asked for, but only the default output device
//                             is recorded (set from outside, cleared by a re-open that gets the mode)
//   writeFailed               a track's file can no longer be written (a full disk, a drive that went
//                             away): nothing more is saved, until Stop (set from outside)
// "Flat" is a level below FLAT_LEVEL (see @shared/capture-alerts). Healthy recordings have 30-68 s
// stretches of digital silence on the system track, so nothing under 90 s may warn about it.

import type { RecorderTrack, TrackWarningKind } from '@shared/types'
import { FLAT_LEVEL, MIC_FLAT_SEC } from '@shared/capture-alerts'

export const MIC_FLAT_MS = MIC_FLAT_SEC * 1000
/** Once a flat-mic warning has cleared (sound came back), the next one needs this long: a headset that
 *  gates the mic to digital silence between sentences must not flap it through every pause in which
 *  you listen. A mic that is dead from the start is still flagged after MIC_FLAT_MS. */
export const MIC_FLAT_AGAIN_MS = 60_000
export const SYSTEM_FLAT_MS = 180_000
export const SYSTEM_FLAT_TALK_MS = 90_000
/** Share of a system-flat stretch with speech on the mic that counts as "most of that time". */
export const TALK_SHARE = 0.5
/** Speech-like mic activity: a level of at least SPEECH_LEVEL (RMS ~0.007, about -43 dBFS) that is
 *  TALK_RATIO times (~10 dB) above the quietest of the last TALK_WINDOW levels (~1.4 s). Speech rises
 *  and falls with syllables and pauses; a steady fan or hum does not. */
export const SPEECH_LEVEL = 0.02
export const TALK_RATIO = 3
export const TALK_WINDOW = 12
/** Speech-like activity counts as talking for this long, bridging the pauses between words. */
export const TALK_HOLD_MS = 1_000
/** A longer gap between level events (sleep, a stalled renderer) is left out of every stretch. */
export const MAX_GAP_MS = 5_000

/** What the watch knows about a track: no report yet, opened from the chosen device or as a
 *  fallback, failed to open (zero-filled), or opened and later ended (device gone). */
export type WatchedTrack = 'pending' | 'live' | 'fallback' | 'failed' | 'ended'

export interface WatchDiff {
  /** Warnings that came up since the last diff(). */
  raised: TrackWarningKind[]
  /** Warnings that went away since the last diff(). */
  cleared: TrackWarningKind[]
  /** Raised warnings not notified before in this recording: one notification per kind. */
  notify: TrackWarningKind[]
}

const isReal = (t: WatchedTrack): boolean => t === 'live' || t === 'fallback'

/** What main knows about one track when it checks an unconfirmed start: its start report (none yet
 *  = undefined) and the audio bytes received so far. */
export interface StartTrack {
  status?: 'live' | 'fallback' | 'failed'
  bytes: number
}

/** At least one track that really opened (not zero-filled: 'failed' tracks are fed silence) has
 *  delivered audio. */
export function realAudioArrived(tracks: Record<RecorderTrack, StartTrack>): boolean {
  return (['mic', 'system'] as const).some((t) => {
    const { status, bytes } = tracks[t]
    return (status === 'live' || status === 'fallback') && bytes > 0
  })
}

/** What to do with a start the capture has not confirmed in time: count it as started only on real
 *  audio; while the capture said it is still opening the devices (`acked`) and this is not the final
 *  check, wait once more; otherwise give the start up. */
export function startVerdict(realAudio: boolean, acked: boolean, final: boolean): 'start' | 'wait' | 'abort' {
  if (realAudio) return 'start'
  return acked && !final ? 'wait' : 'abort'
}

/** A recording that ends without ever having started: its capture never confirmed the start, and not
 *  one byte of audio reached either file (closed now, none of them failed). Nothing to keep, so its
 *  folder goes instead of showing up as an empty meeting with a made-up length. A confirmed recording
 *  is always kept, even an empty one: its 'not recorded' marks are the evidence. */
export function unusedStart(o: {
  confirmed: boolean
  bytes: Record<RecorderTrack, number>
  writeFailed: boolean
}): boolean {
  return !o.confirmed && !o.writeFailed && o.bytes.mic === 0 && o.bytes.system === 0
}

export class TrackWatch {
  private tracks: Record<RecorderTrack, WatchedTrack> = { mic: 'pending', system: 'pending' }
  /** Warnings show only once the recording is confirmed (a failed start shows its own error). */
  private armed = false
  private lastT: number | null = null
  private micFlatSince: number | null = null
  /** A flat-mic warning was up and has cleared: the next one needs MIC_FLAT_AGAIN_MS. */
  private micFlatAgain = false
  private micRecent: number[] = []
  private talkUntil = Number.NEGATIVE_INFINITY
  private sysFlatSince: number | null = null
  private sysTalkMs = 0
  private sysFlat = false
  private outputSplit = false
  private allOutputsFallback = false
  private writeFailed = false
  private reported = new Set<TrackWarningKind>()
  private notified = new Set<TrackWarningKind>()

  /** A track report: how it started, or that its device went away ('ended'). */
  setTrack(track: RecorderTrack, state: WatchedTrack): void {
    this.tracks[track] = state
    if (isReal(state)) return
    // A dead track is reported as failed; its silence says nothing more.
    if (track === 'mic') {
      this.micFlatSince = null
      this.micRecent = []
      this.talkUntil = Number.NEGATIVE_INFINITY
    } else {
      this.sysFlatSince = null
      this.sysTalkMs = 0
      this.sysFlat = false
    }
  }

  track(track: RecorderTrack): WatchedTrack {
    return this.tracks[track]
  }

  /** The recording is confirmed: warnings may show from now on. */
  arm(): void {
    this.armed = true
  }

  /** Whether calls may play on another output device than the recorded one (the capture compares the
   *  Windows default and default communications outputs, at the start and on each device change). */
  setOutputSplit(split: boolean): void {
    this.outputSplit = split
  }

  /** Whether the system track records only the default output although all output devices were
   *  asked for (the capture reports it with each system track it opens). */
  setAllOutputsFallback(fallback: boolean): void {
    this.allOutputsFallback = fallback
  }

  /** A track's file can no longer be written (the writer drops all later audio): warned about until
   *  Stop. A device re-open does not clear it. */
  setWriteFailed(): void {
    this.writeFailed = true
  }

  /** The mic has been flat long enough for its warning. */
  private micFlatUp(): boolean {
    return (
      isReal(this.tracks.mic) &&
      this.micFlatSince !== null &&
      this.lastT !== null &&
      this.lastT - this.micFlatSince >= (this.micFlatAgain ? MIC_FLAT_AGAIN_MS : MIC_FLAT_MS)
    )
  }

  /** One level event (levels on the min(1, RMS * 3) scale; NaN = unknown, skipped). */
  level(now: number, mic: number, system: number): void {
    if (!Number.isFinite(now)) return
    const micFlatWasUp = this.armed && this.micFlatUp() // as shown before this event
    let dt = this.lastT === null ? 0 : now - this.lastT
    this.lastT = now
    if (dt < 0 || dt > MAX_GAP_MS) {
      // Shift the open stretches by the gap: the time before it still counts, the gap does not.
      if (this.micFlatSince !== null) this.micFlatSince += dt
      if (this.sysFlatSince !== null) this.sysFlatSince += dt
      if (this.talkUntil > Number.NEGATIVE_INFINITY) this.talkUntil += dt
      dt = 0
    }

    const micReal = isReal(this.tracks.mic)
    if (micReal && Number.isFinite(mic)) {
      if (mic < FLAT_LEVEL) {
        this.micFlatSince ??= now
      } else {
        if (micFlatWasUp) this.micFlatAgain = true
        this.micFlatSince = null
      }
      this.micRecent.push(mic)
      if (this.micRecent.length > TALK_WINDOW) this.micRecent.shift()
      const floor = Math.max(Math.min(...this.micRecent), FLAT_LEVEL)
      if (mic >= SPEECH_LEVEL && mic >= TALK_RATIO * floor) this.talkUntil = now + TALK_HOLD_MS
    }
    const talking = micReal && now < this.talkUntil

    if (isReal(this.tracks.system) && Number.isFinite(system)) {
      if (system < FLAT_LEVEL) {
        if (this.sysFlatSince === null) {
          this.sysFlatSince = now
          this.sysTalkMs = 0
        } else if (talking) {
          this.sysTalkMs += dt
        }
        const flatMs = now - this.sysFlatSince
        // Once up, it stays up until the meeting audio comes back.
        if (
          flatMs >= SYSTEM_FLAT_MS ||
          (flatMs >= SYSTEM_FLAT_TALK_MS && this.sysTalkMs >= TALK_SHARE * flatMs)
        ) {
          this.sysFlat = true
        }
      } else {
        this.sysFlatSince = null
        this.sysTalkMs = 0
        this.sysFlat = false
      }
    }
  }

  /** The warnings that are up now, in a stable order. */
  active(): TrackWarningKind[] {
    if (!this.armed) return []
    const out: TrackWarningKind[] = []
    const { mic, system } = this.tracks
    if (this.writeFailed) out.push('writeFailed')
    if (mic === 'failed' || mic === 'ended') out.push('micFailed')
    if (system === 'failed' || system === 'ended') out.push('systemFailed')
    if (mic === 'fallback') out.push('micFallback')
    if (this.micFlatUp()) out.push('micFlat')
    if (isReal(system) && this.sysFlat) out.push('systemFlat')
    if (this.outputSplit) out.push('outputSplit')
    if (this.allOutputsFallback && isReal(system)) out.push('allOutputsFallback')
    return out
  }

  /** What changed since the last call. */
  diff(): WatchDiff {
    const now = this.active()
    const raised = now.filter((k) => !this.reported.has(k))
    const cleared = [...this.reported].filter((k) => !now.includes(k))
    const notify = raised.filter((k) => !this.notified.has(k))
    for (const k of notify) this.notified.add(k)
    this.reported = new Set(now)
    return { raised, cleared, notify }
  }
}
