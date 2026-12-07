import type { MeetingAudio, RecorderTrack, TrackHealthStatus } from '@shared/types'
import { formatDuration, formatTimeRanges } from './format'

export interface TrackBadge {
  track: RecorderTrack
  /** i18n key of the badge text. */
  labelKey: string
  /** Variables of the badge text, if any. */
  labelVars?: Record<string, string | number>
  /** i18n key of the explanation in the tooltip, if any. */
  tipKey: string | null
  /** Variables of the explanation, if any. */
  tipVars?: Record<string, string | number>
  /** 'warn': the track is missing; 'note': a softer note (recorded from the default mic, or the
   *  device went away during the recording). */
  tone: 'warn' | 'note'
  /** Device and error from meeting.json, for the tooltip (plain text, not translated); for breaks in
   *  the track, their times first. */
  detail: string
}

const MISSING: ReadonlySet<TrackHealthStatus> = new Set(['silent', 'empty', 'failed'])

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

/** The well-formed [start, end] pairs of a gaps field. */
function gapRanges(v: unknown): [number, number][] {
  if (!Array.isArray(v)) return []
  return v.filter(
    (g): g is [number, number] =>
      Array.isArray(g) &&
      g.length === 2 &&
      typeof g[0] === 'number' &&
      typeof g[1] === 'number' &&
      Number.isFinite(g[0]) &&
      Number.isFinite(g[1]) &&
      g[0] >= 0 &&
      g[1] > g[0]
  )
}

/** Badges for a recording's track health (meeting.json audio.tracks). Nothing for an older recording
 *  without it, or for healthy tracks. Tolerates hand-edited or malformed files. */
export function trackBadges(tracks: MeetingAudio['tracks'] | undefined): TrackBadge[] {
  if (!tracks || typeof tracks !== 'object') return []
  const out: TrackBadge[] = []
  for (const track of ['mic', 'system'] as const) {
    const health = (tracks as Record<string, unknown>)[track]
    if (!health || typeof health !== 'object') continue
    const { status, device, error, endedAtSec, gaps, writeError } = health as {
      status?: unknown
      device?: unknown
      error?: unknown
      endedAtSec?: unknown
      gaps?: unknown
      writeError?: unknown
    }
    const detail = [str(device), str(error), str(writeError)].filter(Boolean).join(': ')
    const breaks = gapRanges(gaps)
    if (typeof status === 'string' && MISSING.has(status as TrackHealthStatus)) {
      out.push({
        track,
        labelKey: track === 'mic' ? 'track.micMissing' : 'track.systemMissing',
        tipKey: `track.${status}Tip`,
        tone: 'warn',
        detail
      })
    } else if (
      (status === 'ok' || status === 'fallback') &&
      typeof endedAtSec === 'number' &&
      Number.isFinite(endedAtSec) &&
      endedAtSec >= 0
    ) {
      // Recorded until the device went away, silence after that; or until the file could not be
      // written further (a full disk), nothing after that. Both, when the file stopped while the
      // device was gone and it came back only after that: the last break runs to the cut, and the
      // real audio ends where that break starts.
      const last = breaks[breaks.length - 1]
      const goneAt =
        str(writeError) && last && last[0] < endedAtSec && last[1] >= endedAtSec ? last[0] : null
      if (goneAt === 0) {
        // No device before the cut at all: the track holds only silence.
        out.push({
          track,
          labelKey: track === 'mic' ? 'track.micMissing' : 'track.systemMissing',
          tipKey: 'track.noDeviceWriteFailedTip',
          tipVars: { time: formatDuration(endedAtSec) },
          tone: 'warn',
          detail
        })
      } else {
        out.push({
          track,
          labelKey: track === 'mic' ? 'track.micEnded' : 'track.systemEnded',
          labelVars: { time: formatDuration(goneAt ?? endedAtSec) },
          tipKey:
            goneAt !== null ? 'track.endedWriteFailedTip' : str(writeError) ? 'track.writeFailedTip' : 'track.endedTip',
          ...(goneAt !== null ? { tipVars: { time: formatDuration(endedAtSec) } } : {}),
          tone: 'note',
          detail
        })
      }
    } else if ((status === 'ok' || status === 'fallback') && breaks.length > 0) {
      // Silence while the device was gone, recorded again after each break.
      out.push({
        track,
        labelKey: track === 'mic' ? 'track.micGaps' : 'track.systemGaps',
        tipKey: 'track.gapsTip',
        tone: 'note',
        detail: `${formatTimeRanges(breaks)}${detail ? ` (${detail})` : ''}`
      })
    } else if (status === 'fallback' && track === 'mic') {
      out.push({ track, labelKey: 'track.micFallback', tipKey: 'track.fallbackTip', tone: 'note', detail })
    }
  }
  return out
}

/** The tooltip of a badge: its explanation, with its variables filled in, then its detail. */
export function badgeTip(b: TrackBadge, t: (key: string, vars?: Record<string, string | number>) => string): string {
  return [b.tipKey ? t(b.tipKey, b.tipVars) : '', b.detail].filter(Boolean).join(' ')
}
