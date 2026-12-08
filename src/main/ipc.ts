import { ipcMain, BrowserWindow, dialog, app, clipboard, shell, type IpcMainInvokeEvent } from 'electron'
import { IPC } from '@shared/ipc'
import { getSettings, setSettings } from './settings'
import { sanitizeSettingsPatch, secretPatch, secretTail, toPublicSettings } from './settings-public'
import { syncAutoStartFromSettings } from './autostart'
import { applyThemeToWindow } from './windows'
import { recordingStore } from './state'
import { startRecording, stopRecording, toggleRecording, registerRecorderIpc, isLiveMeeting } from './recording'
import {
  listMeetings,
  getMeeting,
  renameMeeting,
  setProcessed,
  setSpeakerLabels,
  readArtifact,
  readTextArtifact,
  openRecordsFolder,
  openMeetingFolder,
  ensureRecordsDir,
  deleteMeeting,
  deleteMeetingPermanently
} from './meetings'
import { asrIdleChanged, getMlState, stopAsrWorker, stopDiarizationWorker, stopWorker } from './ml-manager'
import { runTranscription } from './jobs/transcribe'
import { runNotes } from './jobs/notes'
import { isBusy } from './jobs/busy'
import {
  backfillNotStarted,
  backfillRunning,
  backfillState,
  backfillTitles,
  cancelBackfill,
  makeTitle,
  onBackfillState,
  untitledMeetings
} from './jobs/title'
import { providerLabel } from './providers/llm-errors'
import { cleanSecret, currentApiKey, currentModel } from '@shared/notes'
import { customServerLabel, llmSetupProblem } from '@shared/llm'
import { customModels } from './providers/custom-models'
import { startWatcher } from './watcher'
import { restartLocalApi } from './local-api'
import { getDictationState, applyDictationBindings } from './dictation'
import { applyOverlaySettings } from './overlay'
import { getHistory, clearHistory } from './dictation-history'
import { beginCapture, endCapture } from './hotkeys'
import { log, openLogs } from './logger'
import { broadcast } from './broadcast'
import { mt } from './i18n'
import { isMeetingId } from '@shared/meeting-id'
import type { LlmModelInfo, Meeting, PublicSettings, TitleBackfillResult, TitleResult } from '@shared/types'

/** A meeting the window may transcribe or rename: a real meeting id, and not the recording that is
 *  running or being saved (the window keeps those buttons off; this is the check behind them). */
function assertEditable(id: unknown): asserts id is string {
  if (!isMeetingId(id)) throw new Error('invalid meeting id')
  if (isLiveMeeting(id)) throw new Error(mt('meeting.liveBlocked'))
}

function focusedWindow(): BrowserWindow {
  return BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
}

/** The window that asked: its dialogs are modal to it, so it cannot be clicked again meanwhile. */
function windowOf(e: IpcMainInvokeEvent): BrowserWindow {
  return BrowserWindow.fromWebContents(e.sender) ?? focusedWindow()
}

export function registerIpc(): void {
  registerRecorderIpc()

  // ML worker + transcription
  ipcMain.handle(IPC.mlGet, () => getMlState())
  ipcMain.handle(
    IPC.transcribeRun,
    (_e, id: string, opts: { diarize?: boolean; numSpeakers?: number }) => {
      assertEditable(id)
      const n = opts?.numSpeakers
      return runTranscription(id, !!opts?.diarize, {
        numSpeakers: typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= 20 ? n : undefined,
        autoTitle: true
      })
    }
  )
  ipcMain.handle(IPC.notesRun, (_e, id: string) => {
    assertEditable(id)
    return runNotes(id, { autoTitle: true })
  })
  // "Make the title again": also over a title the user typed (they asked for it).
  ipcMain.handle(IPC.titleRun, (_e, id: string): Promise<TitleResult> => {
    assertEditable(id)
    return makeTitle(id, { force: true })
  })
  // The one-off for meetings recorded before automatic titles: asks first (it sends a part of each
  // transcript to the provider, one paid request per meeting), then names them one at a time. How it
  // goes is pushed as TitleBackfillState; the window shows only that.
  // One question at a time: a second click while it is open (or while a run goes on) starts nothing.
  let backfillAsking = false
  ipcMain.handle(IPC.titleBackfill, async (e): Promise<TitleBackfillResult | null> => {
    if (backfillRunning()) throw new Error(mt('title.busy'))
    if (backfillAsking) return null
    backfillAsking = true
    let list: Meeting[]
    try {
      list = await untitledMeetings()
      if (list.length === 0) {
        const none: TitleBackfillResult = { done: 0, total: 0, titled: 0, failed: 0, skipped: 0, cancelled: false }
        backfillNotStarted({ result: none })
        return none
      }
      // Without a key or a model every request would fail: say so before the question, not after it.
      const s = getSettings()
      const problem = llmSetupProblem(s, currentApiKey(s), currentModel(s))
      if (problem) {
        backfillNotStarted({ error: mt(problem) })
        return null
      }
      const res = await dialog.showMessageBox(windowOf(e), {
        type: 'question',
        buttons: [mt('dialog.cancel'), mt('title.backfillGo')],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        message: mt('title.backfillQuestion', { n: list.length }),
        detail: mt('title.backfillDetail', {
          provider: s.notesProvider === 'custom' ? customServerLabel(s.customLlmUrl) : providerLabel(s.notesProvider),
          model: currentModel(s)
        })
      })
      if (res.response !== 1) return null
    } finally {
      backfillAsking = false
    }
    if (backfillRunning()) return null // started meanwhile: one run at a time
    return backfillTitles(list)
  })
  ipcMain.handle(IPC.titleBackfillCancel, () => cancelBackfill())
  ipcMain.handle(IPC.titleBackfillState, () => backfillState())
  onBackfillState((s) => broadcast(IPC.titleBackfillStateEvent, s))

  // ---- dictation ----
  ipcMain.handle(IPC.dictationGetState, () => getDictationState())
  ipcMain.handle(IPC.dictationHistoryGet, () => getHistory())
  ipcMain.handle(IPC.dictationHistoryClear, () => clearHistory())
  let captureResolve: ((b: { keys: number[]; label: string } | null) => void) | null = null
  ipcMain.handle(
    IPC.hotkeyCaptureBegin,
    () =>
      new Promise<{ keys: number[]; label: string } | null>((resolve) => {
        // A capture started from another hotkey field ends the previous one (it gets null).
        const previous = captureResolve
        captureResolve = resolve
        previous?.(null)
        beginCapture((b) => {
          endCapture()
          const r = captureResolve
          captureResolve = null
          r?.(b)
        })
      })
  )
  ipcMain.handle(IPC.hotkeyCaptureCancel, () => {
    endCapture()
    if (captureResolve) {
      const r = captureResolve
      captureResolve = null
      r(null)
    }
  })
  ipcMain.handle(IPC.readArtifact, (_e, id: string, relPath: string) => readArtifact(id, relPath))
  ipcMain.handle(IPC.readTextArtifact, (_e, id: string, relPath: string) => readTextArtifact(id, relPath))
  ipcMain.handle(IPC.setSpeakerLabels, (_e, id: string, labels: Record<string, string>) =>
    setSpeakerLabels(id, labels)
  )

  // ---- settings ----
  // The window gets the settings without the secrets (only their last 4 characters), and cannot
  // change a secret through settings:set (see settings-public.ts).
  ipcMain.handle(IPC.settingsGet, (): PublicSettings => toPublicSettings(getSettings()))
  ipcMain.handle(IPC.settingsSet, async (_e, raw: unknown): Promise<PublicSettings> => {
    const { patch, dropped } = sanitizeSettingsPatch(raw, getSettings())
    if (dropped.length) log('warn', `settings: not applied from the window: ${dropped.join(', ')}`)
    const next = setSettings(patch)
    if ('autoStart' in patch || 'startMinimized' in patch) {
      syncAutoStartFromSettings(next.autoStart, next.startMinimized)
    }
    if ('theme' in patch) applyThemeToWindow(next.theme)
    if ('overlayPosition' in patch || 'overlayOpacity' in patch) applyOverlaySettings()
    if ('localApiEnabled' in patch || 'localApiPort' in patch) restartLocalApi()
    // Switching ASR device (cpu/gpu): stop the worker so the next transcription respawns the chosen one.
    if ('asrDevice' in patch) stopWorker()
    else if ('asrModel' in patch || 'asrChunking' in patch || 'asrQuant' in patch) stopAsrWorker()
    else if ('asrIdleUnloadMin' in patch) asrIdleChanged()
    if ('diarEngine' in patch) stopDiarizationWorker()
    if (
      'dictateHotkey' in patch ||
      'polishHotkey' in patch ||
      'translateHotkey' in patch ||
      'dictationEnabled' in patch ||
      'ttsHotkey' in patch ||
      'ttsEnabled' in patch
    ) {
      applyDictationBindings()
    }
    return toPublicSettings(next)
  })
  ipcMain.handle(IPC.settingsSetSecret, (_e, update: unknown): PublicSettings => {
    const patch = secretPatch(getSettings(), update)
    if (!patch) throw new Error('invalid secret')
    const next = setSettings(patch)
    // Which secret changed, and its last 4 characters: enough to match a 401 in the log to a key.
    if ('hfToken' in patch) {
      log('info', `settings: Hugging Face token ${next.hfToken ? `set (…${secretTail(next.hfToken)})` : 'removed'}`)
    } else {
      const provider = (update as { provider: string }).provider as keyof typeof next.notesApiKeys
      const key = next.notesApiKeys?.[provider]
      log('info', `settings: ${provider} API key ${key ? `set (…${secretTail(key)})` : 'removed'}`)
    }
    return toPublicSettings(next)
  })
  ipcMain.handle(IPC.getVersion, () => app.getVersion())
  // Async since Electron 44: the window's copy resolves once the text is on the clipboard.
  ipcMain.handle(IPC.copyText, async (_e, text: unknown) => {
    if (typeof text === 'string') await clipboard.writeText(text)
  })
  ipcMain.handle(IPC.openLogs, () => openLogs())
  ipcMain.handle(IPC.openExternal, (_e, url: string) => {
    if (typeof url === 'string' && /^https:\/\//i.test(url)) void shell.openExternal(url)
  })
  // Fetch the list of available models from OpenRouter, with the stored OpenRouter key if there is
  // one (the window never has it). With 'custom': the models of the user's own server (GET /models
  // next to its chat address), with its key if one is set.
  ipcMain.handle(
    IPC.llmGetModels,
    async (_e, provider?: unknown): Promise<{ models?: LlmModelInfo[]; error?: string }> => {
      if (provider === 'custom') return customModels()
      const apiKey = cleanSecret(getSettings().notesApiKeys?.openrouter)
      try {
        // The catalog is public: the key is sent only if present (no key needed to browse).
        const res = await fetch('https://openrouter.ai/api/v1/models', {
          headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
          signal: AbortSignal.timeout(20_000)
        })
        if (!res.ok) return { error: `HTTP ${res.status}` }
        const data = (await res.json()) as {
          data?: {
            id?: string
            name?: string
            context_length?: number
            pricing?: { prompt?: string; completion?: string }
          }[]
        }
        // Per-token price string to USD per 1M tokens; negative (-1 = variable, routers) to null.
        const perM = (v: string | undefined): number | null => {
          const n = Number(v)
          return v !== undefined && Number.isFinite(n) && n >= 0 ? n * 1_000_000 : null
        }
        const models: LlmModelInfo[] = []
        for (const m of data.data ?? []) {
          if (typeof m.id !== 'string' || !m.id) continue
          models.push({
            id: m.id,
            name: typeof m.name === 'string' && m.name ? m.name : m.id,
            contextLength: typeof m.context_length === 'number' ? m.context_length : null,
            promptPrice: perM(m.pricing?.prompt),
            completionPrice: perM(m.pricing?.completion)
          })
        }
        models.sort((a, b) => a.id.localeCompare(b.id))
        return { models }
      } catch (e) {
        return { error: e instanceof Error ? e.message : String(e) }
      }
    }
  )
  // The only way the records folder changes from the window (sanitizeSettingsPatch leaves it out).
  ipcMain.handle(IPC.chooseRecordsDir, async (e) => {
    // Opens at the current folder: since Electron 43 a dialog without defaultPath opens Downloads.
    const res = await dialog.showOpenDialog(windowOf(e), {
      defaultPath: getSettings().recordsDir,
      properties: ['openDirectory', 'createDirectory']
    })
    if (res.canceled || res.filePaths.length === 0) return null
    const dir = res.filePaths[0]
    setSettings({ recordsDir: dir })
    await ensureRecordsDir()
    startWatcher()
    broadcast(IPC.meetingsChangedEvent)
    return dir
  })

  // ---- recording control ----
  ipcMain.handle(IPC.recordingGet, () => recordingStore.get())
  ipcMain.handle(IPC.recordingStart, () => startRecording())
  ipcMain.handle(IPC.recordingStop, () => stopRecording())
  ipcMain.handle(IPC.recordingToggle, () => toggleRecording())

  // ---- meetings ----
  ipcMain.handle(IPC.meetingsList, () => listMeetings())
  ipcMain.handle(IPC.meetingsGet, (_e, id: string) => getMeeting(id))
  ipcMain.handle(IPC.meetingsRename, async (_e, id: string, title: string) => {
    assertEditable(id)
    const m = await renameMeeting(id, typeof title === 'string' ? title : '')
    broadcast(IPC.meetingsChangedEvent)
    return m
  })
  ipcMain.handle(IPC.meetingsSetProcessed, async (_e, id: string, processed: boolean) => {
    const m = await setProcessed(id, processed === true, 'app')
    broadcast(IPC.meetingsChangedEvent)
    return m
  })
  ipcMain.handle(IPC.openRecordsFolder, () => openRecordsFolder())
  ipcMain.handle(IPC.openMeetingFolder, (_e, id: string) => openMeetingFolder(id))
  ipcMain.handle(IPC.meetingsDelete, async (e, id: string) => {
    if (!isMeetingId(id)) return false
    const win = windowOf(e)
    // Not the recording in progress, and not a meeting a job works on: the job would write into a
    // folder that is gone. The window keeps Delete off for both; this is the check behind it, also
    // done again after the question (a job may have started while it was open).
    const blocked = (): string | null =>
      isLiveMeeting(id) ? mt('meeting.deleteLive') : isBusy(id) ? mt('meeting.deleteBusy') : null
    const tellBlocked = async (why: string): Promise<false> => {
      await dialog.showMessageBox(win, { type: 'info', buttons: ['OK'], noLink: true, message: why })
      return false
    }
    const before = blocked()
    if (before) return tellBlocked(before)
    const res = await dialog.showMessageBox(win, {
      type: 'warning',
      buttons: [mt('dialog.cancel'), mt('dialog.delete')],
      defaultId: 1,
      cancelId: 0,
      noLink: true,
      message: mt('dialog.deleteTitle'),
      detail: mt('dialog.deleteDetail', { id })
    })
    if (res.response !== 1) return false
    const after = blocked()
    if (after) return tellBlocked(after)
    const trashError = await deleteMeeting(id)
    if (trashError) {
      // A folder on a network share has no Recycle Bin, and a file still open blocks it too: offer
      // to delete it for good instead, with Cancel as the default.
      const again = await dialog.showMessageBox(win, {
        type: 'warning',
        buttons: [mt('dialog.cancel'), mt('meeting.deletePermanent')],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        message: mt('meeting.deleteFailed'),
        detail: mt('meeting.deletePermanentDetail', { error: trashError })
      })
      if (again.response !== 1) return false
      const blockedNow = blocked()
      if (blockedNow) return tellBlocked(blockedNow)
      const error = await deleteMeetingPermanently(id)
      if (error) {
        await dialog.showMessageBox(win, {
          type: 'error',
          buttons: ['OK'],
          noLink: true,
          message: mt('meeting.deleteError'),
          detail: error
        })
        broadcast(IPC.meetingsChangedEvent) // part of the folder may be gone already
        return false
      }
    }
    broadcast(IPC.meetingsChangedEvent)
    return true
  })

  // ---- push events to renderers ----
  recordingStore.on('change', (state) => broadcast(IPC.recordingStateEvent, state))
}
