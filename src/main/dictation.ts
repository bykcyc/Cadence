import { app, ipcMain, Notification } from 'electron'
import { join } from 'node:path'
import { writeFile, rm, mkdir, readdir, stat } from 'node:fs/promises'
import { IPC } from '@shared/ipc'
import type {
  DictationAudioMeta,
  DictationCaptureCommand,
  DictationCaptureFailure,
  DictationCaptureFallback,
  DictationCaptureStart,
  DictationKind,
  DictationState,
  HotkeyBinding,
  HotkeyMode
} from '@shared/types'
import { startHotkeys, setBindings, stopHotkeys } from './hotkeys'
import { getMainWindow, onRendererGone } from './windows'
import { getSettings } from './settings'
import {
  transcribeAudio,
  warmAsr,
  isAsrModelLoaded,
  prewarmOnnx
} from './ml-manager'
import { showOverlay, updateOverlay, hideOverlay, createOverlay, sendOverlayLevel } from './overlay'
import { insertText, copyToClipboard } from './inject'
import { addHistory, dictatedWithin, historyErrorText } from './dictation-history'
import { runPolish, runPolishTranslate } from './jobs/polish'
import { ttsActivate, ttsDeactivate, stopTts } from './tts'
import { broadcast } from './broadcast'
import { mt } from './i18n'
import { log } from './logger'
import {
  asSentence,
  audioVerdict,
  captureLossAction,
  captureUnavailable,
  countdownSeconds,
  groupForLlm,
  joinSegmentTexts,
  mapLimit,
  quitPhase,
  recognizedSoFar,
  sessionCaptionKey,
  wavSeconds,
  withinAutoStopGuard,
  type SessionPhase
} from './dictation-session'

// Hold mode ('Зажать'): a safety cap in case a key-up is missed on a very long hold. The overlay
// counts down its last 30 s (from 4:30), so the stop never comes without a warning.
const MAX_RECORDING_MS = 300_000
// Toggle mode ('Вкл/выкл') does not stop at 5 minutes. The capture is cut into segments of
// SEGMENT_MS without dropping audio between them; each segment is recognized while the user keeps
// talking (the worker chunks long audio itself), and the texts are joined in order. The absolute
// safety cap is MAX_TOGGLE_RECORDING_MS, with the same countdown in its last 30 s.
const SEGMENT_MS = 270_000
const MAX_TOGGLE_RECORDING_MS = 3_600_000
const COUNTDOWN_MS = 30_000
// A press this soon after an auto-stop is ignored: it was most likely meant to stop the dictation
// that had just stopped by itself, not to start a new one.
const AUTO_STOP_GUARD_MS = 3_000
// After a stop the recorder must send the last segment within this time; otherwise the session ends
// without it instead of hanging: the segments recognized so far are delivered, and with none an
// error is shown. This covers a capture page that hangs, or a stop that never reached it. A page
// that crashed or was loaded anew ends the session at once (captureLost): the reloaded page answers
// the stop of a session it never captured with empty audio, so this timeout would never fire.
const LAST_SEGMENT_TIMEOUT_MS = 15_000
// A hold-mode chord of modifiers only (Ctrl+Win) can still turn out to be a system shortcut
// (Win+Ctrl+Left); its overlay appears after this delay, so a cancelled press shows nothing.
const TENTATIVE_OVERLAY_DELAY_MS = 250
// A microphone error of such a press is held back this long after the press: a desktop switch must
// not flash "no access to the microphone".
const MIC_ERROR_HOLD_MS = 1_000
const DONE_SHOW_MS = 900
const ERROR_SHOW_MS = 2_600
// After a cold start the overlay shows this long that the speech model has just loaded.
const MODEL_READY_SHOW_MS = 1_500
// An error with a reason under the icon ("DeepSeek: no balance") stays long enough to be read.
const ERROR_CAPTION_SHOW_MS = 5_000
// The same notice again within this time is not shown twice.
const NOTICE_REPEAT_MS = 20_000
// Polish/translate of a long toggle dictation goes in parts of about this many characters (whole
// segments), at most LLM_PARALLEL requests at a time: one request for up to an hour of speech would
// run past the 180 s request timeout and the provider's output limit. A short dictation is one part.
const LLM_PART_CHARS = 4_000
const LLM_PARALLEL = 3
// A hung helper process must not keep the session open (every later press would be ignored).
const PASTE_TIMEOUT_MS = 15_000
const PREWARM_DELAY_MS = 5_000
// The launch prewarm runs only for someone who dictated within this time.
const PREWARM_RECENT_MS = 14 * 24 * 3_600_000

interface SegmentResult {
  text: string
  /** Recognition failed for the whole segment. */
  failed: boolean
  /** Part of it is missing: some worker chunks failed, or the segment never arrived. */
  partial: boolean
}

/** Why a session's capture did not start. */
interface StartError {
  /** Full reason, for the notification. */
  message: string
  /** Its short form under the overlay icon. */
  caption: string
}

interface Session {
  /** Tags every capture command and every piece of audio (C3: a late result of an older session
   *  can never end, overwrite or paste into this one). */
  id: number
  kind: DictationKind
  /** Mode of the hotkey that owns the session: hold stops on release, toggle on the next press. */
  mode: HotkeyMode
  startedAt: number
  /** recording -> stopping (waiting for the last segment) -> finishing (recognize, polish, paste).
   *  The session closes right after its result, so the next press is never ignored for the time
   *  the "done" icon stays on screen. */
  phase: SessionPhase
  /** Index of the segment being recorded now. */
  segment: number
  segmentStartedAt: number
  parts: Map<number, Promise<SegmentResult>>
  /** Recognized text of every segment whose recognition is over: what a quit keeps. */
  texts: Map<number, string>
  lastSegment: number | null
  /** The speech model was not loaded yet at the press (cold start): the overlay says so. */
  modelLoading: boolean
  /** The selected mic (this device id) did not open, so the default one is recorded: the overlay
   *  says so. null = the mic asked for is recorded. */
  micFallback: string | null
  /** false while a tentative press keeps the overlay hidden */
  overlayShown: boolean
  /** The capture did not start (no microphone, or the capture page could not take the start) while
   *  the press was still tentative: its error is held back. */
  startError: StartError | null
  /** The capture page was lost under this session (crash, or a page loaded anew): its end is lost. */
  captureLost: boolean
  /** The result is saved to the history (and pasted or copied next): a quit has nothing to keep. */
  delivered: boolean
  capTimer?: NodeJS.Timeout
  countdownTimer?: NodeJS.Timeout
  countdownTick?: NodeJS.Timeout
  cutTimer?: NodeJS.Timeout
  revealTimer?: NodeJS.Timeout
  lastSegmentTimer?: NodeJS.Timeout
  modelPoll?: NodeJS.Timeout
  modelReadyTimer?: NodeJS.Timeout
}

let session: Session | null = null
let nextSessionId = 1
let lastAutoStopAt = 0
// Bumped whenever a session takes the overlay over; a pending "hide" of an older one checks it.
let overlayToken = 0
let state: DictationState = { phase: 'idle', kind: null, message: '' }
let registered = false
// The main window's page has registered its capture bridges, so a dictation start sent to it is not
// dropped (ipcRenderer does not keep a message that comes before its listener). The page sends
// IPC.recorderReady from initRecorder, in the same task in which initDictationCapture registers the
// dictation listeners (ui/main.tsx), so the recorder's signal covers both. Cleared when the page is
// gone (crash or kill) until the reloaded page sends it again.
let captureReady = false
let capturePageWatched = false
// The app is quitting, or Windows is ending the session: no new dictation starts, and one still open
// is finished without the AI step and without a paste (its text goes to the history and clipboard).
let quitting = false
let lastNotice = { body: '', at: 0 }
// Keep a reference: a garbage-collected Notification can vanish before it is shown.
let liveNotice: Notification | null = null
let noticeUnsupportedLogged = false
// Selected mics (device ids) whose fallback to the default mic was notified in this run: every
// dictation with such a mic falls back the same way, and the caption shows it each time.
const micFallbackNotified = new Set<string>()

function setState(patch: Partial<DictationState>): void {
  state = { ...state, ...patch }
  // A tentative press keeps the overlay hidden for a moment (it may be Win+Ctrl+Left).
  updateOverlay(state, !session || session.overlayShown)
  broadcast(IPC.dictationStateEvent, state)
}

export function getDictationState(): DictationState {
  return state
}

function recorderWebContents(): Electron.WebContents | null {
  return getMainWindow()?.webContents ?? null
}

function secondsSince(t: number): string {
  return ((Date.now() - t) / 1000).toFixed(1)
}

/** The line under the overlay icon while `s` records or is recognized (see sessionCaptionKey). */
function sessionCaption(s: Session): string | undefined {
  const key = sessionCaptionKey(s.modelLoading, s.micFallback !== null, s.phase === 'recording')
  return key ? mt(key) : undefined
}

/** One OS notification with the full reason of a failure (the overlay has room for a short caption
 *  only). Windows can drop it silently (no Start-menu shortcut in the portable build, Do not
 *  disturb), so the caption under the overlay icon is what the user always sees. */
function notify(body: string): void {
  const now = Date.now()
  if (body === lastNotice.body && now - lastNotice.at < NOTICE_REPEAT_MS) return
  lastNotice = { body, at: now }
  try {
    if (!Notification.isSupported()) {
      if (!noticeUnsupportedLogged) {
        noticeUnsupportedLogged = true
        log('warn', 'dictation: OS notifications are not supported here, reasons show in the overlay only')
      }
      return
    }
    liveNotice = new Notification({ title: mt('kind.dictation'), body })
    liveNotice.show()
  } catch (e) {
    log('warn', 'dictation: could not show a notification:', e instanceof Error ? e.message : String(e))
  }
}

function clearRecordingTimers(s: Session): void {
  clearTimeout(s.capTimer)
  clearTimeout(s.countdownTimer)
  clearInterval(s.countdownTick)
  clearTimeout(s.cutTimer)
  clearTimeout(s.revealTimer)
  s.capTimer = s.countdownTimer = s.countdownTick = s.cutTimer = s.revealTimer = undefined
}

function clearAllTimers(s: Session): void {
  clearRecordingTimers(s)
  clearTimeout(s.lastSegmentTimer)
  clearInterval(s.modelPoll)
  clearTimeout(s.modelReadyTimer)
  s.lastSegmentTimer = s.modelPoll = s.modelReadyTimer = undefined
}

function revealOverlay(s: Session): void {
  if (s.overlayShown) return
  s.overlayShown = true
  clearTimeout(s.revealTimer)
  s.revealTimer = undefined
  if (session === s) showOverlay(state)
  notifyMicFallback(s) // held back while the press was tentative
}

/** The default mic is recorded instead of the selected one: one notification per selected mic and
 *  app run (the caption under the icon says it at every dictation). Only for a press that counts:
 *  a tentative one that turns out to be another shortcut shows nothing. */
function notifyMicFallback(s: Session): void {
  if (s.micFallback === null || !s.overlayShown || micFallbackNotified.has(s.micFallback)) return
  micFallbackNotified.add(s.micFallback)
  notify(mt('alert.micFallback'))
}

/** The moment a tentative press counts as a dictation: show its overlay, or why its capture did not
 *  start. */
function revealTentative(s: Session): void {
  if (session !== s) return
  if (s.startError) closeSession(s, 'error', s.startError.message, undefined, s.startError.caption)
  else revealOverlay(s)
}

/** Cap, countdown and (toggle mode) segment timers, from the session's start. Re-armed when a
 *  longer hotkey takes the press over and the mode changes. */
function armRecordingTimers(s: Session): void {
  clearTimeout(s.capTimer)
  clearTimeout(s.countdownTimer)
  clearInterval(s.countdownTick)
  clearTimeout(s.cutTimer)
  const cap = s.mode === 'hold' ? MAX_RECORDING_MS : MAX_TOGGLE_RECORDING_MS
  const deadline = s.startedAt + cap
  const now = Date.now()
  s.capTimer = setTimeout(() => {
    if (session !== s || s.phase !== 'recording') return
    lastAutoStopAt = Date.now()
    log('warn', `dictation #${s.id}: reached the ${cap / 60_000} min limit, stopping by itself`)
    stopSession(s, 'time limit')
  }, Math.max(0, deadline - now))
  s.countdownTimer = setTimeout(() => {
    const tick = (): void => {
      if (session !== s || s.phase !== 'recording') return
      const left = countdownSeconds(deadline, Date.now(), COUNTDOWN_MS)
      if (left !== null && left !== state.remainingSec) setState({ remainingSec: left })
    }
    tick()
    s.countdownTick = setInterval(tick, 200)
  }, Math.max(0, deadline - COUNTDOWN_MS - now))
  if (s.mode === 'toggle') scheduleCut(s)
}

function scheduleCut(s: Session): void {
  clearTimeout(s.cutTimer)
  s.cutTimer = setTimeout(
    () => {
      if (session !== s || s.phase !== 'recording') return
      const wc = recorderWebContents()
      if (!wc) return // the stop will report the missing recorder
      const cmd: DictationCaptureCommand = { sessionId: s.id, segment: s.segment }
      s.segment += 1
      s.segmentStartedAt = Date.now()
      wc.send(IPC.dictationCaptureCut, cmd)
      log('info', `dictation #${s.id}: segment ${cmd.segment} goes to recognition, recording goes on`)
      scheduleCut(s)
    },
    Math.max(0, s.segmentStartedAt + SEGMENT_MS - Date.now())
  )
}

/** While the model is still loading after a cold start, the overlay says so (a spinning ring, and
 *  "speak, the model is loading": the audio is recorded meanwhile). The moment the worker reports
 *  the model loaded, a dictation that still records shows it for a moment (a green flash, "model
 *  ready"); then the line goes back to the default-mic note, if that is up. */
function watchModelLoad(s: Session): void {
  s.modelPoll = setInterval(() => {
    if (session !== s) {
      clearInterval(s.modelPoll)
      return
    }
    if (!isAsrModelLoaded()) return
    clearInterval(s.modelPoll)
    s.modelPoll = undefined
    s.modelLoading = false
    log('info', `dictation #${s.id}: speech model ready ${secondsSince(s.startedAt)} s after the press`)
    if (s.phase !== 'recording') {
      // Already stopped: the spinner of the recognition says the rest.
      setState({ model: undefined, ...(state.caption ? { caption: sessionCaption(s) } : {}) })
      return
    }
    setState({ model: 'ready', caption: mt('dictation.modelReady') })
    s.modelReadyTimer = setTimeout(() => {
      s.modelReadyTimer = undefined
      if (session !== s || state.model !== 'ready') return
      // A stop meanwhile put its own line (recognition): keep it.
      setState({ model: undefined, ...(s.phase === 'recording' ? { caption: sessionCaption(s) } : {}) })
    }, MODEL_READY_SHOW_MS)
  }, 400)
}

function startSession(kind: DictationKind, mode: HotkeyMode, tentative: boolean): Session | null {
  if (quitting) {
    log('info', `dictation: ${kind} press ignored, the app is quitting`)
    return null
  }
  if (session) {
    log('info', `dictation: ${kind} press ignored, #${session.id} is still ${session.phase}`)
    return null
  }
  const now = Date.now()
  if (withinAutoStopGuard(lastAutoStopAt, now, AUTO_STOP_GUARD_MS)) {
    log('info', `dictation: ${kind} press ignored ${now - lastAutoStopAt} ms after an auto-stop`)
    return null
  }
  const wc = recorderWebContents()
  if (!wc) {
    log('warn', `dictation: ${kind} press ignored, the recorder window is not available`)
    return null
  }
  // A start the capture page cannot take (crashed, or not loaded yet at launch or after a crash)
  // would record nothing: say so at once instead of showing a recording that ends empty.
  const unavailable = captureUnavailable({ crashed: wc.isCrashed(), ready: captureReady })
  const s: Session = {
    id: nextSessionId++,
    kind,
    mode,
    startedAt: now,
    phase: 'recording',
    segment: 0,
    segmentStartedAt: now,
    parts: new Map(),
    texts: new Map(),
    lastSegment: null,
    modelLoading: !isAsrModelLoaded(),
    micFallback: null,
    overlayShown: !tentative,
    startError: null,
    captureLost: false,
    delivered: false
  }
  session = s
  overlayToken++
  if (unavailable) {
    log(
      'warn',
      `dictation #${s.id}: ${kind} press refused, the capture page ${unavailable === 'crashed' ? 'has crashed' : 'is not loaded yet'}`
    )
    const err: StartError = { message: mt('dictation.errUnavailable'), caption: mt('dictation.capUnavailable') }
    if (!tentative) {
      closeSession(s, 'error', err.message, undefined, err.caption)
      showOverlay(state) // also when no dictation has shown the overlay yet (its position and opacity)
      return null
    }
    // Held back like a microphone error: the press may still turn out to be Win+Ctrl+Left.
    s.startError = err
  }
  armRecordingTimers(s)
  setState({
    phase: 'recording',
    kind,
    message: '',
    remainingSec: undefined,
    caption: sessionCaption(s),
    model: s.modelLoading ? 'loading' : undefined
  })
  if (tentative) {
    s.revealTimer = setTimeout(
      () => revealTentative(s),
      s.startError ? MIC_ERROR_HOLD_MS : TENTATIVE_OVERLAY_DELAY_MS
    )
  } else showOverlay(state)
  if (s.startError) return s
  const cfg: DictationCaptureStart = { micDeviceId: getSettings().micDeviceId, sessionId: s.id }
  wc.send(IPC.dictationCaptureStart, cfg)
  log(
    'info',
    `dictation #${s.id}: start ${kind} (${mode}${tentative ? ', tentative' : ''})${s.modelLoading ? ', speech model not loaded yet' : ''}`
  )
  // Warm the ONNX ASR worker (cpu/gpu per settings: ensureOnnxReady picks the device) while the
  // user is speaking, so transcription is ready by the time they release the hotkey (warmAsr also
  // restarts its idle countdown, so it is not stopped meanwhile). A press during a cold start keeps
  // its audio: recognition waits for the model instead of returning nothing.
  void warmAsr().catch(() => {})
  if (s.modelLoading) watchModelLoad(s)
  return s
}

function stopSession(s: Session, why: string): void {
  if (session !== s || s.phase !== 'recording') return
  if (s.startError) {
    // A tentative press whose capture never started (the error was held back): no audio comes.
    log('info', `dictation #${s.id}: stop (${why}), its capture had not started`)
    closeSession(s, 'error', s.startError.message, undefined, s.startError.caption)
    return
  }
  s.phase = 'stopping'
  clearRecordingTimers(s)
  revealOverlay(s) // the dictation is real now, even if it began as a tentative press
  setState({ phase: 'transcribing', message: '', remainingSec: undefined, caption: sessionCaption(s) })
  log('info', `dictation #${s.id}: stop (${why}) after ${secondsSince(s.startedAt)} s`)
  const wc = recorderWebContents()
  if (!wc) {
    endWithoutLastSegment(s, 'the recorder window is gone')
    return
  }
  const cmd: DictationCaptureCommand = { sessionId: s.id, segment: s.segment }
  wc.send(IPC.dictationCaptureStop, cmd)
  // audio arrives via IPC.dictationAudio
  s.lastSegmentTimer = setTimeout(() => {
    if (session === s && s.lastSegment === null) {
      endWithoutLastSegment(s, `no audio from the recorder ${LAST_SEGMENT_TIMEOUT_MS / 1000} s after the stop`)
    }
  }, LAST_SEGMENT_TIMEOUT_MS)
}

/** The last segment will not come (the recorder's renderer is gone or hung). The earlier segments
 *  of a long toggle dictation are recognized already: deliver them, with the missing end counted
 *  as not recognized, instead of throwing all of it away. With no segment at all it is an error. */
function endWithoutLastSegment(s: Session, why: string): void {
  if (s.parts.size === 0) {
    failSession(s, mt('dictation.errNoAudio'), why, mt('dictation.capNoAudio'))
    return
  }
  log('warn', `dictation #${s.id}: ${why}; delivering the ${s.parts.size} segment(s) recorded before it`)
  finish(s)
}

/** The page that captured `s` is gone: its process crashed or was killed (windows.ts reloads it a
 *  second later), or it was loaded anew. No more audio of `s` can come, and the reloaded page would
 *  answer its cuts and its stop with empty audio, which ended a long dictation as a clean "done"
 *  with everything said after the crash silently gone. End it now: the segments that arrived are
 *  delivered with a notice that the rest was lost (the segment being recorded, and a cut whose
 *  audio had not come yet, count as missing); with none it is an error. */
function captureLost(s: Session, why: string): void {
  if (session !== s) return
  const action = captureLossAction(s.phase, !s.startError, s.parts.size)
  if (action === 'none') return
  // A toggle press in the next 3 s was meant to stop this dictation, not to start a new one.
  if (s.phase === 'recording') lastAutoStopAt = Date.now()
  s.phase = 'stopping'
  s.captureLost = true
  clearRecordingTimers(s)
  clearTimeout(s.lastSegmentTimer)
  s.lastSegmentTimer = undefined
  if (action === 'fail') {
    failSession(s, mt('dictation.errCaptureCrashed'), `${why}, before any audio came`, mt('dictation.capCaptureCrashed'))
    return
  }
  log('warn', `dictation #${s.id}: ${why}; delivering the ${s.parts.size} segment(s) received before it, the rest is lost`)
  revealOverlay(s)
  setState({ phase: 'transcribing', message: '', remainingSec: undefined, caption: sessionCaption(s) })
  finish(s)
}

/** The main window's page registered its capture bridges (IPC.recorderReady, sent once per page
 *  load): dictation can start from now on. Already ready before means the page was loaded anew with
 *  no crash in between (a reload): a dictation recording in the old page lost its capture. */
function onCapturePageReady(): void {
  const reloaded = captureReady
  captureReady = true
  if (reloaded && session) captureLost(session, 'the capture page was loaded anew')
}

/** End the session now: show its outcome for a moment (an error with a short `caption` under the
 *  icon and one OS notification), while a new press can already start the next session. */
function closeSession(
  s: Session,
  phase: 'done' | 'error',
  message: string,
  notice: string | null = phase === 'error' ? message : null,
  caption?: string
): void {
  if (session !== s) return
  clearAllTimers(s)
  session = null
  // Belt and braces: the recorder must keep no capture of a finished session. A no-op when it has
  // already sent its last segment; it never touches a newer session's capture (the stop names
  // this session's id).
  const cmd: DictationCaptureCommand = { sessionId: s.id, segment: s.segment, discard: true }
  recorderWebContents()?.send(IPC.dictationCaptureStop, cmd)
  setState({ phase, kind: s.kind, message, remainingSec: undefined, caption, model: undefined })
  // No notification while the app quits: a recognition cut off by the quit is not news.
  if (notice && !quitting) notify(notice)
  const token = ++overlayToken
  setTimeout(
    () => {
      if (token !== overlayToken || session) return
      setState({ phase: 'idle', kind: null, message: '', remainingSec: undefined, caption: undefined, model: undefined })
      hideOverlay()
    },
    phase === 'error' ? (caption ? ERROR_CAPTION_SHOW_MS : ERROR_SHOW_MS) : DONE_SHOW_MS
  )
}

function failSession(s: Session, message: string, detail: string, caption?: string): void {
  log('error', `dictation #${s.id}: ${detail}`)
  closeSession(s, 'error', message, undefined, caption)
}

/** The press was a different shortcut after all: drop the session and its audio, show nothing. */
function cancelSession(s: Session, why: string): void {
  if (session !== s) return
  clearAllTimers(s)
  session = null
  const cmd: DictationCaptureCommand = { sessionId: s.id, segment: s.segment, discard: true }
  recorderWebContents()?.send(IPC.dictationCaptureStop, cmd)
  log('info', `dictation #${s.id}: cancelled (${why}), its audio is discarded`)
  overlayToken++
  setState({ phase: 'idle', kind: null, message: '', remainingSec: undefined, caption: undefined, model: undefined })
  hideOverlay()
}

/** `p`, or a rejection once `ms` have passed: a hung helper process (the paste) must not keep
 *  the session open, or every later press would be ignored until a restart. */
function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms / 1000} s`)), ms)
  })
  return Promise.race([p, late]).finally(() => clearTimeout(timer))
}

function dictationTmpDir(): string {
  return join(app.getPath('userData'), 'dictation-tmp')
}

/** The WAVs of a dictation cut short by a crash or a power cut (recorded speech) would stay on
 *  disk for good: remove them at startup. Only files from before this run, so a dictation that has
 *  already started keeps its own. */
async function removeLeftoverAudio(): Promise<void> {
  const dir = dictationTmpDir()
  const runStart = Date.now() - process.uptime() * 1000
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return // no folder yet
  }
  let removed = 0
  for (const name of names) {
    const file = join(dir, name)
    try {
      if ((await stat(file)).mtimeMs >= runStart) continue
      await rm(file, { force: true })
      removed++
    } catch {
      /* gone already, or locked: the next start tries again */
    }
  }
  if (removed > 0) log('info', `dictation: removed ${removed} leftover audio file(s) of an earlier run`)
}

async function recognizeSegment(
  sessionId: number,
  index: number,
  buffer: ArrayBuffer
): Promise<SegmentResult> {
  if (buffer.byteLength <= 44) return { text: '', failed: false, partial: false } // no audio at all
  const dir = dictationTmpDir()
  const wav = join(dir, `dictation-${sessionId}-${index}-${Date.now()}.wav`)
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(wav, Buffer.from(buffer))
    const result = await transcribeAudio(wav, undefined, { purpose: 'dictation' })
    const partial = (result.failed_chunks ?? 0) > 0
    if (partial) {
      log('warn', `dictation #${sessionId}: segment ${index}: ${result.failed_chunks} of ${result.total_chunks} chunks not recognized`)
    }
    return { text: (result.text || '').trim(), failed: false, partial }
  } catch (e) {
    log('error', `dictation #${sessionId}: recognition of segment ${index} failed:`, e instanceof Error ? e.message : String(e))
    return { text: '', failed: true, partial: false }
  } finally {
    await rm(wav, { force: true }).catch(() => {})
  }
}

function onAudio(buffer: ArrayBuffer, meta: DictationAudioMeta): void {
  const s = session
  const verdict = audioVerdict(
    s && { id: s.id, accepting: s.phase !== 'finishing', hasSegment: (n) => s.parts.has(n) },
    meta
  )
  if (!s || verdict !== 'accept') {
    log('info', `dictation: dropped segment ${meta?.segment} of #${meta?.sessionId} (${verdict}, not the running session)`)
    return
  }
  const bytes = buffer instanceof ArrayBuffer ? buffer : new ArrayBuffer(0)
  const peak = typeof meta.peak === 'number' ? meta.peak : 0
  log(
    'info',
    `dictation #${s.id}: segment ${meta.segment}${meta.final ? ' (last)' : ''}: ${wavSeconds(bytes).toFixed(1)} s of audio, peak ${peak.toFixed(3)}`
  )
  const n = meta.segment
  s.parts.set(
    n,
    recognizeSegment(s.id, n, bytes).then((r) => {
      s.texts.set(n, r.text)
      return r
    })
  )
  if (!meta.final) return
  if (s.phase === 'recording') {
    // The renderer's own per-segment safety cap ended the capture (main never asked for it). It
    // counts as an auto-stop: a press in the next 3 s was meant for the dictation that just ended.
    lastAutoStopAt = Date.now()
    log('warn', `dictation #${s.id}: the recorder stopped by itself (its safety cap)`)
    s.phase = 'stopping'
    clearRecordingTimers(s)
    revealOverlay(s)
    setState({ phase: 'transcribing', message: '', remainingSec: undefined, caption: sessionCaption(s) })
  }
  s.lastSegment = meta.segment
  finish(s)
}

/** Produce the session's result in the background. */
function finish(s: Session): void {
  void finishSession(s).catch((e) => {
    // Never leave a session stuck: a stuck one would make every later press look ignored.
    failSession(
      s,
      mt('dictation.errRecognize'),
      `finishing failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`,
      mt('dictation.capRecognize')
    )
  })
}

interface LlmFailure {
  /** Full reason, for the notification and main.log. */
  message: string
  /** Its short form under the overlay icon ("DeepSeek: no balance"). */
  caption: string
}

/** Polish or translate the recognized text. A long toggle dictation goes in parts of whole
 *  segments (LLM_PART_CHARS), LLM_PARALLEL at a time, joined in order. A part that fails keeps its
 *  raw text, and once one failed the parts not sent yet stay raw too (the provider is unlikely to
 *  answer them, and a timeout must not repeat for every part). */
async function processWithLlm(
  s: Session,
  segmentTexts: string[]
): Promise<{ text: string; failure: LlmFailure | null }> {
  const parts = groupForLlm(segmentTexts, LLM_PART_CHARS)
  const lang = getSettings().dictationTranslateLang
  const which = (i: number): string => (parts.length > 1 ? ` for part ${i + 1} of ${parts.length}` : '')
  if (parts.length > 1) log('info', `dictation #${s.id}: ${s.kind} in ${parts.length} parts`)
  let failure: LlmFailure | null = null
  const outs = await mapLimit(parts, LLM_PARALLEL, async (part, i) => {
    if (failure) return part
    try {
      const out = (s.kind === 'translate' ? await runPolishTranslate(part, lang) : await runPolish(part)).trim()
      if (out) return out
      log('warn', `dictation #${s.id}: ${s.kind} returned empty${which(i)}, using the raw transcript`)
      failure ??= { message: mt('llm.errEmpty'), caption: mt('llm.capRaw') }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      log('warn', `dictation #${s.id}: ${s.kind} failed${which(i)}, using the raw transcript:`, message)
      const caption = (e as { caption?: unknown } | null)?.caption
      failure ??= { message, caption: typeof caption === 'string' ? caption : mt('llm.capRaw') }
    }
    return part
  })
  return { text: joinSegmentTexts(outs), failure }
}

async function finishSession(s: Session): Promise<void> {
  if (s.phase === 'finishing') return
  s.phase = 'finishing'
  clearTimeout(s.lastSegmentTimer)
  s.lastSegmentTimer = undefined
  const last = s.lastSegment ?? s.segment
  const results: SegmentResult[] = []
  for (let i = 0; i <= last; i++) {
    const part = s.parts.get(i)
    if (!part) {
      log('warn', `dictation #${s.id}: segment ${i} never arrived`)
      results.push({ text: '', failed: false, partial: true })
      continue
    }
    results.push(await part)
  }
  if (session !== s) return // closed meanwhile (the microphone failed)
  const failed = results.filter((r) => r.failed).length
  const partial = failed > 0 || results.some((r) => r.partial)
  let text = joinSegmentTexts(results.map((r) => r.text))
  log(
    'info',
    `dictation #${s.id}: kind=${s.kind} recognized ${text.length} chars` +
      (results.length > 1 ? ` from ${results.length} segments` : '') +
      (failed ? `, ${failed} failed` : '')
  )
  if (!text) {
    if (s.captureLost) {
      closeSession(s, 'error', mt('dictation.errCaptureCrashed'), undefined, mt('dictation.capCaptureCrashed'))
    } else if (failed) {
      closeSession(s, 'error', mt('dictation.errRecognize'), undefined, mt('dictation.capRecognize'))
    } else closeSession(s, 'done', mt('dictation.empty'), partial ? mt('dictation.partial') : null)
    return
  }
  let degraded: LlmFailure | null = null
  if ((s.kind === 'polish' || s.kind === 'translate') && quitting) {
    log('info', `dictation #${s.id}: the app is quitting, keeping the text without the ${s.kind} step`)
  } else if (s.kind === 'polish' || s.kind === 'translate') {
    setState({ phase: 'processing', caption: undefined })
    // The LLM step is an enhancement. If it fails (no balance, rejected key, rate limit, network,
    // timeout, empty reply) the raw transcript is pasted instead of being lost, and the reason
    // shows under the overlay icon and in one OS notification.
    const out = await processWithLlm(s, results.map((r) => r.text))
    if (session !== s) return
    text = out.text
    degraded = out.failure
  }
  const settings = getSettings()
  // A quit pastes nothing: the text goes to the clipboard (and the history), as its dialog says.
  const paste = settings.dictationOutput === 'insert' && !quitting
  s.delivered = true
  try {
    addHistory({ id: String(Date.now()), at: new Date().toISOString(), kind: s.kind, text })
  } catch (e) {
    // The history is a convenience: failing to save it must never cost the text itself.
    // Only the kind of error: the text being saved must never reach the log.
    log('warn', `dictation #${s.id}: could not save the result to the history:`, historyErrorText(e))
  }
  setState({ phase: 'inserting', caption: undefined })
  if (paste) {
    // The text is on the clipboard before the paste runs, so a paste that hangs loses nothing.
    await withTimeout(insertText(text, settings.dictationRestoreClipboard), PASTE_TIMEOUT_MS, 'the paste').catch(
      (e) => log('warn', `dictation #${s.id}:`, e instanceof Error ? e.message : String(e))
    )
  } else {
    await copyToClipboard(text).catch((e) =>
      log('warn', `dictation #${s.id}: could not copy the text:`, e instanceof Error ? e.message : String(e))
    )
  }
  const notices: string[] = []
  if (degraded) {
    const key = paste ? 'dictation.rawPasted' : 'dictation.rawCopied'
    notices.push(mt(key, { reason: asSentence(degraded.message) }))
  }
  // A lost capture page explains the missing end better than "could not be recognized".
  if (s.captureLost) notices.push(mt('dictation.errCaptureCrashed'))
  else if (partial) notices.push(mt('dictation.partial'))
  if (notices.length > 0) {
    // The text WAS delivered, but not all of it went as intended: the alert icon, and the reason.
    closeSession(
      s,
      'error',
      degraded?.message ?? (s.captureLost ? mt('dictation.errCaptureCrashed') : mt('dictation.partial')),
      notices.join('\n'),
      degraded?.caption ?? (s.captureLost ? mt('dictation.capCaptureCrashed') : mt('dictation.capPartial'))
    )
  } else {
    closeSession(s, 'done', paste ? '' : mt('dictation.inClipboard'))
  }
}

function onCaptureError(f: DictationCaptureFailure | null | undefined): void {
  const id = typeof f?.sessionId === 'number' ? f.sessionId : -1
  log(
    'warn',
    `dictation #${id}: microphone did not start: ${f?.name ?? 'Error'}: ${f?.message ?? ''} (device ${f?.deviceId ?? 'default'})`
  )
  const s = session
  if (!s || s.id !== id) return
  if (!s.overlayShown && !s.startError) {
    // A tentative press (Ctrl+Win in hold mode) may still turn out to be Win+Ctrl+Left: hold the
    // error back. It shows when the press is released, or when it is still held a second after
    // it began; a cancel drops it with the press.
    s.startError = { message: mt('error.noMic'), caption: mt('error.noMic') }
    clearTimeout(s.revealTimer)
    s.revealTimer = setTimeout(() => revealTentative(s), Math.max(0, s.startedAt + MIC_ERROR_HOLD_MS - Date.now()))
    return
  }
  closeSession(s, 'error', mt('error.noMic'), undefined, mt('error.noMic'))
}

/** The selected mic did not open (gone, renamed, busy), and the capture records the default mic
 *  instead (the same fallback as a recording). Logged for every dictation; the running session shows
 *  it under the overlay icon, and the user gets one notification per selected mic and app run. The
 *  default input can be the wrong device (a far webcam, a virtual cable): a poor or empty result
 *  must not come without a reason. */
function onCaptureFallback(f: DictationCaptureFallback | null | undefined): void {
  const id = typeof f?.sessionId === 'number' ? f.sessionId : -1
  const requested = typeof f?.requested === 'string' && f.requested ? f.requested : '(unknown)'
  log(
    'warn',
    `dictation #${id}: the selected microphone ${requested} did not open (${f?.name ?? 'Error'}: ${f?.message || 'no message'}), ` +
      `recording the default microphone "${f?.label ?? ''}"`
  )
  const s = session
  if (!s || s.id !== id) return
  s.micFallback = requested
  if (s.phase !== 'finishing') setState({ caption: sessionCaption(s) })
  notifyMicFallback(s)
}

// ---- hotkeys ----

// The session that the latest dictation hotkey press started; null when that press stopped one or
// was ignored. A longer chord that takes the press over may only convert or cancel that session.
let pressStarted: number | null = null

function onHotkeyActivate(kind: string, mode: HotkeyMode, tentative: boolean): void {
  if (kind === 'tts') {
    ttsActivate(mode)
    return
  }
  pressStarted = null
  const s = session
  if (mode === 'toggle' && s?.phase === 'recording') {
    stopSession(s, 'hotkey')
    return
  }
  pressStarted = startSession(kind as DictationKind, mode, tentative)?.id ?? null
}

function onHotkeyDeactivate(kind: string, mode: HotkeyMode): void {
  if (kind === 'tts') {
    ttsDeactivate(mode)
    return
  }
  const s = session
  if (mode === 'hold' && s && s.kind === kind && s.mode === 'hold') stopSession(s, 'hotkey released')
}

/** The running session, if the latest dictation press started it and it still records. */
function sessionOfLastPress(kind: string): Session | null {
  const s = session
  return s && s.id === pressStarted && s.kind === kind && s.phase === 'recording' ? s : null
}

function onHotkeyCancel(kind: string): void {
  if (kind === 'tts') {
    stopTts()
    return
  }
  const s = sessionOfLastPress(kind)
  if (s) cancelSession(s, 'another key joined the hotkey')
}

function onHotkeySupersede(from: string, fromMode: HotkeyMode, to: string, mode: HotkeyMode): void {
  const own = from === 'tts' ? null : sessionOfLastPress(from)
  if (to === 'tts') {
    // Read-aloud and dictation share no session: undo the dictation the shorter chord started.
    if (own) cancelSession(own, 'a longer hotkey took over')
    ttsActivate(mode)
    return
  }
  if (from === 'tts') {
    stopTts()
    onHotkeyActivate(to, mode, false)
    return
  }
  if (own) {
    // Ctrl+Space started a plain dictation, then Alt completed Ctrl+Alt+Space a moment later: it is
    // the same press, so the running session becomes the longer hotkey's (its audio is kept).
    own.kind = to as DictationKind
    own.mode = mode
    armRecordingTimers(own)
    log('info', `dictation #${own.id}: now ${to} (${mode}) instead of ${from} (${fromMode}), the longer hotkey wins`)
    setState({ kind: own.kind })
  }
  // Otherwise the shorter chord's press stopped a dictation or was ignored: the longer chord's
  // press is the same press, so nothing more happens.
}

export function applyDictationBindings(): void {
  const s = getSettings()
  const list: { kind: string; binding: HotkeyBinding }[] = []
  if (s.dictationEnabled) {
    list.push({ kind: 'plain', binding: s.dictateHotkey })
    list.push({ kind: 'polish', binding: s.polishHotkey })
    list.push({ kind: 'translate', binding: s.translateHotkey })
  }
  // TTS is independent of dictation — it can be on even when dictation is off.
  if (s.ttsEnabled) list.push({ kind: 'tts', binding: s.ttsHotkey })
  setBindings(list)
  // A running dictation whose hotkey can no longer stop it (dictation turned off, or its hotkey
  // switched between hold and toggle) would record until its cap, 60 min in toggle mode: stop it
  // now and deliver what was said.
  const run = session
  if (run?.phase === 'recording') {
    const mode = list.find((b) => b.kind === run.kind)?.binding.mode
    if (mode !== run.mode) {
      stopSession(run, mode ? `its hotkey was switched to ${mode} mode` : 'dictation was turned off')
    }
  }
}

export function registerDictation(): void {
  if (registered) {
    applyDictationBindings()
    return
  }
  registered = true
  void removeLeftoverAudio()
  createOverlay()
  startHotkeys({
    onActivate: onHotkeyActivate,
    onDeactivate: onHotkeyDeactivate,
    onCancel: onHotkeyCancel,
    onSupersede: onHotkeySupersede
  })
  applyDictationBindings()

  ipcMain.on(IPC.dictationAudio, (_e, buffer: ArrayBuffer, meta: DictationAudioMeta) =>
    onAudio(buffer, meta)
  )
  ipcMain.on(IPC.dictationLevel, (_e, level: number) => {
    if (session?.phase === 'recording') sendOverlayLevel(level)
  })
  ipcMain.on(IPC.dictationCaptureError, (_e, failure: DictationCaptureFailure) =>
    onCaptureError(failure)
  )
  ipcMain.on(IPC.dictationCaptureFallback, (_e, fallback: DictationCaptureFallback) =>
    onCaptureFallback(fallback)
  )
}

/** Follow the capture page's readiness (see captureReady). Separate from registerDictation, which
 *  starts after the main window (index.ts): this one runs before the window is created, so the
 *  page's first IPC.recorderReady is never missed, even when the key hook is slow or fails. */
export function watchCapturePage(): void {
  if (capturePageWatched) return
  capturePageWatched = true
  // Before the page has registered its capture bridges a start would be dropped (see captureReady).
  ipcMain.on(IPC.recorderReady, () => onCapturePageReady())
  onRendererGone(() => {
    captureReady = false
    try {
      if (session) captureLost(session, 'the capture page is gone (crash or kill)')
    } catch (e) {
      // windows.ts reloads the page after its listeners have run: a throw here must not stop that.
      log('error', 'dictation: ending the dictation of the lost capture page failed:', e instanceof Error ? e.message : String(e))
    }
  })
}

/** What a quit would cut short now (see quitPhase): the before-quit handler asks first. */
export function dictationInProgress(): 'recording' | 'finishing' | null {
  const s = session
  return s ? quitPhase(s.phase, s.delivered, !s.startError) : null
}

/**
 * The user agreed to quit (index.ts confirmQuit). From now on no press starts a dictation, and one
 * still open is finished without the AI step and without a paste: its text goes to the history and
 * the clipboard. A recording one is stopped first, so its last segment is recognized too. Resolves
 * once that session is over; the caller limits the wait, and flushDictationForQuit keeps what is
 * recognized by then.
 */
export async function settleDictationForQuit(): Promise<void> {
  quitting = true
  const s = session
  if (!s) return
  log('info', `dictation #${s.id}: the app is quitting while it is ${s.phase}, keeping its text`)
  if (s.phase === 'recording') stopSession(s, 'the app is quitting')
  while (session === s) await new Promise((r) => setTimeout(r, 100))
}

/**
 * The app quits now, or Windows ends the session (the process can be killed at any moment): keep
 * the text of a dictation that is still open, synchronously. What is recognized so far goes to the
 * history and the clipboard; a segment still being recorded or recognized is lost (logged). The
 * session closes with no notification, so a recognition cut off by the quit does not report
 * "Speech recognition failed".
 */
export function flushDictationForQuit(why: string): void {
  quitting = true
  const s = session
  if (!s) return
  clearAllTimers(s)
  session = null
  const cmd: DictationCaptureCommand = { sessionId: s.id, segment: s.segment, discard: true }
  recorderWebContents()?.send(IPC.dictationCaptureStop, cmd)
  overlayToken++
  setState({ phase: 'idle', kind: null, message: '', remainingSec: undefined, caption: undefined, model: undefined })
  hideOverlay()
  if (s.delivered) return // in the history and on the clipboard already
  const { text, missing } = recognizedSoFar(s.texts, s.lastSegment ?? s.segment)
  log(
    text ? 'warn' : 'info',
    `dictation #${s.id}: ${why} while it was ${s.phase}: ` +
      (text ? `${text.length} chars kept in the history and on the clipboard` : 'no recognized text to keep') +
      (missing ? `, ${missing} segment(s) not recognized in time` : '')
  )
  if (!text) return
  try {
    addHistory({ id: String(Date.now()), at: new Date().toISOString(), kind: s.kind, text })
  } catch (e) {
    log('warn', `dictation #${s.id}: could not save the text to the history:`, historyErrorText(e))
  }
  // The clipboard write is async since Electron 44: it may not land if the process ends first (the
  // text is in the history either way).
  copyToClipboard(text).catch((e) =>
    log('warn', `dictation #${s.id}: could not copy the text:`, e instanceof Error ? e.message : String(e))
  )
}

/** Launch prewarm, called once the main window and tray are up: when dictation is on and was used
 *  in the last 14 days, start the speech recognition worker a few seconds later, so the first press
 *  after boot does not wait for a cold start (main.log: 108 cold starts, median 3.9 s, p90 8.7 s;
 *  presses during one came back empty). The loaded model then stays in memory from boot: about
 *  3.5 GB of VRAM on the GPU (whose CUDA context also keeps a laptop's discrete GPU powered), or a
 *  few GB of RAM on the CPU, as it already did after the first press. Dictation is on by default and
 *  the engine is also the meeting transcriber, so the recent-use check keeps that cost off people
 *  who do not dictate. The prewarm never installs or repairs the engine (see prewarmOnnx); the
 *  model is downloaded already, since a recent dictation used it. */
export function scheduleAsrPrewarm(): void {
  setTimeout(() => {
    if (!getSettings().dictationEnabled) return
    if (!dictatedWithin(PREWARM_RECENT_MS)) {
      log('info', 'dictation: no prewarm, no dictation in the last 14 days')
      return
    }
    void prewarmOnnx().then(
      (started) =>
        log(
          'info',
          started
            ? 'dictation: speech worker started at launch, its model loads in the background'
            : 'dictation: no prewarm, the speech engine is not installed or does not load'
        ),
      (e) => log('warn', 'dictation: speech model prewarm failed:', e instanceof Error ? e.message : String(e))
    )
  }, PREWARM_DELAY_MS)
}

export function stopDictation(): void {
  stopHotkeys()
}
