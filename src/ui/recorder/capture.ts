import type {
  CaptureError,
  OutputSplit,
  RecorderEvent,
  RecorderStartConfig,
  RecorderTrack,
  SystemCaptureMode
} from '@shared/types'
import { translate, type Locale } from '@shared/i18n'
import { DEVICE_LIST_TIMEOUT_MS, DEVICE_OPEN_TIMEOUT_MS } from '@shared/capture-alerts'
import { PCM_WORKLET_SOURCE } from './pcm-worklet'
import {
  openSystemAudio,
  mediaErrorInfo,
  namedError,
  openMic,
  openWithin,
  type MicFallback
} from './streams'
import {
  audioEntries,
  basisChange,
  describeDeviceChange,
  describeDevices,
  outputSplit,
  sameSplit,
  takeBasis,
  trackDeviceKeys,
  type DeviceEntry,
  type TrackBasis
} from './devices'
import { ReopenScheduler, type ReopenOutcome } from './reopen'

const TRACKS: readonly RecorderTrack[] = ['mic', 'system']

/** devicechange events come in bursts (a device and its roles change one by one): the device list is
 *  read once it has been quiet this long. */
const DEVICE_SETTLE_MS = 1_000
/** At most one re-open per track this often: a system-audio re-open briefly starts a screen capture. */
const REOPEN_MIN_INTERVAL_MS = 5_000
/** A failed re-open is tried again this many times before it waits for the next device event. */
const REOPEN_RETRIES = 2
/** Level of the keep-alive tone (see start): -120 dBFS, far below hearing and below the 16-bit LSB. */
const KEEP_ALIVE_LEVEL = 1e-6

interface TrackPipeline {
  /** The device stream; null for a zero-filled pipeline. */
  stream: MediaStream | null
  /** The device's audio track; null while zero-filled. Only its events count: an earlier device of
   *  this track, replaced by a re-open, says nothing more. */
  audio: MediaStreamTrack | null
  /** What feeds the worklet: the device's stream source, or a ConstantSourceNode at 0 (silence). */
  source: AudioNode
  node: AudioWorkletNode
  /** false = zero-filled: the device did not open, and silence keeps this track as long as the other
   *  one (a device that opens later is connected to the same worklet, see swapSource). */
  real: boolean
  /** The mic is the default one, standing in for the chosen one that did not open. */
  fallback: boolean
  /** The device-list entries this track follows, as they were when its device was opened (or tried):
   *  when Windows moves them to another device, the track is re-opened. null = unknown (the list
   *  could not be read then). */
  basis: TrackBasis | null
  chunks: Int16Array[]
  pending: number
}

/** One start() and the capture it sets up. Device events are reported only while it is active, so
 *  nothing reaches main after its stop. */
interface CaptureRun {
  /** The recording this capture is for. Every chunk and event to main carries it, so main can tell
   *  a late one of an earlier capture from the current recording's. */
  meetingId: string
  /** The mic that was asked for (null = the default one), for the track reports and re-opens. */
  micDeviceId: string | null
  /** The system track records all output devices (item 4.2), at the start and on every re-open. */
  allOutputs: boolean
  /** What the system track's current device records (null = none opened yet). */
  systemMode: SystemCaptureMode | null
  active: boolean
  /** Devices that opened only after their wait had timed out, until they are connected. */
  late: Partial<Record<RecorderTrack, LateTrack>>
  /** The audio devices as last read, for the change summaries in main.log (null = not read). */
  devices: DeviceEntry[] | null
  /** The output split last reported to main. */
  split: OutputSplit | null
  /** The re-opens of each track: one at a time, rate-limited. */
  reopen: Record<RecorderTrack, ReopenScheduler>
  /** Waiting for the device list to settle after a devicechange. */
  deviceTimer: number | null
  /** Stops listening for device changes. */
  unlisten: (() => void) | null
}

interface CaptureState {
  ctx: AudioContext
  sink: GainNode
  /** Keeps the context's output from being digital silence (see start). */
  keepAlive: ConstantSourceNode
  flushSamples: number
  pipelines: Partial<Record<RecorderTrack, TrackPipeline>>
  levelTimer: number | null
  recent: Record<RecorderTrack, { sum: number; count: number }>
  run: CaptureRun
}

/** A device that opened: its stream and audio track, and for the mic, whether it is the default mic
 *  standing in for the chosen one. */
interface OpenedTrack {
  stream: MediaStream
  audio: MediaStreamTrack
  fallback: MicFallback | null
  /** System audio: what it records, and why not all output devices when they were asked for. */
  system?: SystemOpened
}

interface SystemOpened {
  mode: SystemCaptureMode
  modeFallback: string | null
}

/** A device that opened after its wait had timed out: the device list from before its open (the
 *  track follows that from then on), and whether it was a re-open. */
interface LateTrack extends OpenedTrack {
  devices: DeviceEntry[] | null
  reopened: boolean
}

let state: CaptureState | null = null
// Counts stop commands. A start() that sees it change while it waits for its devices was stopped
// before it began capturing: it gives the devices back instead of starting a capture that no
// recording is waiting for (that kept the mic open, and made the next start a no-op). It sends
// nothing more to main either: main already got its 'stopped'.
let stopCount = 0
/** The start() still opening its devices, if any: a stop() gives back what it already holds at once
 *  instead of when its wait ends (the mic must not stay open while the system audio opens). */
let pendingStart: { run: CaptureRun; release: () => Promise<void> } | null = null

function workletBlobUrl(source: string): string {
  return URL.createObjectURL(new Blob([source], { type: 'application/javascript' }))
}

function uiLocale(): Locale {
  return (document.documentElement.lang || 'en') as Locale
}

function floatToInt16(input: Float32Array): Int16Array {
  const out = new Int16Array(input.length)
  for (let i = 0; i < input.length; i++) {
    let s = input[i]
    if (s > 1) s = 1
    else if (s < -1) s = -1
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff
  }
  return out
}

function stopStream(stream: MediaStream | null): void {
  stream?.getTracks().forEach((t) => t.stop())
}

/** An event to main, tagged with the recording of the capture that sends it. */
function sendEvent(run: CaptureRun, event: RecorderEvent): void {
  window.api.recorder.sendEvent({ ...event, meetingId: run.meetingId })
}

/** `run` is the capture that is running now (its pipelines exist). */
function isCurrent(run: CaptureRun): boolean {
  return run.active && state !== null && state.run === run
}

/** `audio` is its track's device now. Before the pipelines exist (still starting), any device the
 *  start reported counts. */
function isCurrentDevice(run: CaptureRun, track: RecorderTrack, audio: MediaStreamTrack): boolean {
  if (!run.active) return false
  const p = state && state.run === run ? state.pipelines[track] : undefined
  return !p || p.audio === audio
}

/** The track's device has gone (unplugged, switched off, driver reset). */
function deviceEnded(p: TrackPipeline): boolean {
  return p.audio !== null && p.audio.readyState === 'ended'
}

/** The track needs a device: it is zero-filled, or its device has gone. */
function wantsDevice(p: TrackPipeline): boolean {
  return !p.real || deviceEnded(p)
}

type Opening = Promise<{ stream: MediaStream; fallback: MicFallback | null; system?: SystemOpened }>

/** The system audio, in the mode the recording asked for (all output devices, or the default one). */
function openSystem(run: CaptureRun): Opening {
  return openSystemAudio(run.allOutputs).then(({ stream, mode, modeFallback }) => ({
    stream,
    fallback: null,
    system: { mode, modeFallback }
  }))
}

/** Open one device. Never throws: a failure (no device, refused, timed out, or a stream without an
 *  audio track, e.g. a screen capture without loopback audio) comes back as its error. A device that
 *  opens only after its wait timed out goes to `onLate` (one without audio is stopped). */
async function openTrack(
  what: string,
  opening: Opening,
  onLate: (late: OpenedTrack) => void
): Promise<OpenedTrack | { error: CaptureError }> {
  let stream: MediaStream | null = null
  try {
    const opened = await openWithin(opening, DEVICE_OPEN_TIMEOUT_MS, what, (late) => {
      const audio = late.stream.getAudioTracks()[0]
      if (audio) onLate({ stream: late.stream, audio, fallback: late.fallback, system: late.system })
      else stopStream(late.stream)
    })
    stream = opened.stream
    const audio = stream.getAudioTracks()[0]
    if (!audio) throw namedError('NotFoundError', `the ${what} stream has no audio track`)
    return { stream, audio, fallback: opened.fallback, system: opened.system }
  } catch (err) {
    stopStream(stream)
    return { error: mediaErrorInfo(err) }
  }
}

/** The audio entries of the device list, or null when it cannot be read within
 *  DEVICE_LIST_TIMEOUT_MS: a list that never comes must not hold up a start or a re-open. */
async function readDevices(): Promise<DeviceEntry[] | null> {
  let timer: number | undefined
  try {
    const list = await Promise.race([
      navigator.mediaDevices.enumerateDevices(),
      new Promise<null>((resolve) => {
        timer = window.setTimeout(() => resolve(null), DEVICE_LIST_TIMEOUT_MS)
      })
    ])
    if (list) return audioEntries(list)
    console.warn(`capture: the list of audio devices did not come within ${DEVICE_LIST_TIMEOUT_MS / 1000} s`)
    return null
  } catch (err) {
    const { name, message } = mediaErrorInfo(err)
    console.warn(`capture: could not list the audio devices (${name}: ${message})`)
    return null
  } finally {
    window.clearTimeout(timer)
  }
}

/** What a track's device follows in `devices` (null when the list could not be read). */
function basisOf(
  run: CaptureRun,
  track: RecorderTrack,
  onDefaultMic: boolean,
  devices: DeviceEntry[] | null
): TrackBasis | null {
  return devices ? takeBasis(trackDeviceKeys(track, run.micDeviceId, onDefaultMic), devices) : null
}

/** Stop the devices of `run` that opened late and are not connected (the run has ended). */
function releaseLate(run: CaptureRun): void {
  for (const track of Object.keys(run.late) as RecorderTrack[]) {
    stopStream(run.late[track]?.stream ?? null)
    delete run.late[track]
  }
}

/** Where a device goes that opens only after its wait timed out: it is kept, and connected as soon as
 *  its track needs a device (see connectLate); otherwise it is stopped. */
function lateHandler(
  run: CaptureRun,
  track: RecorderTrack,
  devices: DeviceEntry[] | null,
  reopened: boolean
): (late: OpenedTrack) => void {
  return (late) => {
    if (!run.active || run.late[track]) return stopStream(late.stream)
    run.late[track] = { ...late, devices, reopened }
    connectLate(run)
  }
}

/** Connect the devices of `run` that opened after their wait timed out to their tracks, if these
 *  still need a device (zero-filled, or their device has gone): the track is recorded from now on,
 *  through the same worklet, so it stays aligned with the other one (silence before). Until the
 *  pipelines exist, start() takes them up instead. */
function connectLate(run: CaptureRun): void {
  if (!isCurrent(run)) return
  for (const track of Object.keys(run.late) as RecorderTrack[]) {
    const late = run.late[track]
    delete run.late[track]
    const p = state?.pipelines[track]
    if (!late) continue
    if (!p || !wantsDevice(p)) {
      stopStream(late.stream)
      continue
    }
    const basis = basisOf(run, track, !!late.fallback, late.devices)
    const error = swapSource(run, track, late, basis, late.reopened)
    if (error) {
      console.warn(
        `capture: could not connect the ${track} device that opened late (${error.name}: ${error.message})`
      )
    }
  }
}

/** Feed a track from a device that opened (a re-open, or one that opened late) instead of what fed it
 *  so far (silence, or its earlier device). The new source is connected to the track's worklet first,
 *  and only then is the old one disconnected and its device stopped: the track goes on with no break,
 *  sample-aligned with the other one, and a gap is zero-filled by the worklet. Returns the error when
 *  the new device could not be connected (it is stopped, and the old source stays). */
function swapSource(
  run: CaptureRun,
  track: RecorderTrack,
  opened: OpenedTrack,
  basis: TrackBasis | null,
  reopened: boolean
): CaptureError | null {
  const s = isCurrent(run) ? state : null
  const p = s?.pipelines[track]
  if (!s || !p) {
    stopStream(opened.stream)
    return { name: 'AbortError', message: 'the capture has ended' }
  }
  let source: MediaStreamAudioSourceNode
  try {
    source = s.ctx.createMediaStreamSource(opened.stream)
    source.connect(p.node)
  } catch (err) {
    stopStream(opened.stream)
    return mediaErrorInfo(err)
  }
  const old = { source: p.source, stream: p.stream }
  p.source = source
  p.stream = opened.stream
  p.audio = opened.audio
  p.real = true
  p.fallback = !!opened.fallback
  p.basis = basis
  try {
    old.source.disconnect()
    if (old.source instanceof ConstantSourceNode) old.source.stop()
  } catch {
    /* ignore: the silence it adds is 0 */
  }
  stopStream(old.stream) // stop() fires no 'ended': the old device's listeners stay quiet
  reportTrack(track, opened, run, reopened)
  // A system device in another mode (all output devices after a fallback, or the other way round)
  // changes whether the output split matters.
  if (track === 'system' && run.devices) reportSplit(run, run.devices, false)
  return null
}

/** Report to main (main.log, live warnings, meeting.json) how a track opened: 'live', 'fallback' to
 *  the default mic (with the original error), or 'failed' (recorded as silence); `reopened` when this
 *  is a device that replaced an earlier one mid-recording. Later, while it is its track's device,
 *  also when the device ends or gets muted; a stop() from teardown or a re-open does not fire
 *  'ended', so 'ended' means the device went away, and the track is re-opened. This renderer's console
 *  is lost in a packaged build, which left empty mic tracks unexplained. */
function reportTrack(
  track: RecorderTrack,
  outcome: OpenedTrack | { error: CaptureError },
  run: CaptureRun,
  reopened = false
): void {
  const send = (event: RecorderEvent): void => sendEvent(run, event)
  const requested = run.micDeviceId
  if ('error' in outcome) {
    send({
      type: 'trackStatus',
      track,
      status: 'failed',
      label: '',
      error: outcome.error,
      ...(track === 'mic' ? { requested } : {})
    })
    return
  }
  const { audio, fallback, system } = outcome
  if (track === 'system' && system) run.systemMode = system.mode
  const st = audio.getSettings()
  send({
    type: 'trackStatus',
    track,
    status: fallback ? 'fallback' : 'live',
    label: audio.label,
    sampleRate: st.sampleRate,
    channelCount: st.channelCount,
    muted: audio.muted,
    ...(fallback
      ? { requested: fallback.requested, error: { name: fallback.name, message: fallback.message } }
      : {}),
    ...(reopened ? { reopened: true } : {}),
    ...(track === 'system' && system
      ? { mode: system.mode, ...(system.modeFallback ? { modeFallback: system.modeFallback } : {}) }
      : {})
  })
  const later = (status: 'ended' | 'muted' | 'unmuted') => (): void => {
    if (!isCurrentDevice(run, track, audio)) return
    send({ type: 'trackStatus', track, status, label: audio.label })
    // The device went away: open the track again, on what Windows offers now. A muted device can
    // mean a device change that has not been announced yet: look at the devices (only a change in
    // them re-opens a track, never silence).
    if (status === 'ended') run.reopen[track].request()
    else if (status === 'muted') scheduleDeviceCheck(run)
  }
  audio.addEventListener('ended', later('ended'))
  audio.addEventListener('mute', later('muted'))
  audio.addEventListener('unmute', later('unmuted'))
}

/** One re-open attempt of a track (run by its ReopenScheduler: one at a time, rate-limited). Reads the
 *  devices, and opens the track again only if its device has ended or Windows moved a device it
 *  follows to another one (see basisChange); silence alone never gets here. The mic is opened as at
 *  the start, with the fallback to the default mic. The new device is swapped in with no break. */
async function reopenTrack(run: CaptureRun, track: RecorderTrack): Promise<ReopenOutcome> {
  if (!isCurrent(run)) return 'skipped'
  const devices = await readDevices()
  const p = isCurrent(run) ? state?.pipelines[track] : undefined
  if (!p) return 'skipped'
  // The list could not be read when this device was opened: follow it from now on.
  if (devices && !p.basis) p.basis = basisOf(run, track, !p.real || p.fallback, devices)
  const ended = deviceEnded(p)
  const change = devices && p.basis ? basisChange(p.basis, devices) : null
  if (!ended && !change) return 'skipped'
  const reason = [ended ? 'the device ended' : '', change ?? ''].filter(Boolean).join('; ')
  const from = p.audio?.label ?? ''
  sendEvent(run, { type: 'reopen', track, phase: 'begin', reason, ...(from ? { from } : {}) })

  const opened = await openTrack(
    track === 'mic' ? 'microphone' : 'system audio',
    track === 'mic' ? openMic(run.micDeviceId) : openSystem(run),
    lateHandler(run, track, devices, true)
  )
  if (!isCurrent(run)) {
    if (!('error' in opened)) stopStream(opened.stream)
    return 'skipped'
  }
  const error =
    'error' in opened
      ? opened.error
      : swapSource(run, track, opened, basisOf(run, track, !!opened.fallback, devices), true)
  if (!error) return 'done'
  sendEvent(run, {
    type: 'reopen',
    track,
    phase: 'failed',
    reason,
    error,
    keeps: p.real && !deviceEnded(p) ? 'device' : 'silence',
    // A device can fail while it is still settling: main warns only once no retry follows.
    final: !run.reopen[track].willRetry()
  })
  return 'failed'
}

/** Whether the system track records all output devices: what its device reports, or before one has
 *  opened, what the recording asked for. */
function recordsAllOutputs(run: CaptureRun): boolean {
  return run.systemMode ? run.systemMode === 'allOutputs' : run.allOutputs
}

/** Tell main when the Windows default output (recorded) and the default communications output (where
 *  call apps often play) become different devices, or the same again. */
function reportSplit(run: CaptureRun, devices: DeviceEntry[], atStart: boolean): void {
  // Recording all output devices, the call is recorded wherever it plays: no split to warn about.
  const split = recordsAllOutputs(run) ? null : outputSplit(devices)
  if (sameSplit(split, run.split)) return
  run.split = split
  sendEvent(run, { type: 'outputSplit', split, ...(atStart ? { atStart: true } : {}) })
}

/** Read the devices once a change has settled (and once at the start): log what changed, report the
 *  output split, and ask each track whose device has ended or moved to re-open. */
async function checkDevices(run: CaptureRun): Promise<void> {
  if (!isCurrent(run)) return
  const devices = await readDevices()
  if (!devices || !isCurrent(run)) return
  const before = run.devices
  run.devices = devices
  if (before) {
    const summary = describeDeviceChange(before, devices)
    if (summary) sendEvent(run, { type: 'devices', summary })
  }
  reportSplit(run, devices, false)
  for (const track of TRACKS) {
    const p = state?.pipelines[track]
    if (!p) continue
    if (!p.basis) p.basis = basisOf(run, track, !p.real || p.fallback, devices)
    if (deviceEnded(p) || (p.basis && basisChange(p.basis, devices))) run.reopen[track].request()
  }
}

function scheduleDeviceCheck(run: CaptureRun): void {
  if (!isCurrent(run)) return
  if (run.deviceTimer !== null) window.clearTimeout(run.deviceTimer)
  run.deviceTimer = window.setTimeout(() => {
    run.deviceTimer = null
    void checkDevices(run)
  }, DEVICE_SETTLE_MS)
}

function listenForDevices(run: CaptureRun): void {
  const media = navigator.mediaDevices
  const onChange = (): void => scheduleDeviceCheck(run)
  media.addEventListener('devicechange', onChange)
  run.unlisten = () => media.removeEventListener('devicechange', onChange)
}

/** Stop following the devices of `run`: the listener, the pending check and the re-opens (one that is
 *  opening a device gives it back when it sees the run has ended). */
function stopFollowing(run: CaptureRun): void {
  run.unlisten?.()
  run.unlisten = null
  if (run.deviceTimer !== null) {
    window.clearTimeout(run.deviceTimer)
    run.deviceTimer = null
  }
  for (const track of TRACKS) run.reopen[track].dispose()
}

/** Both tracks run on one AudioContext: when it stops rendering ('suspended', or 'interrupted' by the
 *  system), both stop together (still aligned, but nothing is recorded meanwhile). Resume it, and
 *  report each change to main.log. */
function watchContext(run: CaptureRun, ctx: AudioContext): void {
  let troubled = false
  ctx.addEventListener('statechange', () => {
    if (!run.active || state?.ctx !== ctx) return
    const now = ctx.state as string
    if (now === 'suspended' || now === 'interrupted') {
      troubled = true
      sendEvent(run, { type: 'audioContext', state: now })
      ctx.resume().catch((err: unknown) => {
        if (run.active && state?.ctx === ctx) {
          sendEvent(run, { type: 'audioContext', state: ctx.state, error: mediaErrorInfo(err) })
        }
      })
    } else if (now === 'running' && troubled) {
      troubled = false
      sendEvent(run, { type: 'audioContext', state: now })
    }
  })
  // A new context starts suspended until the audio device runs; this only makes sure it does.
  if (ctx.state === 'suspended') void ctx.resume().catch(() => {})
}

/** Build a track's pipeline: the device, or (null) silence, through the PCM worklet. */
function attachTrack(track: RecorderTrack, opened: OpenedTrack | null, basis: TrackBasis | null): void {
  if (!state) return
  const { ctx } = state
  let source: AudioNode
  if (opened) {
    source = ctx.createMediaStreamSource(opened.stream)
  } else {
    // No device: a constant 0 through the same worklet records silence at the same pace as the
    // other track, so mic.wav and system.wav stay sample-aligned.
    const silence = ctx.createConstantSource()
    silence.offset.value = 0
    silence.start()
    source = silence
  }
  const node = new AudioWorkletNode(ctx, 'pcm-capture', { processorOptions: { fillSilence: true } })
  const pipeline: TrackPipeline = {
    stream: opened?.stream ?? null,
    audio: opened?.audio ?? null,
    source,
    node,
    real: !!opened,
    fallback: !!opened?.fallback,
    basis,
    chunks: [],
    pending: 0
  }
  node.port.onmessage = (e: MessageEvent<Float32Array>): void => onFrame(track, e.data)
  source.connect(node)
  node.connect(state.sink) // keep the graph pulling; sink gain is 0 (silent)
  state.pipelines[track] = pipeline
}

function onFrame(track: RecorderTrack, frame: Float32Array): void {
  if (!state) return
  const pipeline = state.pipelines[track]
  if (!pipeline) return

  let sum = 0
  for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i]
  const recent = state.recent[track]
  recent.sum += sum
  recent.count += frame.length

  pipeline.chunks.push(floatToInt16(frame))
  pipeline.pending += frame.length
  if (pipeline.pending >= state.flushSamples) flushTrack(track)
}

function flushTrack(track: RecorderTrack): void {
  if (!state) return
  const pipeline = state.pipelines[track]
  if (!pipeline || pipeline.pending === 0) return
  const merged = new Int16Array(pipeline.pending)
  let offset = 0
  for (const chunk of pipeline.chunks) {
    merged.set(chunk, offset)
    offset += chunk.length
  }
  pipeline.chunks = []
  pipeline.pending = 0
  window.api.recorder.sendChunk(track, merged.buffer, state.run.meetingId)
}

function emitLevel(): void {
  if (!state) return
  const level = (track: RecorderTrack): number => {
    const r = state!.recent[track]
    const rms = r.count > 0 ? Math.sqrt(r.sum / r.count) : 0
    r.sum = 0
    r.count = 0
    return Math.min(1, rms * 3) // light gain so quiet speech still shows
  }
  sendEvent(state.run, { type: 'level', mic: level('mic'), system: level('system') })
}

async function start(cfg: RecorderStartConfig): Promise<void> {
  const stopsBefore = stopCount
  const cancelled = (): boolean => stopCount !== stopsBefore
  const scheduler = (track: RecorderTrack): ReopenScheduler =>
    new ReopenScheduler({
      minIntervalMs: REOPEN_MIN_INTERVAL_MS,
      retries: REOPEN_RETRIES,
      attempt: () => reopenTrack(run, track)
    })
  const run: CaptureRun = {
    meetingId: cfg.meetingId,
    micDeviceId: cfg.micDeviceId,
    allOutputs: cfg.allOutputs === true,
    systemMode: null,
    active: true,
    late: {},
    devices: null,
    split: null,
    reopen: { mic: scheduler('mic'), system: scheduler('system') },
    deviceTimer: null,
    unlisten: null
  }
  // Tells main the capture got the start and is opening the devices, which can take seconds.
  sendEvent(run, { type: 'starting' })
  let mic: OpenedTrack | null = null
  let system: OpenedTrack | null = null
  let ctx: AudioContext | null = null
  // Gives back what this start acquired, when it ends without capturing. Safe to call twice.
  const release = async (): Promise<void> => {
    run.active = false
    stopFollowing(run)
    stopStream(mic?.stream ?? null)
    stopStream(system?.stream ?? null)
    releaseLate(run)
    await ctx?.close().catch(() => {})
  }
  const self = { run, release }
  pendingStart = self
  try {
    // A capture still running here missed its stop (main saved its recording without it). Start
    // fresh rather than feed that orphan's audio into the new recording.
    if (state) await teardown()
    if (cancelled()) return await release()

    // Both tracks are best-effort. A track that does not open is recorded as silence, so the two
    // files keep the same length; only when neither opens does the start fail. Nothing is reported
    // once stopped: main already got its 'stopped'. The device list is read before each device
    // opens: the track follows those entries from then on (a device that opens after its wait timed
    // out is recorded after all, from then on, while this start's capture runs).
    const micDevices = await readDevices()
    if (cancelled()) return await release()
    const micOpen = await openTrack(
      'microphone',
      openMic(cfg.micDeviceId),
      lateHandler(run, 'mic', micDevices, false)
    )
    if (!('error' in micOpen)) mic = micOpen
    if (cancelled()) return await release()
    reportTrack('mic', micOpen, run)

    // The devices as the recording starts, with their names (known now that the mic was asked for):
    // for main.log, and for the warning when calls may play somewhere else than Cadence records.
    const systemDevices = await readDevices()
    if (cancelled()) return await release()
    if (systemDevices) {
      run.devices = systemDevices
      sendEvent(run, { type: 'devices', summary: describeDevices(systemDevices), atStart: true })
    }
    const systemOpen = await openTrack(
      'system audio',
      openSystem(run),
      lateHandler(run, 'system', systemDevices, false)
    )
    if (!('error' in systemOpen)) system = systemOpen
    if (cancelled()) return await release()
    reportTrack('system', systemOpen, run)
    // Once the system audio is open: whether a split matters depends on what it records.
    if (systemDevices) reportSplit(run, systemDevices, true)

    // A device whose wait timed out may have opened since (the mic, while the system audio was
    // opening): record it from the start after all.
    const useLate = (track: RecorderTrack): OpenedTrack | null => {
      const late = run.late[track]
      if (!late) return null
      delete run.late[track]
      reportTrack(track, late, run)
      return late
    }
    mic ??= useLate('mic')
    system ??= useLate('system')

    if (!mic && !system) {
      run.active = false
      stopFollowing(run)
      sendEvent(run, { type: 'error', message: translate(uiLocale(), 'error.noAudio') })
      return
    }

    ctx = new AudioContext({ sampleRate: cfg.sampleRate })
    await ctx.audioWorklet.addModule(workletBlobUrl(PCM_WORKLET_SOURCE))
    // Stopped meanwhile, or another start got there first.
    if (cancelled() || state) return await release()
    const sink = ctx.createGain()
    sink.gain.value = 0
    sink.connect(ctx.destination)
    // Keep-alive (item 4.1): the graph's output is otherwise exact digital silence (sink gain 0), and
    // newer Chromium may throttle the audio of a hidden or minimized page that plays only silence,
    // which would stall both worklets (the window runs with backgroundThrottling off, which covers
    // timers, not that). A constant of KEEP_ALIVE_LEVEL straight to the output keeps the context
    // rendering; it is inaudible, rounds to 0 in 16-bit audio, and the all-outputs mode leaves this
    // app's own sound out anyway.
    const keepAlive = ctx.createConstantSource()
    keepAlive.offset.value = KEEP_ALIVE_LEVEL
    keepAlive.connect(ctx.destination)
    keepAlive.start()

    state = {
      ctx,
      sink,
      keepAlive,
      flushSamples: Math.round(cfg.sampleRate * 0.5),
      pipelines: {},
      levelTimer: null,
      recent: { mic: { sum: 0, count: 0 }, system: { sum: 0, count: 0 } },
      run
    }

    // Both pipelines in one go (no await in between), so they start on the same render quantum. A
    // track that did not open gets one too, fed with silence.
    attachTrack('mic', mic, basisOf(run, 'mic', !mic || !!mic.fallback, micDevices))
    attachTrack('system', system, basisOf(run, 'system', false, systemDevices))
    connectLate(run) // a device that opened late while the audio graph was being set up
    watchContext(run, ctx)

    state.levelTimer = window.setInterval(emitLevel, 120)
    sendEvent(run, { type: 'started' })

    // From now on the capture follows the devices: a device that goes away, or a default that
    // Windows moves to another device, re-opens its track. The first check catches a change made
    // while the devices were opening.
    listenForDevices(run)
    void checkDevices(run)
  } catch (err) {
    // Tear down only a capture this start set up, never one another start runs.
    if (state && state.ctx === ctx) await teardown()
    await release()
    if (cancelled()) return
    const { name, message } = mediaErrorInfo(err)
    sendEvent(run, { type: 'error', message: `${name}: ${message}` })
  } finally {
    if (pendingStart === self) pendingStart = null
  }
}

async function teardown(): Promise<void> {
  if (!state) return
  const s = state
  state = null
  s.run.active = false
  stopFollowing(s.run)
  releaseLate(s.run)
  if (s.levelTimer !== null) clearInterval(s.levelTimer)
  for (const track of Object.keys(s.pipelines) as RecorderTrack[]) {
    const p = s.pipelines[track]
    if (!p) continue
    stopStream(p.stream) // first: releasing the device matters most
    try {
      p.node.port.onmessage = null
      p.node.disconnect()
      p.source.disconnect()
      if (p.source instanceof ConstantSourceNode) p.source.stop()
    } catch {
      /* ignore */
    }
  }
  try {
    s.keepAlive.stop()
    s.keepAlive.disconnect()
  } catch {
    /* ignore */
  }
  try {
    s.sink.disconnect()
    await s.ctx.close()
  } catch {
    /* ignore */
  }
}

async function stop(): Promise<void> {
  stopCount++ // cancels a start() still waiting for its devices...
  // ...and gives back now what it already holds (it ends once its current wait is over).
  const pending = pendingStart
  if (pending) void pending.release()
  if (!state) {
    if (pending) sendEvent(pending.run, { type: 'stopped' })
    else window.api.recorder.sendEvent({ type: 'stopped' })
    return
  }
  const { run } = state
  // Flush any buffered audio before closing.
  flushTrack('mic')
  flushTrack('system')
  await teardown()
  sendEvent(run, { type: 'stopped' })
}

/** Register the capture bridge. Call once at renderer startup. */
export function initRecorder(): void {
  window.api.recorder.onStart((cfg) => void start(cfg))
  window.api.recorder.onStop(() => void stop())
  // Tell main the bridge is live so it won't send a start command we'd miss.
  window.api.recorder.ready()
}
