// Central registry of IPC channel names + event payload types.
// Shared between the main process (handlers) and preload (invokers).

export const IPC = {
  // settings
  settingsGet: 'settings:get',
  settingsSet: 'settings:set',
  settingsSetSecret: 'settings:setSecret', // (SecretUpdate) -> PublicSettings; secrets are write-only
  chooseRecordsDir: 'app:chooseRecordsDir',
  getVersion: 'app:getVersion',
  copyText: 'app:copyText',
  openLogs: 'app:openLogs',
  openExternal: 'app:openExternal', // open an https URL in the default browser
  llmGetModels: 'llm:getModels', // () -> LlmModelInfo[] (OpenRouter catalog, with the stored key)

  // recording control (UI/tray -> main orchestrator)
  recordingGet: 'recording:get',
  recordingStart: 'recording:start',
  recordingStop: 'recording:stop',
  recordingToggle: 'recording:toggle',
  recordingStateEvent: 'recording:state', // main -> renderer (push)

  // ML worker + transcription
  mlGet: 'ml:get',
  mlStatusEvent: 'ml:status', // main -> renderer (push)
  transcribeRun: 'transcribe:run', // (meetingId, { diarize })
  notesRun: 'notes:run', // (meetingId)
  titleRun: 'title:run', // (meetingId) -> TitleResult: make the title again, also over one typed by the user
  titleBackfill: 'title:backfill', // () -> TitleBackfillResult | null: titles for every meeting still named by its date
  titleBackfillCancel: 'title:backfillCancel',
  titleBackfillState: 'title:backfillState', // () -> TitleBackfillState
  titleBackfillStateEvent: 'title:backfillStateChanged', // main -> renderer (push): TitleBackfillState
  jobProgressEvent: 'job:progress', // main -> renderer (push)
  readArtifact: 'meetings:readArtifact', // (meetingId, relPath) -> JSON
  readTextArtifact: 'meetings:readText', // (meetingId, relPath) -> string | null (notes.md)
  setSpeakerLabels: 'meetings:setSpeakers', // (meetingId, labels)

  // meetings
  meetingsList: 'meetings:list',
  meetingsGet: 'meetings:get',
  meetingsRename: 'meetings:rename',
  meetingsSetProcessed: 'meetings:setProcessed',
  meetingsDelete: 'meetings:delete',
  openRecordsFolder: 'app:openRecordsFolder',
  openMeetingFolder: 'meetings:openFolder',
  meetingsChangedEvent: 'meetings:changed', // main -> renderer (push)

  // dictation (push-to-talk voice typing)
  dictationStateEvent: 'dictation:state', // main -> overlay/UI (push)
  dictationGetState: 'dictation:getState',
  dictationCaptureStart: 'dictation:capture-start', // main -> recorder renderer
  dictationCaptureStop: 'dictation:capture-stop', // main -> recorder renderer
  dictationCaptureCut: 'dictation:capture-cut', // main -> recorder renderer (end a segment, keep recording)
  dictationAudio: 'dictation:audio', // recorder renderer -> main (16k mono wav)
  dictationLevel: 'dictation:level', // recorder renderer -> main -> overlay (live mic RMS 0..1)
  dictationCaptureError: 'dictation:capture-error', // recorder renderer -> main
  dictationCaptureFallback: 'dictation:capture-fallback', // recorder renderer -> main (default mic recorded instead)
  hotkeyCaptureBegin: 'hotkey:captureBegin', // UI -> main, resolves with captured binding
  hotkeyCaptureCancel: 'hotkey:captureCancel',
  dictationHistoryGet: 'dictation:historyGet',
  dictationHistoryClear: 'dictation:historyClear',

  // read-aloud (TTS): main -> renderer plays MP3 bytes; renderer -> main on end
  ttsPlay: 'tts:play',
  ttsStop: 'tts:stop',
  ttsEnded: 'tts:ended',

  // recorder capture bridge (main <-> recorder renderer)
  recorderReady: 'recorder:ready', // renderer -> main: capture bridge registered
  recorderStart: 'recorder:start',
  recorderStop: 'recorder:stop',
  recorderChunk: 'recorder:chunk',
  recorderEvent: 'recorder:event',
  levelEvent: 'recording:level', // main -> renderer (push live levels)
  captureAlertsGet: 'recording:alertsGet', // -> CaptureAlert[] (dead or silent tracks, failed start)
  captureAlertsEvent: 'recording:alerts' // main -> renderer (push CaptureAlert[] on every change)
} as const

export type IpcChannel = (typeof IPC)[keyof typeof IPC]
