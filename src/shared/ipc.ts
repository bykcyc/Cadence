// Central registry of IPC channel names + event payload types.
// Shared between the main process (handlers) and preload (invokers).

export const IPC = {
  // settings
  settingsGet: 'settings:get',
  settingsSet: 'settings:set',
  chooseRecordsDir: 'app:chooseRecordsDir',
  getVersion: 'app:getVersion',
  copyText: 'app:copyText',
  openLogs: 'app:openLogs',
  openExternal: 'app:openExternal', // open an https URL in the default browser
  llmGetModels: 'llm:getModels', // (apiKey) -> LlmModelInfo[] (OpenRouter catalog)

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
  jobProgressEvent: 'job:progress', // main -> renderer (push)
  readArtifact: 'meetings:readArtifact', // (meetingId, relPath) -> JSON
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
