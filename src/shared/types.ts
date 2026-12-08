// Shared domain types used by main, preload and renderer.

import type { LanguageSetting } from './i18n'
import type { AsrChunking, AsrModelId, AsrQuant, DiarEngine } from './asr-models'

export type ArtifactStatus = 'none' | 'queued' | 'running' | 'done' | 'error'

export interface ArtifactState {
  status: ArtifactStatus
  path: string | null
  engine?: string | null
  model?: string | null
  completedAt?: string | null
  error?: string | null
  /** Transcripts, and notes made from one: true when part of the recording could not be
   *  recognized (see TranscriptFile.partial). Absent in older meeting.json files. */
  partial?: boolean
  /** Notes only: true when the model stopped at its output limit (finish_reason "length"), so the
   *  end of the notes is missing. Absent otherwise. */
  truncated?: boolean
}

/** How one track of a recording turned out, written at Stop. 'ok': audio from the chosen device;
 *  'fallback': audio from the default microphone, because the chosen one did not open; 'silent':
 *  samples, but only digital silence (peak level exactly 0, e.g. a zero-filled track); 'empty': no
 *  samples at all; 'failed': the device never opened (the track was recorded as silence). A device
 *  that went away before Stop, or a file that could not be written further, is marked by
 *  endedAtSec, and a longer break after which a device was recorded again by gaps, whatever the
 *  status. */
export type TrackHealthStatus = 'ok' | 'fallback' | 'silent' | 'empty' | 'failed'

export interface TrackHealth {
  status: TrackHealthStatus
  /** Label of the device that was recorded; absent when none opened. */
  device?: string
  /** Why the track fell back or failed, e.g. "NotFoundError: Requested device not found". */
  error?: string
  /** The device went away (unplugged, battery, driver) this many seconds into the track, which holds
   *  silence from there on. Absent when the device lasted until Stop, or when a device was recorded
   *  again afterwards (device is then the last one recorded, and a longer break is in gaps). With
   *  writeError: the track's file could not be written past this point and ends there. */
  endedAtSec?: number
  /** The track's file could not be written further (a full disk, a drive that went away), so it ends
   *  at endedAtSec: the error, e.g. "ENOSPC: no space left on device, write". Left out when the device
   *  had already gone for good before that: endedAtSec is then where the device went, and the file,
   *  silence from there, ends where it could not be written further, before the end of the recording. */
  writeError?: string
  /** Stretches of silence inside the track, [start, end] in seconds: it had no device for longer than
   *  a quick switch (the device went away, or did not open at the start), and a device was recorded
   *  again after each. With writeError, the last one may end at endedAtSec: the device came back only
   *  after the file stopped, so the real audio of the track ends where that stretch starts (from 0:
   *  the track holds no real audio). Absent when there were none. */
  gaps?: Array<[number, number]>
}

export interface MeetingAudio {
  mic: string | null
  system: string | null
  mixed: string | null
  format: AudioFormat
  sampleRate: number
  /** Health of each track, written at Stop (also by a quit while recording or saving, and when Windows
   *  ends the session). Absent in recordings made by earlier versions, and in one cut off by a crash,
   *  a kill or a power loss (only the running app knew it). */
  tracks?: { mic?: TrackHealth; system?: TrackHealth }
}

/** Persisted per-meeting metadata — written as meeting.json in each recording folder.
 *  This file is the integration contract for external tools (see iteration 4). */
export interface Meeting {
  schemaVersion: number
  id: string // folder name == timestamp, stable id
  title: string
  /** Who gave the title: 'auto' (made from the transcript by the language model, may be made again)
   *  or 'user' (renamed by hand: an automatic title never replaces it). Absent while the title is
   *  still the folder id, and in files written before this field existed. */
  titleSource?: 'auto' | 'user'
  createdAt: string // ISO 8601 with timezone
  durationSec: number
  language: string | null
  audio: MeetingAudio
  artifacts: {
    transcript: ArtifactState
    diarizedTranscript: ArtifactState
    notes: ArtifactState
  }
  speakers: Record<string, string>
  processed: boolean
  processedAt: string | null
  processedBy: string | null
  tags: string[]
  /** Never in the file: set by the app (and its local API) on a meeting whose meeting.json is there
   *  but cannot be read. The rest of the record then comes from the folder, and the app writes
   *  nothing to that meeting.json until it is fixed or removed by hand. */
  readError?: string
  /** With readError: 'damaged' when the file holds no meeting record (fix or delete it), 'unavailable'
   *  when it could not be read at all right now (locked by another program, a cloud file not
   *  downloaded): it may be fine, try again later. */
  readErrorKind?: 'damaged' | 'unavailable'
}

export const MEETING_SCHEMA_VERSION = 1

export type AudioFormat = 'wav' | 'flac'

export interface AppSettings {
  recordsDir: string
  autoStart: boolean
  startMinimized: boolean
  micDeviceId: string | null
  /** Not used: system audio is always the Windows default output device, which the capture follows.
   *  Kept so older settings files still load. */
  outputDeviceId: string | null
  /** System audio from every app on every output device (Windows process loopback, getDisplayMedia
   *  with restrictOwnAudio), instead of the Windows default output only. Off by default: the new Teams
   *  desktop records as silence in this mode, and it delivers nothing while no app plays. */
  captureAllOutputs: boolean
  audioFormat: AudioFormat
  keepMixed: boolean
  captureSampleRate: number
  theme: 'system' | 'light' | 'dark'
  // UI language. 'system' follows the OS locale (falls back to English).
  language: LanguageSetting
  // Diarization (iteration 2): Hugging Face token for pyannote (optional).
  hfToken: string | null
  // Optional override: path to the ML venv's python.exe. Empty = auto-detect.
  mlPythonPath: string | null
  // ASR device for the ONNX Parakeet engine: 'cpu' (lightweight default, no GPU) or
  // 'gpu' (onnxruntime-gpu + CUDA, ~7x faster on long meetings, larger one-time install).
  asrDevice: 'cpu' | 'gpu'
  // "Me / Others" in the plain transcript, from the loudness of the microphone and meeting tracks
  // (no extra install, seconds). Off by default until it is measured on real calls.
  speakersFromTracks: boolean
  // Minutes without a request after which the speech recognition worker is stopped to give its
  // memory back (about 3.5 GB of video memory on the GPU); 0 keeps it running. A dictation after
  // that waits for the model to load again.
  asrIdleUnloadMin: number
  // Experimental (phase 3), opt-in until tested on the user's meetings; see shared/asr-models.ts.
  // The speech model: Parakeet v3 (multilingual, default) or a candidate for Russian.
  asrModel: AsrModelId
  // 'fixed' (blind 120 s cuts, the old path) or 'vad' (cut only in pauses). GigaAM always uses 'vad'.
  asrChunking: AsrChunking
  // Speech model weights on the CPU: 'fp32' or 'int8'. The GPU always uses fp32.
  asrQuant: AsrQuant
  // Speaker detection for "By speakers": pyannote 3.1 (default, also the fallback), pyannote
  // community-1 or Nemotron 3 Diarization.
  diarEngine: DiarEngine
  // Meeting notes (iteration 3).
  notesProvider: NotesProvider
  // Legacy single model (kept for migration). New code reads notesModels[notesProvider].
  notesModel?: string
  // Model stored per provider, so switching DeepSeek/OpenRouter/Mistral keeps each one's model.
  notesModels: Partial<Record<NotesProvider, string>>
  // Legacy single key (kept for migration). New code reads notesApiKeys[notesProvider].
  notesApiKey: string | null
  // API key stored per provider, so switching DeepSeek/OpenRouter/Mistral keeps each key.
  notesApiKeys: Partial<Record<NotesProvider, string>>
  notesPrompt: string
  // The user's own OpenAI-compatible server (notesProvider 'custom'): its base address, such as
  // http://localhost:11434/v1, and its context in tokens (a longer request is not sent).
  customLlmUrl: string
  customLlmContext: number
  // Automation: run steps automatically after a recording finishes.
  autoTranscribe: boolean
  autoDiarize: boolean
  autoNotes: boolean
  // A short title made from the transcript (or the notes) by the LLM above, for a meeting whose title
  // is still its date. Sends a part of the transcript to the provider, so off by default.
  autoTitles: boolean
  // Dictation (push-to-talk voice typing).
  dictationEnabled: boolean
  dictateHotkey: HotkeyBinding
  polishHotkey: HotkeyBinding
  translateHotkey: HotkeyBinding
  dictationOutput: DictationOutput
  dictationRestoreClipboard: boolean
  dictationPolishPrompt: string
  // Target language (English name, e.g. "English") for the "dictation + DeepSeek + translate" mode.
  dictationTranslateLang: string
  dictationHistoryLimit: number
  overlayPosition: 'bottom' | 'top'
  overlayOpacity: number
  // Read-aloud (TTS): speak the selected text via Edge online voices.
  ttsEnabled: boolean
  ttsHotkey: HotkeyBinding
  // 'auto' = detect the voice language from the selected text; otherwise a Locale code.
  ttsLang: string
  ttsVoice: string
  ttsSpeed: number
  // External integration (iteration 4): local HTTP API for task-bots.
  localApiEnabled: boolean
  localApiPort: number
  // First-run welcome shown until dismissed.
  onboardingDone: boolean
}

export type NotesProvider = 'deepseek' | 'openrouter' | 'mistral' | 'custom'

/** The settings that hold secrets. The window never gets them (only their last 4 characters, in
 *  PublicSettings), and writes a new one only through settings:setSecret. */
export type SecretSettingKey = 'notesApiKey' | 'notesApiKeys' | 'hfToken'

/** The settings as the window gets them. */
export interface PublicSettings extends Omit<AppSettings, SecretSettingKey> {
  /** For each provider with an API key: its last 4 characters ('' for a key too short to show any). */
  notesApiKeyTails: Partial<Record<NotesProvider, string>>
  /** The last 4 characters of the Hugging Face token ('' when too short to show); null: none. */
  hfTokenTail: string | null
}

/** A change of the settings from the window: never a secret. */
export type SettingsPatch = Partial<Omit<AppSettings, SecretSettingKey>>

/** A secret written from the window (it is never read back): the API key of one LLM provider, or
 *  the Hugging Face token. An empty value removes it. */
export type SecretUpdate =
  | { kind: 'apiKey'; provider: NotesProvider; value: string }
  | { kind: 'hfToken'; value: string }

/** One model from the OpenRouter catalog, for the model picker. Prices are USD per 1M tokens;
 *  null when the provider publishes no fixed price (routers such as openrouter/auto). */
export interface LlmModelInfo {
  id: string
  name: string
  contextLength: number | null
  promptPrice: number | null
  completionPrice: number | null
}

// ---- Dictation (push-to-talk voice typing) ----

export type HotkeyMode = 'hold' | 'toggle'

export interface HotkeyBinding {
  keys: number[] // uiohook keycodes, matched as an exact set
  mode: HotkeyMode
  label: string // human-readable, e.g. "Ctrl + Space"
}

export type DictationOutput = 'insert' | 'clipboard'

export type DictationKind = 'plain' | 'polish' | 'translate'

export type DictationPhase =
  | 'idle'
  | 'recording'
  | 'transcribing'
  | 'processing'
  | 'inserting'
  | 'done'
  | 'error'

export interface DictationState {
  phase: DictationPhase
  kind: DictationKind | null
  message: string
  /** Whole seconds left before the recording stops by itself. Set only in its last 30 s, so the
   *  overlay counts down instead of cutting the speaker off without a warning. */
  remainingSec?: number
  /** One short line under the overlay icon, already translated: for example that the speech model
   *  is still loading after a cold start (the audio is kept and recognized once it is ready). */
  caption?: string
  /** The speech model of this dictation: 'loading' after a cold start (the audio is recorded all the
   *  same and recognized once the model is up), 'ready' for a moment right after it loaded while
   *  the user still speaks. The overlay draws a spinning ring, then a short green flash. */
  model?: 'loading' | 'ready'
}

/** main -> recorder renderer: start the dictation capture of session `sessionId`. */
export interface DictationCaptureStart {
  micDeviceId: string | null
  sessionId: number
}

/** main -> recorder renderer: end segment `segment` of a session's capture. A cut keeps recording
 *  into the next segment (long toggle-mode dictation); a stop ends the capture, and with `discard`
 *  its audio is dropped instead of sent. A command for another session never touches a capture. */
export interface DictationCaptureCommand {
  sessionId: number
  segment: number
  discard?: boolean
}

/** recorder renderer -> main, with every WAV: the session and segment it belongs to. */
export interface DictationAudioMeta {
  sessionId: number
  segment: number
  /** The session's last segment: its capture has ended. */
  final: boolean
  /** Highest absolute sample, 0..1 (0 = the microphone delivered pure silence). For main.log. */
  peak: number
}

/** recorder renderer -> main: the selected microphone did not open, so the dictation records the
 *  default microphone instead. For main.log, the caption under the overlay icon and a notification. */
export interface DictationCaptureFallback {
  sessionId: number
  /** The device id that was asked for. */
  requested: string
  /** Why it did not open: DOMException name (NotFoundError, OverconstrainedError, ...) and message. */
  name: string
  message: string
  /** Label of the default microphone recorded instead ('' when unknown). */
  label: string
}

/** recorder renderer -> main: the microphone (or the audio graph) did not start. For main.log. */
export interface DictationCaptureFailure {
  sessionId: number
  /** DOMException name: NotFoundError, NotAllowedError, NotReadableError, OverconstrainedError, ... */
  name: string
  message: string
  /** The device that was asked for; null = the default device. */
  deviceId: string | null
}

export interface DictationHistoryItem {
  id: string
  at: string
  kind: DictationKind
  text: string
}

export type RecordingStatus = 'idle' | 'starting' | 'recording' | 'stopping'

export interface RecordingState {
  status: RecordingStatus
  meetingId: string | null
  startedAt: string | null
  durationSec: number
  /** True at startup while recordings that an earlier run left unfinished (crash, power loss, quit)
   *  are being repaired. A new recording cannot start until then. */
  repairing: boolean
}

/** A message for the user about the recorder (e.g. why a Start did nothing), shown by the tray as
 *  a notification. */
export interface RecorderNotice {
  body: string
  level: 'info' | 'warning'
}

export interface AudioDevice {
  deviceId: string
  label: string
  kind: 'audioinput' | 'audiooutput'
}

export type RecorderTrack = 'mic' | 'system'

export interface RecorderStartConfig {
  meetingId: string
  sampleRate: number
  micDeviceId: string | null
  /** Record the system audio of all output devices (AppSettings.captureAllOutputs). */
  allOutputs: boolean
}

/** Where the system track's audio comes from: the loopback of the Windows default output device, or
 *  the audio of every app on any output device (process loopback, Cadence's own sound left out). */
export type SystemCaptureMode = 'defaultOutput' | 'allOutputs'

/** What happened to one capture track, reported to main (main.log, warnings, meeting.json).
 *  How it started: 'live' = capturing from the requested device (or the default one, when none is
 *  chosen); 'fallback' = the chosen mic did not open, the default mic is captured instead; 'failed' =
 *  no device opened, the track is recorded as silence (zero-filled) so both files keep the same
 *  length; a 'live' or 'fallback' can still follow when the device opens after its wait timed out.
 *  Later: 'ended' = the device went away (the capture then re-opens the track), 'muted' / 'unmuted' =
 *  the device stopped or resumed delivering audio. A re-open reports 'live' or 'fallback' again, with
 *  `reopened`. */
export type RecorderTrackStatus = 'live' | 'fallback' | 'failed' | 'ended' | 'muted' | 'unmuted'

/** A getUserMedia / getDisplayMedia failure: DOMException name (NotFoundError, OverconstrainedError,
 *  NotReadableError, NotAllowedError, ...) and message. */
export interface CaptureError {
  name: string
  message: string
}

export type RecorderEvent = (
  // The capture got the start command and is opening the devices ('started' or 'error' follows).
  | { type: 'starting' }
  | { type: 'started' }
  | { type: 'stopped' }
  | { type: 'error'; message: string }
  | { type: 'level'; mic: number; system: number }
  | {
      type: 'trackStatus'
      track: RecorderTrack
      status: RecorderTrackStatus
      /** Device label of the audio track ('' when no device opened). */
      label: string
      sampleRate?: number
      channelCount?: number
      muted?: boolean
      /** Mic, 'fallback' / 'failed': the device id that was asked for (null = the default device). */
      requested?: string | null
      /** 'fallback': why the chosen mic did not open; 'failed': why the track did not open. */
      error?: CaptureError
      /** 'live' / 'fallback': this device replaced an earlier one mid-recording (a re-open). */
      reopened?: boolean
      /** System, 'live': what the track records (see SystemCaptureMode). */
      mode?: SystemCaptureMode
      /** System, 'live': all output devices were asked for, but the default output is recorded
       *  instead; why (the error, or the setting Chromium reported). */
      modeFallback?: string
    }
  // The audio devices at the start (atStart), or what changed in them during the recording: a
  // one-line summary for main.log.
  | { type: 'devices'; summary: string; atStart?: boolean }
  // The Windows default and default communications outputs became different devices (split), or the
  // same again (null). At the start (atStart) only when they differ.
  | { type: 'outputSplit'; split: OutputSplit | null; atStart?: boolean }
  // A track is re-opened mid-recording because its device ended or Windows moved the device it
  // follows ('begin', with the reason and the device it had), or that did not work ('failed'; the
  // track meanwhile records its earlier device or silence, see keeps; `final` when no retry follows
  // until the next device event). A success reports trackStatus.
  | {
      type: 'reopen'
      track: RecorderTrack
      phase: 'begin' | 'failed'
      reason: string
      from?: string
      error?: CaptureError
      keeps?: 'device' | 'silence'
      final?: boolean
    }
  // The capture's AudioContext stopped rendering ('suspended' / 'interrupted'; it is resumed), runs
  // again ('running'), or could not be resumed (error).
  | { type: 'audioContext'; state: string; error?: CaptureError }
) & {
  /** The recording (RecorderStartConfig.meetingId) of the capture that sent it, when known. Main
   *  ignores an event of an earlier capture that arrives after its recording was saved. */
  meetingId?: string
}

/** Live audio levels pushed to the UI during a recording: min(1, RMS * 3) over ~120 ms of samples
 *  (the Settings level check uses the same scale). */
export interface LevelUpdate {
  mic: number
  system: number
}

/** A capture problem, shown as a banner while it lasts and once per recording as a tray
 *  notification. 'micFailed' / 'systemFailed': the track did not open or its device went away (and
 *  could not be re-opened), or for 'systemFailed', Windows moved the default output and the capture
 *  could not follow it; 'micFallback': the default mic is recorded instead of the chosen one;
 *  'micFlat' / 'systemFlat': the track has been near-silent too long; 'outputSplit': calls may play on
 *  another output device than the one recorded (notified only when found at the start);
 *  'allOutputsFallback': all output devices were asked for, but only the Windows default output device
 *  is recorded (the mode is not supported here);
 *  'writeFailed': a track's file can no longer be written (a full disk, a drive that went away), so
 *  the audio is not saved any more (stays until Stop; its notification is the recorder's own notice);
 *  'startFailed': the recording could not start (stays until the next start, or until dismissed). */
export type CaptureAlertKind =
  | 'micFailed'
  | 'systemFailed'
  | 'micFallback'
  | 'micFlat'
  | 'systemFlat'
  | 'outputSplit'
  | 'allOutputsFallback'
  | 'writeFailed'
  | 'startFailed'

/** The alerts raised by the live track watch during a recording. */
export type TrackWarningKind = Exclude<CaptureAlertKind, 'startFailed'>

/** Windows has two default outputs: the "Default Device", which Cadence records (its loopback), and
 *  the "Default Communications Device", where call apps often play. When they are different devices,
 *  their names: the other side of a call may not be recorded. */
export interface OutputSplit {
  /** The default communications output. */
  call: string
  /** The default output, which is recorded. */
  recorded: string
}

export interface CaptureAlert {
  /** Unique per recording and kind: the key a dismissed banner is remembered by. */
  id: string
  kind: CaptureAlertKind
  /** Device label or error text from the system (never transcript content); for 'startFailed', the
   *  reason shown in the message. */
  detail?: string
  /** 'outputSplit': the two devices, named in the message. */
  split?: OutputSplit
}

export interface TranscriptSegment {
  speaker: string // 'me' | 'them' | 'spk_1' ...
  start: number
  end: number
  text: string
}

/** Some chunks of the recording failed in speech recognition: the transcript has gaps there. */
export interface TranscriptPartial {
  failedChunks: number
  totalChunks: number
  /** [startSec, endSec] of each failed chunk, in recording time. */
  failedRanges: [number, number][]
}

export interface TranscriptFile {
  language: string | null
  durationSec: number
  diarized: boolean
  engine: string
  createdAt: string
  /** Set only when part of the recording could not be recognized. Absent in older files. */
  partial?: TranscriptPartial
  /** Speaker detection used every speaker slot it has (Nemotron: 8): more people may have spoken
   *  than it could tell apart. Absent otherwise. */
  speakerSlotsFull?: boolean
  segments: TranscriptSegment[]
  text: string
}

export type MlStatus = 'idle' | 'setup' | 'starting' | 'ready' | 'error'

export interface MlState {
  status: MlStatus
  message: string
  /** Device the speech recognition (ONNX) worker really runs on, known once its model has loaded.
   *  null while it is starting, loading or stopped, or when it can't be determined. */
  asrResolvedDevice: 'cuda' | 'cpu' | null
  progress: number | null // 0..1 during setup, else null
}

export type JobKind = 'transcript' | 'diarizedTranscript' | 'notes' | 'title'

/** What making one title gave: the title, or why there is none (translated, for the window).
 *  kept: no new title was written, the meeting keeps the one it has (it has a title, or it was
 *  renamed while the request ran). tooShort: the meeting has too little text to name, the date
 *  stays. */
export type TitleResult =
  | { ok: true; title: string; kept?: boolean }
  | { ok: false; error: string; tooShort?: boolean }

/** How far the one-off titling of older meetings is (pushed to the window while it runs). */
export interface TitleBackfillProgress {
  done: number
  total: number
  titled: number
  failed: number
}

/** What the one-off titling of older meetings did. */
export interface TitleBackfillResult extends TitleBackfillProgress {
  /** Left as they are: too little text to make a title from, or a title given meanwhile. */
  skipped: number
  cancelled: boolean
  /** It stopped early after failures in a row: the last error (translated), e.g. no balance left. */
  stoppedBy?: string
}

/** The one-off titling as the main process keeps it: the window reads it when Settings opens, and
 *  every change is pushed to it. */
export interface TitleBackfillState {
  running: boolean
  /** While it runs: how far it is. */
  progress: TitleBackfillProgress | null
  /** What the last run did, until the next one starts. */
  result: TitleBackfillResult | null
  /** The last run did not start or broke off: why (translated). */
  error: string | null
}

export interface JobProgress {
  meetingId: string
  kind: JobKind
  status: ArtifactStatus
  message: string
  /** 0..1 fractional progress for long, chunked steps (CPU/ONNX transcription). Absent = indeterminate. */
  percent?: number
}
