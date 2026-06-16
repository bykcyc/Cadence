import Store from 'electron-store'
import { app } from 'electron'
import { join, dirname, basename } from 'node:path'
import { watch, readFileSync, type FSWatcher } from 'node:fs'
import type { AppSettings } from '@shared/types'
import { DEFAULT_NOTES_PROMPT } from '@shared/notes'
import { DEFAULT_POLISH_PROMPT } from '@shared/dictation'
import { UiohookKey } from 'uiohook-napi'
import { log } from './logger'

function defaultRecordsDir(): string {
  // Clean per-user default for fresh installs: C:\Users\<user>\Documents\Cadence\Records.
  // (Existing users keep whatever recordsDir is already stored in their settings.)
  return join(app.getPath('documents'), 'Cadence', 'Records')
}

let store: Store<AppSettings>
let reloadCb: (() => void) | null = null
// Exact bytes of settings.json as WE last knew them. Used to tell our own writes (which we should
// ignore) from a write by another process (which we must reload). See watchSettings().
let lastSeenRaw: string | null = null
let watcher: FSWatcher | null = null
let reloadTimer: ReturnType<typeof setTimeout> | null = null

// The Store is reconstructed (not just re-read) on an external change, so keep the defaults in one
// place. Building it in a function (rather than a module const) keeps app.getPath() lazy and the
// object literal in `new Store<AppSettings>({...})` position, so literal types narrow correctly.
function makeStore(): Store<AppSettings> {
  return new Store<AppSettings>({
    name: 'settings',
    defaults: {
      recordsDir: defaultRecordsDir(),
      autoStart: true,
      startMinimized: true,
      micDeviceId: null,
      outputDeviceId: null,
      audioFormat: 'flac',
      keepMixed: true,
      captureSampleRate: 48000,
      theme: 'system',
      language: 'system',
      hfToken: null,
      mlPythonPath: null,
      // ASR device: 'cpu' is the lightweight default (ONNX, no GPU/PyTorch). 'gpu' uses
      // onnxruntime-gpu (~7× faster on long meetings, larger one-time install). Diarization = NeMo.
      asrDevice: 'cpu',
      denoiseEnabled: false, // DPDFNet speech enhancement before ASR (opt-in)
      notesProvider: 'deepseek',
      notesModels: {},
      notesApiKey: null,
      notesApiKeys: {},
      notesPrompt: DEFAULT_NOTES_PROMPT,
      autoTranscribe: false,
      autoDiarize: false,
      autoNotes: false,
      dictationEnabled: true,
      dictateHotkey: {
        keys: [UiohookKey.Ctrl, UiohookKey.Space],
        mode: 'hold',
        label: 'Ctrl + Space'
      },
      polishHotkey: {
        keys: [UiohookKey.Ctrl, UiohookKey.Shift, UiohookKey.Space],
        mode: 'hold',
        label: 'Ctrl + Shift + Space'
      },
      translateHotkey: {
        keys: [UiohookKey.Ctrl, UiohookKey.Alt, UiohookKey.Space],
        mode: 'hold',
        label: 'Ctrl + Alt + Space'
      },
      dictationOutput: 'insert',
      dictationRestoreClipboard: true,
      dictationPolishPrompt: DEFAULT_POLISH_PROMPT,
      dictationTranslateLang: 'English',
      dictationHistoryLimit: 5,
      overlayPosition: 'bottom',
      overlayOpacity: 1,
      ttsEnabled: true,
      ttsHotkey: {
        keys: [UiohookKey.Ctrl, UiohookKey.Alt, UiohookKey.R],
        mode: 'toggle',
        label: 'Ctrl + Alt + R'
      },
      ttsLang: 'auto',
      ttsVoice: 'ru-RU-SvetlanaNeural',
      ttsSpeed: 1.0,
      localApiEnabled: true,
      localApiPort: 47800,
      onboardingDone: false
    }
  })
}

/** Register a callback fired when the store is reloaded because ANOTHER process changed
 *  settings.json on disk (see watchSettings). Lets live state — e.g. dictation hotkey bindings —
 *  re-sync. The API key/model are always read fresh via getSettings(), so those self-heal too. */
export function onSettingsReloaded(cb: () => void): void {
  reloadCb = cb
}

function readRaw(): string | null {
  try {
    return readFileSync(store.path, 'utf8')
  } catch {
    return null
  }
}

// Watch settings.json for changes made by a DIFFERENT process and reload the in-memory store, so a
// lingering/old instance can never keep serving stale settings (e.g. an out-of-date API key) after
// the user changes them elsewhere. We watch the parent directory, not the file: electron-store
// writes atomically via temp-file + rename, which breaks an fs.watch bound to the original inode.
function watchSettings(): void {
  try {
    const file = basename(store.path)
    watcher?.close()
    watcher = watch(dirname(store.path), (_event, filename) => {
      if (filename && filename !== file) return
      if (reloadTimer) clearTimeout(reloadTimer)
      reloadTimer = setTimeout(reloadIfChanged, 150) // coalesce the burst of events one write emits
    })
  } catch (e) {
    log('warn', 'settings: file watch unavailable:', e instanceof Error ? e.message : String(e))
  }
}

function reloadIfChanged(): void {
  const raw = readRaw()
  if (raw === null || raw === lastSeenRaw) return // our own write, or no real change → ignore
  store = makeStore() // reconstruct so the in-memory cache is read fresh from disk (like at startup)
  lastSeenRaw = readRaw()
  log('info', 'settings: reloaded — settings.json was changed by another process')
  try {
    reloadCb?.()
  } catch (e) {
    log('warn', 'settings: reload handler failed:', e instanceof Error ? e.message : String(e))
  }
}

export function initSettings(): void {
  store = makeStore()
  // Diagnostic: the exact userData + settings file this process uses, and the loaded deepseek key
  // tail — to catch a data-dir mismatch (e.g. sandbox redirect) where the app reads a different file.
  const dk = store.store.notesApiKeys?.deepseek
  log('info', `settings: userData=${app.getPath('userData')} file=${store.path} deepseekTail=${dk ? '…' + dk.slice(-4) : 'none'}`)
  // Migrate the legacy single API key into the per-provider map, then clear it so this runs
  // only ONCE. Otherwise, after the user deletes their last per-provider key (which empties the
  // map back to {}), the next launch would re-migrate and resurrect the deleted key.
  const legacyKey = store.get('notesApiKey')
  if (legacyKey) {
    if (Object.keys(store.get('notesApiKeys') ?? {}).length === 0) {
      store.set('notesApiKeys', { [store.get('notesProvider')]: legacyKey })
    }
    store.set('notesApiKey', null)
  }

  // Migrate the old asrEngine setting (nemo/onnx) to asrDevice (gpu/cpu), once. 'onnx' was the
  // lightweight CPU engine → 'cpu'; 'nemo' was the GPU engine → 'gpu' (now ONNX-on-GPU). Users who
  // never chose one fall through to the 'cpu' default.
  const legacyStore = store as unknown as { get(k: string): unknown; delete(k: string): void }
  const legacyEngine = legacyStore.get('asrEngine')
  if (legacyEngine === 'nemo' || legacyEngine === 'onnx') {
    store.set('asrDevice', legacyEngine === 'nemo' ? 'gpu' : 'cpu')
    legacyStore.delete('asrEngine')
  }

  // Migrate the legacy single notesModel into the per-provider map, then drop it. OpenRouter model
  // ids look like "vendor/model", so route those to openrouter; everything else to the active
  // provider. (This unmangles the old bug where switching provider left the wrong model behind.)
  const legacyModel = legacyStore.get('notesModel')
  if (typeof legacyModel === 'string' && legacyModel) {
    if (Object.keys(store.get('notesModels') ?? {}).length === 0) {
      const target = legacyModel.includes('/') ? 'openrouter' : store.get('notesProvider')
      store.set('notesModels', { [target]: legacyModel })
    }
    legacyStore.delete('notesModel')
  }

  lastSeenRaw = readRaw()
  watchSettings()
}

export function getSettings(): AppSettings {
  return store.store
}

export function getSetting<K extends keyof AppSettings>(key: K): AppSettings[K] {
  return store.get(key)
}

export function setSettings(patch: Partial<AppSettings>): AppSettings {
  store.set(patch)
  // Remember the exact bytes we just wrote so our OWN watch event is recognised and ignored.
  lastSeenRaw = readRaw()
  return store.store
}

export function getRecordsDir(): string {
  return store.get('recordsDir')
}
