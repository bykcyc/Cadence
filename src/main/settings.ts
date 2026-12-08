import Store from 'electron-store'
import { app } from 'electron'
import { join, basename } from 'node:path'
import { copyFileSync, renameSync } from 'node:fs'
import type { AppSettings } from '@shared/types'
import { DEFAULT_NOTES_PROMPT } from '@shared/notes'
import { DEFAULT_CUSTOM_CONTEXT } from '@shared/llm'
import { DEFAULT_POLISH_PROMPT } from '@shared/dictation'
import { UiohookKey } from 'uiohook-napi'
import { log } from './logger'

function defaultRecordsDir(): string {
  // Clean per-user default for fresh installs: C:\Users\<user>\Documents\Cadence\Records.
  // (Existing users keep whatever recordsDir is already stored in their settings.)
  return join(app.getPath('documents'), 'Cadence', 'Records')
}

let store: Store<AppSettings>

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** Why settings.json did not parse, without the piece of the file that V8 puts in its message: the
 *  file holds the API keys, and this text goes to main.log. */
function parseErrorText(e: unknown): string {
  if (!(e instanceof SyntaxError)) return errText(e)
  if (/end of JSON input/i.test(e.message)) return 'not valid JSON (it ends too early)'
  if (/JSON object/.test(e.message)) return e.message
  const at = /position (\d+)/.exec(e.message)
  return at ? `not valid JSON (at character ${at[1]})` : 'not valid JSON'
}

function settingsFile(): string {
  return join(app.getPath('userData'), 'settings.json')
}

/** A copy of a settings.json that cannot be read, next to it: settings.json.broken-YYYYMMDD-HHMMSS. */
function brokenCopyPath(): string {
  const d = new Date()
  const p = (n: number): string => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  return `${settingsFile()}.broken-${stamp}`
}

// The settings last read from a good settings.json (conf reads the file again on every access).
let lastGood: AppSettings | null = null
// The text of a broken settings.json already copied aside, so it is copied once.
let brokenSaved: string | null = null

/**
 * settings.json as conf reads it (at every access): a byte order mark is dropped (Notepad and
 * PowerShell 5.1 may add one), and anything but a JSON object is refused. A file another program
 * leaves broken while the app runs reads as the last good settings, so the app keeps working, and a
 * copy of that file is kept beside it (the app's next write replaces it). At startup, with nothing
 * read before, the error goes up to initSettings.
 */
function deserialize(text: string): AppSettings {
  try {
    const parsed: unknown = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new SyntaxError('settings.json does not hold a JSON object')
    }
    lastGood = parsed as AppSettings
    return lastGood
  } catch (e) {
    if (!lastGood) throw e
    if (brokenSaved !== text) {
      brokenSaved = text
      const copy = brokenCopyPath()
      try {
        // The file as it is on disk, byte for byte (the text here is already decoded).
        copyFileSync(settingsFile(), copy)
        log('warn', `settings: settings.json cannot be read (${parseErrorText(e)}), using the settings read before; the file is kept as ${basename(copy)}`)
      } catch (e2) {
        log('warn', `settings: settings.json cannot be read (${parseErrorText(e)}), using the settings read before; no copy kept:`, errText(e2))
      }
    }
    return lastGood
  }
}

/** Where a settings.json that could not be read at startup was put, or null. index.ts tells the user. */
let resetCopy: string | null = null

export function settingsResetCopy(): string | null {
  return resetCopy
}

// The Store is reconstructed (not just re-read) on an external change, so keep the defaults in one
// place. Building it in a function (rather than a module const) keeps app.getPath() lazy and the
// object literal in `new Store<AppSettings>({...})` position, so literal types narrow correctly.
function makeStore(): Store<AppSettings> {
  return new Store<AppSettings>({
    name: 'settings',
    deserialize,
    defaults: {
      recordsDir: defaultRecordsDir(),
      autoStart: true,
      startMinimized: true,
      micDeviceId: null,
      outputDeviceId: null,
      captureAllOutputs: false,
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
      speakersFromTracks: false,
      asrIdleUnloadMin: 0,
      // Experimental (phase 3): the defaults are the tested engines and the old blind cuts.
      asrModel: 'parakeet-v3',
      asrChunking: 'fixed',
      asrQuant: 'fp32',
      diarEngine: 'pyannote-3.1',
      notesProvider: 'deepseek',
      notesModels: {},
      notesApiKey: null,
      notesApiKeys: {},
      notesPrompt: DEFAULT_NOTES_PROMPT,
      customLlmUrl: '',
      customLlmContext: DEFAULT_CUSTOM_CONTEXT,
      autoTranscribe: false,
      autoDiarize: false,
      autoNotes: false,
      autoTitles: false,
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

export function initSettings(): void {
  try {
    store = makeStore()
  } catch (e) {
    // A settings.json that cannot be read (cut off, edited by hand) used to stop the app before its
    // window showed, leaving a process that kept every later start out. It is put aside as a copy,
    // and the app starts from the defaults; index.ts tells the user. Other errors (a locked file)
    // go up: the app then shows why it cannot start.
    if (!(e instanceof SyntaxError)) throw e
    const copy = brokenCopyPath()
    renameSync(settingsFile(), copy)
    resetCopy = copy
    log('error', `settings: settings.json cannot be read (${parseErrorText(e)}): moved to ${basename(copy)}, starting from the defaults`)
    store = makeStore()
  }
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
  // Settings removed from the app: speech enhancement (DPDFNet) before recognition.
  for (const gone of ['denoiseEnabled']) legacyStore.delete(gone)

  const legacyModel = legacyStore.get('notesModel')
  if (typeof legacyModel === 'string' && legacyModel) {
    if (Object.keys(store.get('notesModels') ?? {}).length === 0) {
      const target = legacyModel.includes('/') ? 'openrouter' : store.get('notesProvider')
      store.set('notesModels', { [target]: legacyModel })
    }
    legacyStore.delete('notesModel')
  }

}

export function getSettings(): AppSettings {
  return store.store
}

export function getSetting<K extends keyof AppSettings>(key: K): AppSettings[K] {
  return store.get(key)
}

export function setSettings(patch: Partial<AppSettings>): AppSettings {
  store.set(patch)
  return store.store
}

export function getRecordsDir(): string {
  return store.get('recordsDir')
}
