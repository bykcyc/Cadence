import { contextBridge, ipcRenderer } from 'electron'
import { IPC } from '@shared/ipc'
import type {
  CaptureAlert,
  DictationAudioMeta,
  DictationCaptureCommand,
  DictationCaptureFailure,
  DictationCaptureFallback,
  DictationCaptureStart,
  DictationHistoryItem,
  DictationState,
  JobProgress,
  LevelUpdate,
  LlmModelInfo,
  Meeting,
  MlState,
  PublicSettings,
  RecorderEvent,
  RecorderStartConfig,
  RecorderTrack,
  RecordingState,
  SecretUpdate,
  SettingsPatch,
  TitleBackfillResult,
  TitleBackfillState,
  TitleResult
} from '@shared/types'

const api = {
  settings: {
    get: (): Promise<PublicSettings> => ipcRenderer.invoke(IPC.settingsGet),
    set: (patch: SettingsPatch): Promise<PublicSettings> => ipcRenderer.invoke(IPC.settingsSet, patch),
    /** Stores a secret (an API key, the HF token); it is never read back, only its last 4 characters. */
    setSecret: (update: SecretUpdate): Promise<PublicSettings> => ipcRenderer.invoke(IPC.settingsSetSecret, update),
    chooseRecordsDir: (): Promise<string | null> => ipcRenderer.invoke(IPC.chooseRecordsDir)
  },
  recording: {
    get: (): Promise<RecordingState> => ipcRenderer.invoke(IPC.recordingGet),
    start: (): Promise<void> => ipcRenderer.invoke(IPC.recordingStart),
    stop: (): Promise<void> => ipcRenderer.invoke(IPC.recordingStop),
    toggle: (): Promise<void> => ipcRenderer.invoke(IPC.recordingToggle),
    onState: (cb: (state: RecordingState) => void): (() => void) => {
      const listener = (_e: unknown, state: RecordingState): void => cb(state)
      ipcRenderer.on(IPC.recordingStateEvent, listener)
      return () => ipcRenderer.removeListener(IPC.recordingStateEvent, listener)
    }
  },
  meetings: {
    list: (): Promise<Meeting[]> => ipcRenderer.invoke(IPC.meetingsList),
    get: (id: string): Promise<Meeting | null> => ipcRenderer.invoke(IPC.meetingsGet, id),
    rename: (id: string, title: string): Promise<Meeting | null> =>
      ipcRenderer.invoke(IPC.meetingsRename, id, title),
    setProcessed: (id: string, processed: boolean): Promise<Meeting | null> =>
      ipcRenderer.invoke(IPC.meetingsSetProcessed, id, processed),
    delete: (id: string): Promise<boolean> => ipcRenderer.invoke(IPC.meetingsDelete, id),
    openFolder: (id: string): Promise<void> => ipcRenderer.invoke(IPC.openMeetingFolder, id),
    readArtifact: <T = unknown>(id: string, relPath: string): Promise<T | null> =>
      ipcRenderer.invoke(IPC.readArtifact, id, relPath),
    /** A text file of the meeting (notes.md), or null when it cannot be read. */
    readText: (id: string, relPath: string): Promise<string | null> =>
      ipcRenderer.invoke(IPC.readTextArtifact, id, relPath),
    setSpeakers: (id: string, labels: Record<string, string>): Promise<Meeting | null> =>
      ipcRenderer.invoke(IPC.setSpeakerLabels, id, labels),
    onChanged: (cb: () => void): (() => void) => {
      const listener = (): void => cb()
      ipcRenderer.on(IPC.meetingsChangedEvent, listener)
      return () => ipcRenderer.removeListener(IPC.meetingsChangedEvent, listener)
    }
  },
  ml: {
    get: (): Promise<MlState> => ipcRenderer.invoke(IPC.mlGet),
    onStatus: (cb: (s: MlState) => void): (() => void) => {
      const listener = (_e: unknown, s: MlState): void => cb(s)
      ipcRenderer.on(IPC.mlStatusEvent, listener)
      return () => ipcRenderer.removeListener(IPC.mlStatusEvent, listener)
    }
  },
  transcription: {
    run: (id: string, opts: { diarize?: boolean; numSpeakers?: number }): Promise<void> =>
      ipcRenderer.invoke(IPC.transcribeRun, id, opts),
    runNotes: (id: string): Promise<void> => ipcRenderer.invoke(IPC.notesRun, id),
    /** Makes the title of a meeting again with the LLM (also over a title typed by the user). */
    runTitle: (id: string): Promise<TitleResult> => ipcRenderer.invoke(IPC.titleRun, id),
    /** Titles for every meeting still named by its date (asks first, in a dialog of the main process);
     *  null when the user said no or it could not start. How it goes: backfillState. */
    backfillTitles: (): Promise<TitleBackfillResult | null> => ipcRenderer.invoke(IPC.titleBackfill),
    cancelBackfill: (): Promise<void> => ipcRenderer.invoke(IPC.titleBackfillCancel),
    backfillState: (): Promise<TitleBackfillState> => ipcRenderer.invoke(IPC.titleBackfillState),
    onBackfillState: (cb: (s: TitleBackfillState) => void): (() => void) => {
      const listener = (_e: unknown, s: TitleBackfillState): void => cb(s)
      ipcRenderer.on(IPC.titleBackfillStateEvent, listener)
      return () => ipcRenderer.removeListener(IPC.titleBackfillStateEvent, listener)
    },
    onProgress: (cb: (p: JobProgress) => void): (() => void) => {
      const listener = (_e: unknown, p: JobProgress): void => cb(p)
      ipcRenderer.on(IPC.jobProgressEvent, listener)
      return () => ipcRenderer.removeListener(IPC.jobProgressEvent, listener)
    }
  },
  app: {
    getVersion: (): Promise<string> => ipcRenderer.invoke(IPC.getVersion),
    openRecordsFolder: (): Promise<void> => ipcRenderer.invoke(IPC.openRecordsFolder),
    copyText: (text: string): Promise<void> => ipcRenderer.invoke(IPC.copyText, text),
    openLogs: (): Promise<void> => ipcRenderer.invoke(IPC.openLogs),
    openExternal: (url: string): Promise<void> => ipcRenderer.invoke(IPC.openExternal, url)
  },
  llm: {
    /** The OpenRouter catalog, or with 'custom' the models of the user's own server. */
    getModels: (provider?: 'openrouter' | 'custom'): Promise<{ models?: LlmModelInfo[]; error?: string }> =>
      ipcRenderer.invoke(IPC.llmGetModels, provider)
  },
  // Live audio levels during recording / mic test (main -> renderer).
  onLevel: (cb: (level: LevelUpdate) => void): (() => void) => {
    const listener = (_e: unknown, level: LevelUpdate): void => cb(level)
    ipcRenderer.on(IPC.levelEvent, listener)
    return () => ipcRenderer.removeListener(IPC.levelEvent, listener)
  },
  // Capture problems shown as banners: dead or silent tracks during a recording, a failed start.
  getCaptureAlerts: (): Promise<CaptureAlert[]> => ipcRenderer.invoke(IPC.captureAlertsGet),
  onCaptureAlerts: (cb: (alerts: CaptureAlert[]) => void): (() => void) => {
    const listener = (_e: unknown, alerts: CaptureAlert[]): void => cb(alerts)
    ipcRenderer.on(IPC.captureAlertsEvent, listener)
    return () => ipcRenderer.removeListener(IPC.captureAlertsEvent, listener)
  },
  // Capture bridge — used only by the recorder module inside the renderer.
  recorder: {
    ready: (): void => ipcRenderer.send(IPC.recorderReady),
    onStart: (cb: (cfg: RecorderStartConfig) => void): (() => void) => {
      const listener = (_e: unknown, cfg: RecorderStartConfig): void => cb(cfg)
      ipcRenderer.on(IPC.recorderStart, listener)
      return () => ipcRenderer.removeListener(IPC.recorderStart, listener)
    },
    onStop: (cb: () => void): (() => void) => {
      const listener = (): void => cb()
      ipcRenderer.on(IPC.recorderStop, listener)
      return () => ipcRenderer.removeListener(IPC.recorderStop, listener)
    },
    // meetingId: the recording the capture belongs to (main drops audio of an earlier capture).
    sendChunk: (track: RecorderTrack, buffer: ArrayBuffer, meetingId: string): void =>
      ipcRenderer.send(IPC.recorderChunk, track, buffer, meetingId),
    sendEvent: (event: RecorderEvent): void => ipcRenderer.send(IPC.recorderEvent, event)
  },
  dictation: {
    // recorder-renderer side (capture). Every command and every WAV carries the session id.
    onCaptureStart: (cb: (cfg: DictationCaptureStart) => void): (() => void) => {
      const listener = (_e: unknown, cfg: DictationCaptureStart): void => cb(cfg)
      ipcRenderer.on(IPC.dictationCaptureStart, listener)
      return () => ipcRenderer.removeListener(IPC.dictationCaptureStart, listener)
    },
    onCaptureCut: (cb: (cmd: DictationCaptureCommand) => void): (() => void) => {
      const listener = (_e: unknown, cmd: DictationCaptureCommand): void => cb(cmd)
      ipcRenderer.on(IPC.dictationCaptureCut, listener)
      return () => ipcRenderer.removeListener(IPC.dictationCaptureCut, listener)
    },
    onCaptureStop: (cb: (cmd: DictationCaptureCommand) => void): (() => void) => {
      const listener = (_e: unknown, cmd: DictationCaptureCommand): void => cb(cmd)
      ipcRenderer.on(IPC.dictationCaptureStop, listener)
      return () => ipcRenderer.removeListener(IPC.dictationCaptureStop, listener)
    },
    sendAudio: (buffer: ArrayBuffer, meta: DictationAudioMeta): void =>
      ipcRenderer.send(IPC.dictationAudio, buffer, meta),
    sendLevel: (level: number): void => ipcRenderer.send(IPC.dictationLevel, level),
    sendError: (failure: DictationCaptureFailure): void =>
      ipcRenderer.send(IPC.dictationCaptureError, failure),
    sendFallback: (fallback: DictationCaptureFallback): void =>
      ipcRenderer.send(IPC.dictationCaptureFallback, fallback),
    // UI side (overlay + settings)
    getState: (): Promise<DictationState> => ipcRenderer.invoke(IPC.dictationGetState),
    onLevel: (cb: (level: number) => void): (() => void) => {
      const listener = (_e: unknown, level: number): void => cb(level)
      ipcRenderer.on(IPC.dictationLevel, listener)
      return () => ipcRenderer.removeListener(IPC.dictationLevel, listener)
    },
    onState: (cb: (s: DictationState) => void): (() => void) => {
      const listener = (_e: unknown, s: DictationState): void => cb(s)
      ipcRenderer.on(IPC.dictationStateEvent, listener)
      return () => ipcRenderer.removeListener(IPC.dictationStateEvent, listener)
    },
    historyGet: (): Promise<DictationHistoryItem[]> => ipcRenderer.invoke(IPC.dictationHistoryGet),
    historyClear: (): Promise<void> => ipcRenderer.invoke(IPC.dictationHistoryClear),
    captureHotkey: (): Promise<{ keys: number[]; label: string } | null> =>
      ipcRenderer.invoke(IPC.hotkeyCaptureBegin),
    cancelHotkeyCapture: (): Promise<void> => ipcRenderer.invoke(IPC.hotkeyCaptureCancel)
  },
  // Read-aloud playback (main window renderer plays the MP3 from the TTS engine).
  tts: {
    onPlay: (cb: (audio: ArrayBuffer) => void): (() => void) => {
      const listener = (_e: unknown, audio: ArrayBuffer): void => cb(audio)
      ipcRenderer.on(IPC.ttsPlay, listener)
      return () => ipcRenderer.removeListener(IPC.ttsPlay, listener)
    },
    onStop: (cb: () => void): (() => void) => {
      const listener = (): void => cb()
      ipcRenderer.on(IPC.ttsStop, listener)
      return () => ipcRenderer.removeListener(IPC.ttsStop, listener)
    },
    sendEnded: (): void => ipcRenderer.send(IPC.ttsEnded)
  }
}

contextBridge.exposeInMainWorld('api', api)

export type TranscriberApi = typeof api
