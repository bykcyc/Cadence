import { ipcMain } from 'electron'
import { basename, join } from 'node:path'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, rm, readdir, statfs } from 'node:fs/promises'
import { IPC } from '@shared/ipc'
import { DEVICE_LIST_TIMEOUT_MS, DEVICE_OPEN_TIMEOUT_MS, FLAT_LEVEL } from '@shared/capture-alerts'
import type {
  AppSettings,
  AudioFormat,
  CaptureAlert,
  Meeting,
  MeetingAudio,
  OutputSplit,
  RecorderEvent,
  RecorderStartConfig,
  RecorderTrack,
  TrackHealth,
  TrackWarningKind
} from '@shared/types'
import { recordingStore } from './state'
import { getMainWindow, onRendererGone } from './windows'
import { getSettings } from './settings'
import { meetingFolder, defaultMeeting, writeMeeting, getMeeting } from './meetings'
import { WavWriter } from './audio/wav-writer'
import { transcodeToFlac, mixTracks, ffmpegTimeoutMs } from './audio/ffmpeg'
import { broadcast } from './broadcast'
import { runTranscription } from './jobs/transcribe'
import { runNotes } from './jobs/notes'
import { markUnfinished, clearUnfinished, samePath, deleteWavsNamedAsFlac } from './jobs/recover'
import { mt } from './i18n'
import { log } from './logger'
import { TrackWatch, realAudioArrived, startVerdict, unusedStart } from './track-watch'
import { trackHealth, type TrackStart } from './track-health'
import {
  getCaptureAlerts,
  initCaptureAlerts,
  notifyCaptureAlerts,
  setLiveAlerts,
  showStartFailure,
  showTrayLevels
} from './capture-alerts'

interface ActiveSession {
  meetingId: string
  folder: string
  startedAtMs: number
  sampleRate: number
  micWriter: WavWriter
  systemWriter: WavWriter
  ticker: NodeJS.Timeout | null
  /** Fallback for a capture that never confirms its start (see startRecording). */
  startTimeout: NodeJS.Timeout | null
  finalizeTimeout: NodeJS.Timeout | null
  finalizing: boolean
  /** The capture confirmed the start (the status went to 'recording'). One that ends before that
   *  with no audio at all is not kept (see unusedStart). */
  confirmed: boolean
  /** Highest live level (0..1) seen per track. 0 for a whole recording = a silent (empty) track. */
  peak: Record<RecorderTrack, number>
  /** Mute/unmute notices logged per track: capped, so a flapping device can't flood main.log. */
  muteNotices: Record<RecorderTrack, number>
}

const MAX_MUTE_NOTICES = 5

let session: ActiveSession | null = null

/** A start that is still preparing its folder and files, so it has no session yet. A Stop in that
 *  window (the tray offers Stop while starting, the window's button after a few seconds) marks it
 *  cancelled, and the start then cleans up instead of recording anyway. */
let preparing: { cancelled: boolean; folder: string } | null = null

/** The app is quitting (saveRecordingForQuit ran): no new start, no automatic processing. */
let quitting = false

let rendererReady = false
const readyWaiters: Array<() => void> = []

function markRendererReady(): void {
  rendererReady = true
  while (readyWaiters.length) readyWaiters.shift()?.()
}

/** Resolve once the capture bridge has registered (or after a fallback timeout). */
function waitForRendererReady(timeoutMs = 8000): Promise<void> {
  if (rendererReady) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      log('warn', `recorder: capture bridge not ready after ${timeoutMs} ms, sending the start anyway`)
      resolve()
    }, timeoutMs)
    readyWaiters.push(() => {
      clearTimeout(timer)
      resolve()
    })
  })
}

/** Error text for main.log; with `stack`, the stack trace when there is one. */
function errText(e: unknown, stack = false): string {
  if (e instanceof Error) return stack && e.stack ? e.stack : e.message
  return String(e)
}

/** Renderer-supplied text, bounded before it goes into the log. */
function clip(v: unknown, max = 300): string {
  const s = typeof v === 'string' ? v : String(v ?? '')
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

/** "Name: message" of a capture error reported by the renderer, bounded for the log and meeting.json. */
function captureErrorText(err: { name?: unknown; message?: unknown } | undefined): string {
  if (!err) return ''
  return `${clip(err.name, 60) || 'Error'}: ${clip(err.message) || '(no message)'}`
}

function logTrackStatus(e: Extract<RecorderEvent, { type: 'trackStatus' }>): void {
  const track = e.track === 'mic' || e.track === 'system' ? e.track : null
  if (!track) return
  const label = `"${clip(e.label, 120)}"`
  const requested =
    track === 'mic' ? ` (device ${e.requested ? clip(e.requested, 80) : 'default'})` : ''
  // A device that went away, and each re-open, repeat with a flapping device: these lines count as
  // 'tracks' notices (see noticeSuffix). How a track started is always logged.
  const w = currentWatch()
  const repeated = e.status === 'ended' || ((e.status === 'live' || e.status === 'fallback') && e.reopened)
  const suffix = repeated && w ? noticeSuffix(w, 'tracks') : ''
  if (suffix === null) return
  switch (e.status) {
    case 'live':
    case 'fallback': {
      const writer = w ? (track === 'mic' ? w.session.micWriter : w.session.systemWriter) : null
      const fmt = [
        typeof e.sampleRate === 'number' ? `${e.sampleRate} Hz` : '',
        typeof e.channelCount === 'number' ? `${e.channelCount} ch` : '',
        e.muted ? 'MUTED' : '',
        // A device that replaced an earlier one mid-recording (item 1.5); else, after a 'failed'
        // report: the device opened after its wait timed out (silence until now).
        e.reopened
          ? `re-opened${writer ? ` at ${writer.durationSec.toFixed(1)} s` : ''}`
          : w?.trackStart[track]?.status === 'failed'
            ? 'opened late'
            : ''
      ].filter(Boolean)
      const opened = `${label}${fmt.length ? ` (${fmt.join(', ')})` : ''}`
      if (e.status === 'live') log('info', `recorder: ${track} track ${opened}${suffix}`)
      else {
        log(
          'warn',
          `recorder: ${track}: the selected device${requested} did not open (${captureErrorText(e.error)}), ` +
            `recording the default device ${opened} instead${suffix}`
        )
      }
      break
    }
    case 'failed':
      log('error', `recorder: ${track} capture failed${requested}: ${captureErrorText(e.error)}`)
      break
    case 'ended':
      log('warn', `recorder: ${track} track ${label} ended during the recording (device gone?)${suffix}`)
      break
    case 'muted':
    case 'unmuted': {
      if (!session) return
      const n = ++session.muteNotices[track]
      if (n > MAX_MUTE_NOTICES) return
      log(
        e.status === 'muted' ? 'warn' : 'info',
        `recorder: ${track} track ${label} ${e.status}${n === MAX_MUTE_NOTICES ? ' (further mute changes not logged)' : ''}`
      )
      break
    }
  }
}

// ---- Track watch: how each track started, whether real audio arrives, live warnings ----

/** What a recording knows about its capture tracks. Kept beside its session (the start and finalize
 *  code own the session object), bound to it by identity. */
interface CaptureWatch {
  session: ActiveSession
  /** The capture answered the start command: it is alive and opening the devices. */
  acked: boolean
  /** Latest start report per track: live, fallback (default mic) or failed (zero-filled). */
  trackStart: Partial<Record<RecorderTrack, TrackStart>>
  /** Device label per track (an 'ended' report keeps it). */
  labels: Partial<Record<RecorderTrack, string>>
  /** Audio bytes received per track, zero-filled ones included. */
  chunkBytes: Record<RecorderTrack, number>
  /** Where in each track its device went away ('ended'), in seconds of audio written. */
  endedAtSec: Partial<Record<RecorderTrack, number>>
  /** Breaks in each track after which a device was recorded again, [from, to] in seconds of audio
   *  written (only those longer than MIN_GAP_SEC). */
  gaps: Partial<Record<RecorderTrack, Array<[number, number]>>>
  detector: TrackWatch
  /** Changes logged so far per warning kind: capped per kind, so a flapping warning can't flood
   *  main.log nor use up the log lines of the others. */
  warningLogs: Partial<Record<TrackWarningKind, number>>
  /** Tray tooltip levels: when they were last shown, and the loudest levels since. */
  trayAt: number
  trayMax: Record<RecorderTrack, number>
  /** The Windows default communications output differs from the recorded default output (item 1.5):
   *  the two device names, for the banner. */
  outputSplit: OutputSplit | null
  /** The split was there at the start: only then is it notified. */
  splitAtStart: boolean
  /** A track whose device went away waits here for its re-open before it is warned about. */
  endedHold: Partial<Record<RecorderTrack, NodeJS.Timeout>>
  /** Windows moved the default output and the capture could not follow it: the system track still
   *  records the earlier device. Warned about (systemFailed) until a re-open works or sound comes. */
  systemStale: boolean
  /** Device notices per kind (see noticeSuffix), and when the watch began (performance.now()). */
  notices: Partial<Record<NoticeKind, NoticeCount>>
  since: number
}

let watch: CaptureWatch | null = null

/** The capture's device notices (item 1.5). Each kind logs a burst of up to MAX_NOTICES[kind], then
 *  NOTICES_PER_MIN more for each minute of the recording: a device change every few minutes is logged
 *  in full however long the meeting, and a flapping device cannot flood main.log. What is left out is
 *  counted, in the next line of its kind and in all at Stop. */
type NoticeKind = 'devices' | 'reopen' | 'tracks' | 'outputSplit' | 'audioContext'
const MAX_NOTICES: Record<NoticeKind, number> = {
  devices: 40,
  reopen: 40,
  tracks: 40,
  outputSplit: 10,
  audioContext: 10
}
const NOTICES_PER_MIN = 1

interface NoticeCount {
  logged: number
  /** Left out since the last one logged, and in all. */
  skipped: number
  skippedTotal: number
}

/** A track whose device went away is re-opened by the capture at once (rate-limited to one re-open
 *  per 5 s, and a device can take seconds to open). Its warning waits this long for that, so a switch
 *  that recovers by itself does not flash 'not recorded' with a notification. A re-open that failed
 *  for good (no retry left) warns at once. */
const ENDED_GRACE_MS = 8_000
/** A break in a track (no device) at least this long is listed in meeting.json (tracks.*.gaps) once a
 *  device is recorded again. A shorter one is a switch that recovered within the warning's grace. */
const MIN_GAP_SEC = ENDED_GRACE_MS / 1000

/** Without a 'started' confirmation, the start is checked after this long... */
const START_CONFIRM_MS = 4_000
/** ...and, while the capture says it is still opening the devices (a Bluetooth headset can take
 *  seconds), once more after this long in all: the capture reads the device list and opens the mic,
 *  then does the same for the system audio (up to DEVICE_LIST_TIMEOUT_MS and DEVICE_OPEN_TIMEOUT_MS
 *  each time), then sets up its audio graph. */
const START_GRACE_MS = 2 * (DEVICE_LIST_TIMEOUT_MS + DEVICE_OPEN_TIMEOUT_MS) + 5_000
const MAX_WARNING_LOGS = 10
/** The tray tooltip shows the levels at most this often. */
const TRAY_LEVELS_MS = 1_000

const WARNING_LOG_TEXT: Record<TrackWarningKind, string> = {
  micFailed: 'the mic is not recorded',
  systemFailed: 'the meeting audio is not recorded',
  micFallback: 'recording the default mic instead of the selected one',
  micFlat: 'no sound from the mic for a while',
  systemFlat: 'no meeting audio for a long time',
  outputSplit: 'calls may play on another output device than the recorded one',
  writeFailed: 'the audio is no longer being saved'
}

function beginWatch(s: ActiveSession): void {
  watch = {
    session: s,
    acked: false,
    trackStart: {},
    labels: {},
    chunkBytes: { mic: 0, system: 0 },
    endedAtSec: {},
    gaps: {},
    detector: new TrackWatch(),
    warningLogs: {},
    trayAt: 0,
    trayMax: { mic: 0, system: 0 },
    outputSplit: null,
    splitAtStart: false,
    endedHold: {},
    systemStale: false,
    notices: {},
    since: performance.now()
  }
  // A file that failed before the capture started (its header could not be written) is warned about
  // like one that fails later (see onWriteFail in startRecording).
  if (s.micWriter.writeError || s.systemWriter.writeError) watch.detector.setWriteFailed()
}

/** The watch of session `s`, if it has one. */
function watchOf(s: ActiveSession | null): CaptureWatch | null {
  return s && watch && watch.session === s ? watch : null
}

/** The watch of the live session, if any. */
function currentWatch(): CaptureWatch | null {
  return watchOf(session)
}

/** The recording of `w` is starting or running: not stopping, not being saved. Only then do warnings
 *  change, so none comes up (or is notified) after Stop. */
function watchIsLive(w: CaptureWatch): boolean {
  const status = recordingStore.get().status
  return !w.session.finalizing && (status === 'starting' || status === 'recording')
}

/** A track that really opened (not zero-filled) has delivered audio. */
function watchHasRealAudio(w: CaptureWatch): boolean {
  return realAudioArrived({
    mic: { status: w.trackStart.mic?.status, bytes: w.chunkBytes.mic },
    system: { status: w.trackStart.system?.status, bytes: w.chunkBytes.system }
  })
}

/** "mic live, 96000 bytes; system failed, 0 bytes": what the watch knows, for the log. */
function watchSummary(w: CaptureWatch | null): string {
  return (['mic', 'system'] as const)
    .map((t) => `${t} ${w?.trackStart[t]?.status ?? 'no report'}, ${w?.chunkBytes[t] ?? 0} bytes`)
    .join('; ')
}

function noteTrackStatus(e: Extract<RecorderEvent, { type: 'trackStatus' }>): void {
  const w = currentWatch()
  const track = e.track === 'mic' || e.track === 'system' ? e.track : null
  if (!w || !track) return
  if (e.status === 'live' || e.status === 'fallback' || e.status === 'failed') {
    const before = w.trackStart[track]
    const device = clip(e.label, 120)
    if (device) w.labels[track] = device
    w.trackStart[track] = {
      status: e.status,
      ...(device ? { device } : {}),
      ...(e.error ? { error: captureErrorText(e.error) } : {})
    }
    if (e.status !== 'failed') {
      // A device feeds the track again: one that replaced a device that went away (a re-open), or
      // one that opened after the track had started as silence. The track no longer ends where the
      // earlier device went away; a break longer than a quick switch is kept for meeting.json.
      const writer = track === 'mic' ? w.session.micWriter : w.session.systemWriter
      const lostAt = w.endedAtSec[track] ?? (before?.status === 'failed' ? 0 : undefined)
      if (lostAt !== undefined) noteGap(w, track, lostAt, writer.durationSec)
      dropEndedHold(w, track)
      delete w.endedAtSec[track]
      if (track === 'system') w.systemStale = false
    }
    w.detector.setTrack(track, e.status)
  } else if (e.status === 'ended') {
    // The track holds silence from here on, unless it is re-opened: meeting.json says where
    // (audio.tracks.*.endedAtSec). The capture re-opens it at once; the warning waits for that.
    const writer = track === 'mic' ? w.session.micWriter : w.session.systemWriter
    w.endedAtSec[track] ??= writer.durationSec
    holdEnded(w, track)
    return
  } else {
    return
  }
  publishWatch()
}

/** A break in a track from `from` to `to` seconds, after which a device feeds it again: listed in
 *  meeting.json when it lasted at least MIN_GAP_SEC. */
function noteGap(w: CaptureWatch, track: RecorderTrack, from: number, to: number): void {
  if (!(to - from >= MIN_GAP_SEC)) return
  ;(w.gaps[track] ??= []).push([from, to])
}

/** Warn about a track whose device went away only if it is not re-opened within ENDED_GRACE_MS. */
function holdEnded(w: CaptureWatch, track: RecorderTrack): void {
  if (w.endedHold[track]) return // the first loss sets the deadline
  w.endedHold[track] = setTimeout(() => {
    delete w.endedHold[track]
    if (currentWatch() !== w) return
    w.detector.setTrack(track, 'ended')
    publishWatch()
  }, ENDED_GRACE_MS)
}

/** The track was re-opened: no warning for the earlier loss. */
function dropEndedHold(w: CaptureWatch, track: RecorderTrack): void {
  const timer = w.endedHold[track]
  if (timer) clearTimeout(timer)
  delete w.endedHold[track]
}

/** The re-open of a track whose device went away failed for good: warn now. */
function releaseEndedHold(w: CaptureWatch, track: RecorderTrack): void {
  if (!w.endedHold[track]) return
  dropEndedHold(w, track)
  w.detector.setTrack(track, 'ended')
  publishWatch()
}

/** The suffix for one more notice of `kind` in main.log ('', or how many were left out before it), or
 *  null when it is left out: past the burst, a kind gets NOTICES_PER_MIN more per minute. */
function noticeSuffix(w: CaptureWatch, kind: NoticeKind): string | null {
  const c = (w.notices[kind] ??= { logged: 0, skipped: 0, skippedTotal: 0 })
  const minutes = Math.max(0, performance.now() - w.since) / 60_000
  if (c.logged >= MAX_NOTICES[kind] + Math.floor(minutes * NOTICES_PER_MIN)) {
    c.skipped++
    c.skippedTotal++
    return null
  }
  c.logged++
  const suffix = c.skipped > 0 ? ` (${c.skipped} earlier ${kind} notices not logged)` : ''
  c.skipped = 0
  return suffix
}

/** How many device notices this recording left out of main.log, for the line at Stop ('' if none). */
function skippedNotices(w: CaptureWatch): string {
  return (Object.keys(w.notices) as NoticeKind[])
    .map((kind) => [kind, w.notices[kind]?.skippedTotal ?? 0] as const)
    .filter(([, n]) => n > 0)
    .map(([kind, n]) => `${kind} ${n}`)
    .join(', ')
}

/** The audio devices at the start, or a change in them (item 1.5). */
function logDevices(e: Extract<RecorderEvent, { type: 'devices' }>): void {
  const w = currentWatch()
  const suffix = w ? noticeSuffix(w, 'devices') : null
  if (suffix === null) return
  log('info', `recorder: audio devices${e.atStart ? '' : ' changed'}: ${clip(e.summary, 1000)}${suffix}`)
}

/** A track is being re-opened, or that failed (item 1.5). A success arrives as a trackStatus. */
function noteReopen(e: Extract<RecorderEvent, { type: 'reopen' }>): void {
  const w = currentWatch()
  const track = e.track === 'mic' || e.track === 'system' ? e.track : null
  if (!w || !track) return
  const suffix = noticeSuffix(w, 'reopen')
  if (e.phase === 'begin') {
    if (suffix === null) return
    const writer = track === 'mic' ? w.session.micWriter : w.session.systemWriter
    const from = e.from ? ` (was "${clip(e.from, 120)}")` : ''
    log(
      'warn',
      `recorder: re-opening the ${track} track at ${writer.durationSec.toFixed(1)} s: ${clip(e.reason, 400)}${from}${suffix}`
    )
  } else if (e.phase === 'failed') {
    if (suffix !== null) {
      const keeps = !e.final
        ? 'trying again shortly'
        : e.keeps === 'device'
          ? 'it still records the earlier device'
          : 'it records silence until a device change'
      log('error', `recorder: could not re-open the ${track} track (${captureErrorText(e.error)}); ${keeps}${suffix}`)
    }
    // An attempt can fail while the device is still settling, and its retry may work: warn only once
    // the capture has given up. A track whose device went away is then warned about at once (if its
    // grace has not run out yet); the system audio, when Windows moved the default output and the
    // loopback still records the earlier device, where the meeting audio no longer plays.
    if (!e.final) return
    if (w.endedHold[track]) releaseEndedHold(w, track)
    else if (track === 'system' && e.keeps === 'device' && !w.systemStale) {
      w.systemStale = true
      w.detector.setTrack('system', 'ended')
      publishWatch()
    }
  }
}

/** Whether calls may play on another output than the recorded one (item 1.5): banner while it lasts,
 *  a notification only when found at the start. */
function noteOutputSplit(e: Extract<RecorderEvent, { type: 'outputSplit' }>): void {
  const w = currentWatch()
  if (!w) return
  const split: OutputSplit | null =
    e.split && typeof e.split === 'object'
      ? { call: clip(e.split.call, 120), recorded: clip(e.split.recorded, 120) }
      : null
  if (split && e.atStart) w.splitAtStart = true
  w.outputSplit = split
  w.detector.setOutputSplit(!!split)
  const suffix = noticeSuffix(w, 'outputSplit')
  if (suffix !== null) {
    log(
      split ? 'warn' : 'info',
      split
        ? `recorder: the Windows default communications output "${split.call}" is not the default output ` +
            `"${split.recorded}", which is recorded: a call that plays there is not recorded${suffix}`
        : `recorder: the Windows default and default communications outputs are the same device again${suffix}`
    )
  }
  publishWatch(true) // the device names can change while the warning stays up
}

/** The capture's AudioContext stopped rendering, runs again, or could not be resumed (item 1.5). */
function logAudioContext(e: Extract<RecorderEvent, { type: 'audioContext' }>): void {
  const w = currentWatch()
  const suffix = w ? noticeSuffix(w, 'audioContext') : null
  if (suffix === null) return
  const state = clip(e.state, 20)
  if (e.error) {
    log('error', `recorder: could not resume the capture's audio context (${state}): ${captureErrorText(e.error)}${suffix}`)
  } else if (state === 'running') {
    log('info', `recorder: the capture's audio context runs again${suffix}`)
  } else {
    log('warn', `recorder: the capture's audio context is ${state}, nothing is recorded until it resumes${suffix}`)
  }
}

/** Banner detail of a warning: the device label, and for a fallback or failure, the error. */
function warningDetail(w: CaptureWatch, kind: TrackWarningKind): string | undefined {
  if (kind === 'writeFailed') {
    // The file error(s), e.g. "ENOSPC: no space left on device, write".
    const errors = [w.session.micWriter, w.session.systemWriter]
      .map((writer) => clip(writer.writeError?.message ?? '', 200))
      .filter(Boolean)
    return [...new Set(errors)].join(' · ') || undefined
  }
  const track: RecorderTrack = kind.startsWith('mic') ? 'mic' : 'system'
  const label = w.labels[track]
  const error = w.trackStart[track]?.error
  if (kind === 'micFallback') return [label, error].filter(Boolean).join(' · ') || undefined
  if (kind === 'micFailed' || kind === 'systemFailed') {
    return (w.trackStart[track]?.status === 'failed' ? error : label) || undefined
  }
  return label || undefined
}

function logWarning(w: CaptureWatch, kind: TrackWarningKind, level: 'info' | 'warn', text: string): void {
  const n = (w.warningLogs[kind] ?? 0) + 1
  if (n > MAX_WARNING_LOGS) return
  w.warningLogs[kind] = n
  log(level, `${text}${n === MAX_WARNING_LOGS ? ` (further ${kind} changes not logged)` : ''}`)
}

/** Push the watch's warnings to the banner after any change (`force`: also when only an alert's
 *  details changed), log them, and notify each new kind once per recording (kinds raised together
 *  share one notification). */
function publishWatch(force = false): void {
  const w = currentWatch()
  if (!w || !watchIsLive(w)) return
  const d = w.detector.diff()
  if (!force && d.raised.length === 0 && d.cleared.length === 0) return
  const alerts: CaptureAlert[] = w.detector.active().map((kind) => {
    const id = `${w.session.meetingId}:${kind}`
    if (kind === 'outputSplit') return { id, kind, ...(w.outputSplit ? { split: w.outputSplit } : {}) }
    const detail = warningDetail(w, kind)
    return { id, kind, ...(detail ? { detail } : {}) }
  })
  // The output split is logged with the device names when the capture reports it.
  for (const kind of d.raised) {
    if (kind === 'outputSplit') continue
    const detail = alerts.find((a) => a.kind === kind)?.detail
    logWarning(w, kind, 'warn', `recorder: warning ${kind}: ${WARNING_LOG_TEXT[kind]}${detail ? ` (${detail})` : ''}`)
  }
  for (const kind of d.cleared) {
    if (kind !== 'outputSplit') logWarning(w, kind, 'info', `recorder: warning ${kind} is over`)
  }
  setLiveAlerts(alerts)
  // Calls that may play elsewhere are notified only when found at the start; a change during the
  // recording (the user just switched devices) shows the banner only. A file that can no longer be
  // written has its own notification already (onWriteFail).
  const notify = new Set<string>(
    d.notify.filter((k) => k !== 'writeFailed' && (k !== 'outputSplit' || w.splitAtStart))
  )
  notifyCaptureAlerts(alerts.filter((a) => notify.has(a.kind)))
}

/** Level event: feed the watch, and show the loudest levels of the last second in the tray tooltip. */
function watchLevels(mic: number, system: number): void {
  const w = currentWatch()
  if (!w || !watchIsLive(w)) return
  if (w.systemStale && Number.isFinite(system) && system >= FLAT_LEVEL) {
    // Sound on the earlier output after all (the call plays there, or it is the default again):
    // the meeting audio is recorded.
    w.systemStale = false
    w.detector.setTrack('system', w.trackStart.system?.status ?? 'live')
  }
  const now = performance.now() // monotonic: a clock change must not stretch or end a silence
  w.detector.level(now, mic, system)
  publishWatch()
  if (Number.isFinite(mic)) w.trayMax.mic = Math.max(w.trayMax.mic, mic)
  if (Number.isFinite(system)) w.trayMax.system = Math.max(w.trayMax.system, system)
  if (now - w.trayAt >= TRAY_LEVELS_MS) {
    showTrayLevels(w.trayMax.mic, w.trayMax.system)
    w.trayAt = now
    w.trayMax = { mic: 0, system: 0 }
  }
}

/** The start of `s` was not confirmed in time: count it as started only if a real (not zero-filled)
 *  track delivers audio. While the capture says it is still opening the devices, check once more
 *  later; otherwise the start failed. The timer lives in s.startTimeout, so it dies with its session. */
function checkStart(s: ActiveSession, final: boolean): void {
  if (session !== s || s.finalizing || recordingStore.get().status !== 'starting') return
  const w = watchOf(s)
  const verdict = startVerdict(!!w && watchHasRealAudio(w), !!w?.acked, final)
  if (verdict === 'start') {
    log('warn', `recorder: capture did not confirm the start, but audio is arriving (${watchSummary(w)})`)
    onStarted(s)
    return
  }
  if (verdict === 'wait') {
    log(
      'warn',
      `recorder: capture is still opening the devices after ${START_CONFIRM_MS / 1000} s ` +
        `(${watchSummary(w)}), waiting up to ${START_GRACE_MS / 1000} s`
    )
    s.startTimeout = setTimeout(() => {
      s.startTimeout = null
      checkStart(s, true)
    }, START_GRACE_MS - START_CONFIRM_MS)
    return
  }
  abortStart(
    s,
    final
      ? `no audio from a working track within ${START_GRACE_MS / 1000} s`
      : `the capture did not answer the start within ${START_CONFIRM_MS / 1000} s`,
    w?.acked ? mt('error.noAudio') : mt('error.captureNoAnswer')
  )
}

/** A start that delivered no real audio: log it, tell the user, stop the capture and end the
 *  session, as for a capture 'error' (with no audio at all, its folder is removed: see unusedStart).
 *  Showing "recording" while nothing is captured is what this prevents. */
function abortStart(s: ActiveSession, why: string, reason: string): void {
  log('error', `recorder: ${why} (${watchSummary(watchOf(s))}); the recording did not start`)
  showStartFailure(s.meetingId, reason)
  recorderWebContents()?.send(IPC.recorderStop)
  void finalizeSession(s, 'start failed')
}

/** Health of each track for meeting.json (audio.tracks), from what this recording measured, logged.
 *  Worked out once both files are closed (finalizeSession, saveRecordingForQuit), or as they are when
 *  Windows ends the session; it lives only in memory, so whatever writes meeting.json first takes it
 *  along. Never throws. */
function recordedTrackHealth(s: ActiveSession): MeetingAudio['tracks'] {
  try {
    const w = watchOf(s)
    // A file that stopped being written while recording (a full disk, a drive gone) ends where it
    // did: once closed, durationSec is what reached the disk.
    const writeFailed = (writer: WavWriter): { atSec: number; error: string } | undefined => {
      const e = writer.writeError
      return e ? { atSec: writer.durationSec, error: clip(e.message || e.name) } : undefined
    }
    const tracks = {
      mic: trackHealth({
        samples: s.micWriter.bytesWritten / 2, // 16-bit mono
        peak: s.peak.mic,
        start: w?.trackStart.mic ?? null,
        endedAtSec: w?.endedAtSec.mic,
        gaps: w?.gaps.mic,
        writeFailed: writeFailed(s.micWriter)
      }),
      system: trackHealth({
        samples: s.systemWriter.bytesWritten / 2,
        peak: s.peak.system,
        start: w?.trackStart.system ?? null,
        endedAtSec: w?.endedAtSec.system,
        gaps: w?.gaps.system,
        writeFailed: writeFailed(s.systemWriter)
      })
    }
    const text = (h: TrackHealth): string => {
      const gaps = h.gaps ?? []
      const shown = gaps.slice(0, 10).map(([from, to]) => `${from}-${to} s`)
      if (gaps.length > shown.length) shown.push(`${gaps.length - shown.length} more`)
      return [
        h.status,
        shown.length ? `no device ${shown.join(', ')}` : '',
        h.endedAtSec === undefined
          ? ''
          : h.writeError
            ? `file not written past ${h.endedAtSec} s (${h.writeError})`
            : `device gone at ${h.endedAtSec} s`
      ]
        .filter(Boolean)
        .join(', ')
    }
    const fine = tracks.mic.status === 'ok' && tracks.system.status === 'ok'
    const whole = [tracks.mic, tracks.system].every((h) => h.endedAtSec === undefined && !h.gaps)
    log(
      fine && whole ? 'info' : 'warn',
      `recorder: track health: mic ${text(tracks.mic)}, system ${text(tracks.system)}`
    )
    // The device notices that were left out to keep main.log small (see noticeSuffix).
    const skipped = w ? skippedNotices(w) : ''
    if (skipped) log('info', `recorder: device notices left out of main.log: ${skipped}`)
    return tracks
  } catch (e) {
    log('error', 'recorder: could not work out the track health:', errText(e))
    return undefined
  }
}

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

/** Folder id: YYYY-MM-DD_HH-MM-SS in local time. */
function formatTimestampId(d: Date): string {
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_` +
    `${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`
  )
}

function recorderWebContents(): Electron.WebContents | null {
  return getMainWindow()?.webContents ?? null
}

/** What a start creates before its capture runs: the two WAVs, meeting.json and its temp file. */
function isStartFile(name: string): boolean {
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
async function removeUnusedFolder(folder: string): Promise<boolean> {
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

/** Once both files of `s` are closed: removes its folder if the recording never started and captured
 *  nothing (see unusedStart). True when it is gone; false when it is kept, to be saved as usual. */
async function removeIfNothingCaptured(s: ActiveSession): Promise<boolean> {
  const unused = unusedStart({
    confirmed: s.confirmed,
    bytes: { mic: s.micWriter.bytesWritten, system: s.systemWriter.bytesWritten },
    writeFailed: s.micWriter.failed || s.systemWriter.failed
  })
  if (!unused) return false
  if (await removeUnusedFolder(s.folder)) {
    log('info', `recorder: nothing was captured for ${s.meetingId}, its folder is removed`)
    return true
  }
  log('warn', `recorder: nothing was captured for ${s.meetingId}, but its folder stays: saving it`)
  return false
}

/** Below this much free space the disk can fill up within a few hours of recording: the two tracks
 *  take about 0.7 GB per hour at 48 kHz, and the FLAC step needs room on top. */
const LOW_DISK_BYTES = 2 * 1024 ** 3

/** At Start: warns when the records drive is nearly full. The recording starts all the same. */
async function warnIfLowDisk(folder: string, sampleRate: number): Promise<void> {
  try {
    const st = await statfs(folder)
    const free = st.bavail * st.bsize
    if (free >= LOW_DISK_BYTES) return
    const minutes = Math.floor(free / (2 * sampleRate * 2 * 60)) // two 16-bit mono tracks
    log('warn', `recorder: ${(free / 1024 ** 3).toFixed(2)} GB free on the records drive, about ${minutes} min of recording`)
    recordingStore.notice(mt('record.lowDisk', { min: minutes }), 'warning')
  } catch (e) {
    log('warn', 'recorder: could not read the free space of the records drive:', errText(e))
  }
}

export async function startRecording(): Promise<void> {
  const current = recordingStore.get()
  if (quitting) {
    log('info', 'recorder: start ignored, the app is quitting')
    return
  }
  // Right after startup, while recordings left unfinished by an earlier run are repaired (the
  // window and the tray show it, but a Start can still arrive, e.g. from a menu opened before).
  if (current.repairing) {
    log('info', 'recorder: start refused, an unfinished recording is still being repaired')
    recordingStore.notice(mt('record.stillRepairing'))
    return
  }
  if (recordingStore.isActive() || session) {
    // e.g. "stopping": the last recording is still being saved
    log('info', `recorder: start ignored, the recorder is ${current.status}`)
    // Say so: a Start that silently does nothing looks like a broken app.
    if (current.status === 'stopping') recordingStore.notice(mt('record.stillSaving'))
    return
  }

  const wc = recorderWebContents()
  if (!wc) {
    log('warn', 'recorder: no main window to capture in, recording not started')
    recordingStore.set({ status: 'idle' })
    recordingStore.notice(mt('record.captureUnavailable'), 'warning')
    return
  }
  // A crashed page would take the start and record nothing. It is reloaded after a crash; this
  // covers the moment until then, and a reload that was given up (the window then stays blank, and
  // only the tray can tell why Start does nothing).
  if (wc.isCrashed()) {
    log('error', 'recorder: the capture page has crashed, recording not started')
    recordingStore.set({ status: 'idle' })
    recordingStore.notice(mt('record.captureUnavailable'), 'warning')
    return
  }

  recordingStore.set({ status: 'starting', meetingId: null, startedAt: null, durationSec: 0 })

  const settings = getSettings()
  const sampleRate = settings.captureSampleRate
  const now = new Date()
  const meetingId = formatTimestampId(now)
  const folder = meetingFolder(meetingId)
  const micWriter = new WavWriter(join(folder, 'mic.wav'), sampleRate)
  const systemWriter = new WavWriter(join(folder, 'system.wav'), sampleRate)
  // A track that stops being written (disk full, drive gone): tell the user, once for both tracks,
  // and keep the banner up (meters in amber) until Stop. Otherwise the timer and the meters run on
  // over a recording that saves nothing.
  let writeFailShown = false
  const onWriteFail = (): void => {
    const w = currentWatch()
    if (w && w.session.micWriter === micWriter) {
      w.detector.setWriteFailed()
      publishWatch()
    }
    if (writeFailShown) return
    writeFailShown = true
    recordingStore.notice(mt('record.writeFailed'), 'warning')
  }
  micWriter.onFail = onWriteFail
  systemWriter.onFail = onWriteFail
  // Gives up this start before any capture: closes the files and removes the folder (it would show
  // up as an empty 0:00 meeting), then back to idle.
  const abandon = async (): Promise<void> => {
    await micWriter.finalize().catch(() => {})
    await systemWriter.finalize().catch(() => {})
    await removeUnusedFolder(folder)
    recordingStore.set({ status: 'idle', meetingId: null, startedAt: null, durationSec: 0 })
  }
  const prep = { cancelled: false, folder }
  preparing = prep
  try {
    await mkdir(folder, { recursive: true })
    await warnIfLowDisk(folder, sampleRate)
    micWriter.start()
    systemWriter.start()

    const meeting = defaultMeeting(meetingId, now.toISOString())
    meeting.audio = { mic: 'mic.wav', system: 'system.wav', mixed: null, format: 'wav', sampleRate }
    await writeMeeting(meeting)
  } catch (e) {
    // Log it, and don't leave the status at "starting": that blocked every later start.
    log('error', `recorder: could not prepare ${meetingId}:`, errText(e))
    await abandon()
    throw e
  } finally {
    if (preparing === prep) preparing = null
  }
  if (prep.cancelled) {
    log('info', `recorder: ${meetingId} was stopped before its capture started`)
    await abandon()
    return
  }

  const s: ActiveSession = {
    meetingId,
    folder,
    startedAtMs: Date.now(),
    sampleRate,
    micWriter,
    systemWriter,
    ticker: null,
    startTimeout: null,
    finalizeTimeout: null,
    finalizing: false,
    confirmed: false,
    peak: { mic: 0, system: 0 },
    muteNotices: { mic: 0, system: 0 }
  }
  session = s

  // No output device: system audio is the Windows default output, which the capture follows.
  const cfg: RecorderStartConfig = { meetingId, sampleRate, micDeviceId: settings.micDeviceId }
  log(
    'info',
    `recorder: starting ${meetingId} (${sampleRate} Hz, mic device ${settings.micDeviceId ?? 'default'}, ${settings.audioFormat})`
  )
  // Wait for the capture bridge so the start command isn't dropped.
  await waitForRendererReady()
  if (session !== s || s.finalizing) return
  // Stopped (from the tray) while waiting: that stop could not reach the capture, so don't start
  // one that nothing would stop. End the recording now instead (nothing was captured: its folder
  // is removed).
  if (recordingStore.get().status === 'stopping') {
    log('info', `recorder: ${meetingId} was stopped before its capture started`)
    void finalizeSession(s, 'stopped before the capture started')
    return
  }
  beginWatch(s)
  wc.send(IPC.recorderStart, cfg)

  // Safety: if the renderer never confirms 'started', never declare "recording" on a guess: after
  // 4 s, only a real track that delivers audio counts as a start (see checkStart). Like every timer
  // here, it is bound to its own session: one left over from a recording must not act on the next.
  s.startTimeout = setTimeout(() => {
    s.startTimeout = null
    checkStart(s, false)
  }, START_CONFIRM_MS)
}

/** The capture of `s` runs. Only while `s` is still waiting for that: a late confirmation must not
 *  turn "stopping" back into "recording", nor start a ticker for a session being saved. */
function onStarted(s: ActiveSession): void {
  if (session !== s || s.finalizing || recordingStore.get().status !== 'starting') return
  if (s.startTimeout) {
    clearTimeout(s.startTimeout)
    s.startTimeout = null
  }
  log('info', `recorder: recording ${s.meetingId} (${watchSummary(watchOf(s))})`)
  s.confirmed = true
  recordingStore.set({
    status: 'recording',
    meetingId: s.meetingId,
    startedAt: new Date(s.startedAtMs).toISOString(),
    durationSec: 0
  })
  if (!s.ticker) {
    s.ticker = setInterval(() => {
      if (session !== s) return
      recordingStore.set({ durationSec: Math.floor((Date.now() - s.startedAtMs) / 1000) })
    }, 1000)
  }
  // Track warnings show only for a confirmed recording (a failed start shows its own error).
  const w = watchOf(s)
  if (w) {
    w.detector.arm()
    publishWatch()
  }
}

export async function stopRecording(): Promise<void> {
  const s = session
  if (!s) {
    // A start still preparing its folder: it sees this and cancels itself.
    if (preparing) preparing.cancelled = true
    else recordingStore.set({ status: 'idle' })
    return
  }
  // Already being saved (a capture error does that while the status is still "starting"), or
  // already stopping.
  if (s.finalizing || recordingStore.get().status === 'stopping') return
  recordingStore.set({ status: 'stopping' })
  recorderWebContents()?.send(IPC.recorderStop)
  // Safety: finalize even if the renderer never confirms 'stopped'.
  if (s.finalizeTimeout) clearTimeout(s.finalizeTimeout)
  s.finalizeTimeout = setTimeout(() => {
    s.finalizeTimeout = null
    if (session !== s || s.finalizing) return
    log('warn', 'recorder: capture did not confirm the stop within 5 s, finalizing anyway')
    void finalizeSession(s, 'stop not confirmed')
  }, 5000)
}

export async function toggleRecording(): Promise<void> {
  // A start still preparing its folder (a slow disk or share) counts as running: the window's Stop,
  // offered a few seconds into a start, cancels it as the tray's does.
  if (session || preparing) await stopRecording()
  else await startRecording()
}

/** The folder of the recording that is running, starting or being saved now: the startup repair
 *  never touches it. */
export function isRecordingFolder(folder: string): boolean {
  const live = session?.folder ?? preparing?.folder
  return live !== undefined && samePath(live, folder)
}

/** What a quit would cut short now: a recording (also one starting), its saving, or nothing. */
export function recordingInProgress(): 'recording' | 'saving' | null {
  if (session?.finalizing || recordingStore.get().status === 'stopping') return 'saving'
  return session || preparing ? 'recording' : null
}

/** Resolves once `s` is no longer the current session (its finalize released it). */
function released(s: ActiveSession): Promise<void> {
  if (session !== s) return Promise.resolve()
  return new Promise((resolve) => {
    const check = (): void => {
      if (session === s) return
      recordingStore.off('change', check)
      resolve()
    }
    // The finalize sets the status to idle right after it releases the session.
    recordingStore.on('change', check)
  })
}

/**
 * The app is quitting with a recording running or being saved (the user confirmed). Saves what
 * can be saved within seconds: stops the capture, closes both WAVs (their headers get the real
 * sizes) and writes the duration and the track health into meeting.json (a start that has captured
 * nothing yet leaves no folder). The FLAC step is left to the repair at the next start, which finds
 * the folder in the list of unfinished recordings. A finalize already running is waited for: it
 * closes the WAVs and writes the duration and the track health before its slow steps, so a quit
 * that cannot wait for those still leaves them done. The caller limits the whole wait, so a quit can
 * never hang on it.
 */
export async function saveRecordingForQuit(): Promise<void> {
  quitting = true
  if (preparing) preparing.cancelled = true // its start removes the folder it made
  const s = session
  if (!s) return
  if (s.finalizing) {
    log('info', `recorder: quitting while ${s.meetingId} is being saved, waiting for it`)
    await markUnfinished(s.folder)
    await released(s)
    return
  }
  s.finalizing = true // no other finalize from here on; a late 'stopped' or 'error' is ignored
  if (s.ticker) {
    clearInterval(s.ticker)
    s.ticker = null
  }
  if (s.startTimeout) {
    clearTimeout(s.startTimeout)
    s.startTimeout = null
  }
  if (s.finalizeTimeout) {
    clearTimeout(s.finalizeTimeout)
    s.finalizeTimeout = null
  }
  recordingStore.set({ status: 'stopping' })
  recorderWebContents()?.send(IPC.recorderStop)
  log('info', `recorder: quitting during ${s.meetingId}: closing the WAVs, the FLAC step is left to the next start`)
  await Promise.all([s.micWriter.finalize(), s.systemWriter.finalize()])
  // Quit while the start was still waiting for the capture: nothing to keep, as in finalizeSession.
  if (await removeIfNothingCaptured(s)) return
  const tracks = recordedTrackHealth(s)
  const durationSec = Math.max(
    s.micWriter.durationSec,
    s.systemWriter.durationSec,
    Math.floor((Date.now() - s.startedAtMs) / 1000)
  )
  await markUnfinished(s.folder)
  // Audio still names the WAVs, as written at the start.
  const sec = await saveDuration(s, durationSec, tracks)
  log('info', `recorder: ${s.meetingId} saved as WAV before quitting: ${sec} s`)
}

/** Writes the recording's length, and the track health when given, into its meeting.json, re-read
 *  first so that nothing else changes. In the session's own folder, also if the records folder was
 *  changed meanwhile. Returns the seconds written. */
async function saveDuration(
  s: ActiveSession,
  durationSec: number,
  tracks?: MeetingAudio['tracks']
): Promise<number> {
  const meeting =
    (await getMeeting(s.meetingId, s.folder)) ?? defaultMeeting(s.meetingId, new Date(s.startedAtMs).toISOString())
  meeting.durationSec = Math.round(durationSec)
  // The startup repair keeps it, but cannot work it out from the files.
  if (tracks) meeting.audio = { ...meeting.audio, tracks }
  await writeMeeting(meeting, s.folder)
  return meeting.durationSec
}

/**
 * Windows is ending the session (shutdown, restart, sign-out): Electron sends no before-quit then,
 * and the process can be killed at any moment. Writes the WAV sizes reached so far into the
 * headers, then the track health into meeting.json, synchronously. The repair at the next start
 * finishes the recording.
 */
export function patchRecordingOnSessionEnd(): void {
  const s = session
  if (!s || s.finalizing) return
  s.micWriter.patchHeaderSync()
  s.systemWriter.patchHeaderSync()
  saveTrackHealthSync(s, recordedTrackHealth(s))
}

/** The track health into meeting.json at once, synchronously (no asynchronous write may complete
 *  before the process is killed): re-read first, only audio.tracks changes, through a temp file and
 *  a rename. Best-effort. */
function saveTrackHealthSync(s: ActiveSession, tracks: MeetingAudio['tracks']): void {
  if (!tracks) return
  const file = join(s.folder, 'meeting.json')
  const tmp = `${file}.tmp-${process.pid}-session-end`
  try {
    const meeting = JSON.parse(readFileSync(file, 'utf8')) as Meeting
    if (!meeting?.audio || typeof meeting.audio !== 'object') return
    meeting.audio = { ...meeting.audio, tracks }
    writeFileSync(tmp, JSON.stringify(meeting, null, 2), 'utf8')
    renameSync(tmp, file)
  } catch (e) {
    log('warn', `recorder: could not write the track health of ${s.meetingId}:`, errText(e))
    try {
      rmSync(tmp, { force: true })
    } catch {
      // a leftover temp file is harmless
    }
  }
}

/** Both tracks of `s` to FLAC at the same time, each checked against the length of its WAV. True
 *  only if both made it. Otherwise both stay WAV, and a FLAC that was made is removed (the meeting
 *  will not name it). */
async function tracksToFlac(s: ActiveSession, timeoutMs: number): Promise<boolean> {
  const tracks = [
    { name: 'mic', writer: s.micWriter },
    { name: 'system', writer: s.systemWriter }
  ]
  const results = await Promise.allSettled(
    tracks.map((t) =>
      transcodeToFlac(join(s.folder, `${t.name}.wav`), join(s.folder, `${t.name}.flac`), {
        timeoutMs,
        expectSec: t.writer.durationSec
      })
    )
  )
  if (results.every((r) => r.status === 'fulfilled')) return true
  for (const [i, r] of results.entries()) {
    if (r.status === 'rejected') {
      log('error', `recorder: FLAC transcode of ${tracks[i].name} failed, keeping WAV:`, errText(r.reason))
    } else {
      await rm(join(s.folder, `${tracks[i].name}.flac`), { force: true }).catch(() => {})
    }
  }
  return false
}

async function finalizeSession(s: ActiveSession, reason: string): Promise<void> {
  if (session !== s || s.finalizing) return
  s.finalizing = true
  // Shown as being saved (window and tray: "Saving the recording…", no Stop) also when the capture
  // ended the recording itself (crash, capture error): a Stop would do nothing from here on.
  if (recordingStore.get().status !== 'stopping') recordingStore.set({ status: 'stopping' })
  if (s.ticker) {
    clearInterval(s.ticker)
    s.ticker = null
  }
  if (s.startTimeout) {
    clearTimeout(s.startTimeout)
    s.startTimeout = null
  }
  if (s.finalizeTimeout) {
    clearTimeout(s.finalizeTimeout)
    s.finalizeTimeout = null
  }
  const t0 = Date.now()
  log('info', `recorder: finalizing ${s.meetingId} (${reason})`)

  // Each step is logged: a finalize that stalls or fails must be explainable from main.log.
  let settings: AppSettings | null = null
  try {
    // Close both. A writer never rejects: a track that could not be written or closed is marked
    // failed (its WAV keeps what reached the disk), and the other track is still saved.
    await Promise.all([s.micWriter.finalize(), s.systemWriter.finalize()])
    // A track with 0 s of audio, or a peak level of 0 over the whole recording, is an empty track.
    log(
      'info',
      `recorder: WAV closed: mic ${s.micWriter.durationSec.toFixed(1)} s (peak level ${s.peak.mic.toFixed(3)})${s.micWriter.failed ? ' FAILED' : ''}, ` +
        `system ${s.systemWriter.durationSec.toFixed(1)} s (peak level ${s.peak.system.toFixed(3)})${s.systemWriter.failed ? ' FAILED' : ''}`
    )

    // A start that never ran (no answer from the capture, both devices failed, stopped while
    // starting) captured nothing: its folder goes, as for a start cancelled while preparing. Kept as
    // a meeting it would list an empty recording with the seconds the start took as its length.
    if (await removeIfNothingCaptured(s)) {
      await clearUnfinished(s.folder) // a quit meanwhile may have listed it
      return
    }

    // What each track holds (meeting.json audio.tracks): worked out once, now that both files are
    // closed, and written with the length below, so that a quit or a crash during the slow steps
    // keeps it too (the startup repair cannot work it out from the files).
    const tracks = recordedTrackHealth(s)

    const durationSec = Math.max(
      s.micWriter.durationSec,
      s.systemWriter.durationSec,
      Math.floor((Date.now() - s.startedAtMs) / 1000)
    )

    settings = getSettings()

    // Listed as unfinished, then the length written at once: a quit (which waits only 10 s), a crash
    // or a hung encode during the slow steps below still leaves the meeting with its length, and from
    // then on only that list makes the next start finish this folder if this run cannot.
    await markUnfinished(s.folder)
    await saveDuration(s, durationSec, tracks).then(
      (sec) => log('info', `recorder: duration of ${s.meetingId} written: ${sec} s`),
      (err) => log('warn', 'recorder: could not write the duration yet (written with the audio below):', errText(err))
    )

    const micWav = join(s.folder, 'mic.wav')
    const sysWav = join(s.folder, 'system.wav')

    // 1) FLAC (both tracks) and 2) the mix run at the same time, each straight from the WAVs, each
    //    with a time limit: an ffmpeg that hangs is killed (on 11-03 a transcode stalled for good).
    //    Best-effort: a failed FLAC keeps the WAVs, a failed mix saves without one. On success the
    //    WAVs are deleted only once meeting.json names the FLACs (step 3): a quit or a failure in
    //    between must not leave the meeting pointing at deleted files.
    let micFinal = 'mic.wav'
    let systemFinal = 'system.wav'
    let format: AudioFormat = 'wav'
    let mixed: string | null = null
    // A track that could not be written or closed cleanly: its WAV is saved as it is, and the
    // repair at the next start finishes it from what is on disk.
    const clean = !s.micWriter.failed && !s.systemWriter.failed
    if (!clean) {
      log('warn', `recorder: a track of ${s.meetingId} was not saved cleanly, keeping the WAVs for the repair at the next start`)
    } else {
      const wantFlac = settings.audioFormat === 'flac'
      const mixedName = settings.keepMixed ? `mixed.${wantFlac ? 'flac' : 'wav'}` : null
      const timeoutMs = ffmpegTimeoutMs(durationSec)
      // Logged before the step: if it stalls, this is the last line (long recordings take minutes).
      const steps = [
        wantFlac ? 'transcoding mic and system to FLAC' : '',
        mixedName ? `mixing the tracks into ${mixedName}` : ''
      ].filter(Boolean)
      if (steps.length) log('info', `recorder: ${steps.join(' and ')} (time limit ${Math.round(timeoutMs / 1000)} s)`)
      const [flacDone, mixDone] = await Promise.all([
        wantFlac ? tracksToFlac(s, timeoutMs) : Promise.resolve(false),
        mixedName
          ? mixTracks(micWav, sysWav, join(s.folder, mixedName), wantFlac ? 'flac' : 'pcm_s16le', { timeoutMs }).then(
              () => true,
              (err) => {
                // No copy of the mic track as the mix: transcripts made from it silently lost the
                // other side. Without a mix, transcription mixes the two tracks itself.
                log('error', 'recorder: mixing the tracks failed, saving without a mix:', errText(err))
                return false
              }
            )
          : Promise.resolve(false)
      ])
      if (flacDone) {
        micFinal = 'mic.flac'
        systemFinal = 'system.flac'
        format = 'flac'
      }
      if (mixDone) mixed = mixedName
    }

    // 3) Save. meeting.json is read only now, not before the steps above (they take a while after
    //    a long recording): a rename or a "processed" mark made meanwhile must not be reverted.
    const meeting =
      (await getMeeting(s.meetingId, s.folder)) ?? defaultMeeting(s.meetingId, new Date(s.startedAtMs).toISOString())
    meeting.durationSec = Math.round(durationSec)
    meeting.audio = { mic: micFinal, system: systemFinal, mixed, format, sampleRate: s.sampleRate }
    meeting.audio.tracks = tracks // track health for meeting.json (item 1.3, lane A)
    await writeMeeting(meeting, s.folder)
    const wavs = [
      { track: 'mic' as const, file: micWav },
      { track: 'system' as const, file: sysWav }
    ]
    const wavsLeft = format === 'flac' ? await deleteWavsNamedAsFlac(s.folder, s.meetingId, wavs, 'recorder') : 0
    // Final: nothing is left for the next start (the format asked for, no WAV left over).
    if (clean && wavsLeft === 0 && format === settings.audioFormat) await clearUnfinished(s.folder)
    log(
      'info',
      `recorder: saved ${s.meetingId}: ${meeting.durationSec} s, ${format}${mixed ? ' with mix' : ''} (finalize took ${Date.now() - t0} ms)`
    )
  } catch (e) {
    settings = null // not saved: no automatic processing
    log('error', `recorder: finalize failed for ${s.meetingId}:`, errText(e, true))
  } finally {
    // Always release the session: a finalize that threw used to leave the app in "stopping" for
    // good, unable to record again until restarted.
    if (session === s) session = null
    recordingStore.set({ status: 'idle', meetingId: null, startedAt: null, durationSec: 0 })
    broadcast(IPC.meetingsChangedEvent)
  }

  // Opt-in automatic processing after the recording is saved (not while the app is quitting).
  const auto = settings
  if (!auto || quitting || !(auto.autoTranscribe || auto.autoDiarize || auto.autoNotes)) return
  // No audio at all (the capture never started): processing could only fail.
  if (s.micWriter.bytesWritten === 0 && s.systemWriter.bytesWritten === 0) {
    log('warn', `recorder: no audio was captured for ${s.meetingId}, skipping auto-processing`)
    return
  }
  const steps = [
    auto.autoTranscribe ? 'transcript' : '',
    auto.autoDiarize ? 'speakers' : '',
    auto.autoNotes ? 'notes' : ''
  ].filter(Boolean)
  log('info', `recorder: auto-processing ${s.meetingId}: ${steps.join(', ')}`)
  const done = async (kind: 'transcript' | 'diarizedTranscript'): Promise<boolean> =>
    (await getMeeting(s.meetingId))?.artifacts[kind]?.status === 'done'
  void (async () => {
    try {
      if (auto.autoTranscribe) {
        await runTranscription(s.meetingId, false)
        // Failed (the error is on the meeting): stop at one error. The speakers pass would run the
        // same recognition again, and the notes need a transcript.
        if (!(await done('transcript'))) {
          log('warn', `recorder: auto-processing of ${s.meetingId} stopped: the transcript did not finish`)
          return
        }
      }
      if (auto.autoDiarize) await runTranscription(s.meetingId, true)
      if (auto.autoNotes) {
        if (!(await done('diarizedTranscript')) && !(await done('transcript'))) {
          log('warn', `recorder: auto-processing of ${s.meetingId} stopped: no transcript for the notes`)
          return
        }
        await runNotes(s.meetingId)
      }
    } catch (err) {
      log('error', `recorder: auto-processing failed for ${s.meetingId}:`, errText(err, true))
    }
  })()
}

/** Receives PCM chunks + lifecycle events from the capture renderer. */
export function registerRecorderIpc(): void {
  ipcMain.on(IPC.recorderReady, () => markRendererReady())

  // The capture page crashed or was killed (windows.ts reloads it). No more audio can come from it,
  // and its bridge must register again before the next start: save a running recording now.
  onRendererGone(() => {
    rendererReady = false
    const s = session
    if (s && !s.finalizing) {
      log('warn', `recorder: capture page gone, saving ${s.meetingId} with the audio received so far`)
      recordingStore.notice(mt('record.captureCrashed'), 'warning')
      void finalizeSession(s, 'capture page gone')
    }
  })

  ipcMain.on(IPC.recorderChunk, (_e, track: RecorderTrack, buffer: ArrayBuffer, meetingId?: string) => {
    // Only audio of the current recording's capture: the last flush of an earlier capture (its stop
    // confirmed by the 5 s fallback, then a new recording started) would shift this one's tracks.
    if (!session || meetingId !== session.meetingId) return
    const buf = Buffer.from(buffer)
    if (track === 'mic') session.micWriter.write(buf)
    else session.systemWriter.write(buf)
    const w = currentWatch()
    if (w) w.chunkBytes[track === 'mic' ? 'mic' : 'system'] += buf.length
  })

  ipcMain.on(IPC.recorderEvent, (_e, event: RecorderEvent) => {
    // An event of an earlier capture (late, after its recording was saved and a new one started)
    // must not act on the current recording. One without an id (a stop with no capture) counts.
    const stale = event.meetingId !== undefined && event.meetingId !== session?.meetingId
    if (stale && event.type !== 'started') {
      if (event.type === 'error') {
        log('warn', 'recorder: an earlier capture failed (ignored):', clip(event.message, 500))
      } else if (event.type !== 'level') {
        log('info', `recorder: ignored a late '${clip(event.type, 20)}' of an earlier capture`)
      }
      return
    }
    if (event.type === 'starting') {
      // The capture got the start and is opening the devices: worth a longer wait (see checkStart).
      const w = currentWatch()
      if (w) w.acked = true
    } else if (event.type === 'started') {
      const s = session
      if (s && !s.finalizing && stale) {
        // Another recording is starting: a stop now would cancel that one. Its start tears down
        // whatever capture still runs.
        log('warn', 'recorder: ignored the start confirmation of an earlier capture')
      } else if (s && !s.finalizing) {
        onStarted(s)
      } else {
        // A capture that started with no recording left to save it: stop it, or it keeps the mic
        // open while the app says it is not recording.
        log('warn', 'recorder: capture started with no recording to save it, stopping it')
        recorderWebContents()?.send(IPC.recorderStop)
      }
    } else if (event.type === 'stopped') {
      // Only as the reply to a stop of the current recording: a late one (after the 5 s fallback)
      // must not finalize a recording started since.
      const s = session
      if (s && recordingStore.get().status === 'stopping') void finalizeSession(s, 'capture stopped')
    } else if (event.type === 'error') {
      log('error', 'recorder: capture failed:', clip(event.message, 500))
      const s = session
      if (s) {
        // The start failed: tell the user (banner and notification), not just main.log.
        if (!s.finalizing && recordingStore.get().status === 'starting') {
          showStartFailure(s.meetingId, clip(event.message, 300))
        }
        void finalizeSession(s, 'capture error')
      }
    } else if (event.type === 'level') {
      if (session) {
        if (Number.isFinite(event.mic)) session.peak.mic = Math.max(session.peak.mic, event.mic)
        if (Number.isFinite(event.system)) session.peak.system = Math.max(session.peak.system, event.system)
      }
      // The meters in the main window, only while it shows: with background throttling off, its
      // page keeps rendering while hidden. The track watch and the tray tooltip get every level.
      const win = getMainWindow()
      if (win && win.isVisible() && !win.isMinimized()) {
        win.webContents.send(IPC.levelEvent, { mic: event.mic, system: event.system })
      }
      watchLevels(event.mic, event.system)
    } else if (event.type === 'trackStatus') {
      logTrackStatus(event)
      noteTrackStatus(event)
    } else if (event.type === 'devices') {
      logDevices(event)
    } else if (event.type === 'reopen') {
      noteReopen(event)
    } else if (event.type === 'outputSplit') {
      noteOutputSplit(event)
    } else if (event.type === 'audioContext') {
      logAudioContext(event)
    }
  })

  // Capture problems for the banner (the UI also gets every change pushed).
  ipcMain.handle(IPC.captureAlertsGet, () => getCaptureAlerts())
  initCaptureAlerts()
}
