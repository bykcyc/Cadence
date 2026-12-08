// What the window gets of the settings, and what it may change. The secrets (the LLM API keys and the
// Hugging Face token) never go to the window: it sees only their last 4 characters, and writes a new
// one through settings:setSecret. Plain functions, so the tests use them as they are.

import type { AppSettings, NotesProvider, PublicSettings, SecretSettingKey, SecretUpdate } from '@shared/types'
import { cleanSecret } from '@shared/notes'
import { MAX_CUSTOM_CONTEXT, MIN_CUSTOM_CONTEXT } from '@shared/llm'
import { ASR_CHUNKINGS, ASR_MODEL_IDS, ASR_QUANTS, DIAR_ENGINES } from '@shared/asr-models'

const SECRET_KEYS: readonly SecretSettingKey[] = ['notesApiKey', 'notesApiKeys', 'hfToken']
const PROVIDERS: readonly NotesProvider[] = ['deepseek', 'openrouter', 'mistral', 'custom']

/** The last 4 characters of a secret, to tell which one is set: '' for one shorter than 12 (its last
 *  4 would give away too much of it), null when none is set. */
export function secretTail(v: unknown): string | null {
  const s = typeof v === 'string' ? v.trim() : ''
  if (!s) return null
  return s.length >= 12 ? s.slice(-4) : ''
}

export function toPublicSettings(s: AppSettings): PublicSettings {
  const rest: Record<string, unknown> = { ...s }
  for (const k of SECRET_KEYS) delete rest[k]
  const tails: Partial<Record<NotesProvider, string>> = {}
  for (const p of PROVIDERS) {
    const tail = secretTail(s.notesApiKeys?.[p])
    if (tail !== null) tails[p] = tail
  }
  return {
    ...(rest as Omit<AppSettings, SecretSettingKey>),
    notesApiKeyTails: tails,
    hfTokenTail: secretTail(s.hfToken)
  }
}

/** A port for the local API: 1024-65535 (a lower one needs administrator rights). */
export function isValidPort(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1024 && v <= 65535
}

/** Settings the window never sets through settings:set: the records folder changes only through its
 *  folder dialog (settings:chooseRecordsDir), and the Python path of the ML tools is not in the
 *  window at all (a path to any program would run it). */
const MAIN_ONLY: readonly string[] = ['recordsDir', 'mlPythonPath']
/** Settings that may be null. */
const NULLABLE: readonly string[] = ['micDeviceId', 'outputDeviceId']
/** Settings with a fixed set of values. */
const CHOICES: Record<string, readonly string[]> = {
  theme: ['system', 'light', 'dark'],
  asrDevice: ['cpu', 'gpu'],
  asrModel: ASR_MODEL_IDS,
  asrChunking: ASR_CHUNKINGS,
  asrQuant: ASR_QUANTS,
  diarEngine: DIAR_ENGINES,
  notesProvider: PROVIDERS,
  overlayPosition: ['bottom', 'top'],
  dictationOutput: ['insert', 'clipboard']
}
/** Minutes for asrIdleUnloadMin: 0 keeps the speech worker running. */
export const ASR_IDLE_CHOICES: readonly number[] = [0, 10, 15, 30]
const HOTKEYS: readonly string[] = ['dictateHotkey', 'polishHotkey', 'translateHotkey', 'ttsHotkey']

function isHotkeyBinding(v: unknown): boolean {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const b = v as Record<string, unknown>
  return (
    Array.isArray(b.keys) &&
    b.keys.every((k) => typeof k === 'number' && Number.isInteger(k)) &&
    (b.mode === 'hold' || b.mode === 'toggle') &&
    typeof b.label === 'string'
  )
}

/** A value of the same kind as the setting has now. */
function fits(key: string, v: unknown, now: unknown): boolean {
  if (v === null) return NULLABLE.includes(key)
  if (key === 'localApiPort') return isValidPort(v)
  if (key === 'customLlmContext') {
    return typeof v === 'number' && Number.isInteger(v) && v >= MIN_CUSTOM_CONTEXT && v <= MAX_CUSTOM_CONTEXT
  }
  if (key === 'customLlmUrl') return typeof v === 'string' && v.length <= 2000
  if (key === 'asrIdleUnloadMin') return typeof v === 'number' && ASR_IDLE_CHOICES.includes(v)
  if (HOTKEYS.includes(key)) return isHotkeyBinding(v)
  if (CHOICES[key]) return typeof v === 'string' && CHOICES[key].includes(v)
  if (now === null || now === undefined) return NULLABLE.includes(key) && typeof v === 'string'
  if (typeof now === 'number') return typeof v === 'number' && Number.isFinite(v)
  if (typeof now === 'object') return typeof v === 'object' && !Array.isArray(v) === !Array.isArray(now)
  return typeof v === typeof now
}

/**
 * The part of a change from the window that is applied: only settings that exist (`current`), each
 * with a value of its kind, never a secret (those come through settings:setSecret), never a
 * MAIN_ONLY setting, never a port outside 1024-65535, and never a key with a dot (the settings store
 * reads "notesApiKeys.deepseek" as a path into an object, which would get round all of this).
 * `dropped` names what was left out.
 */
export function sanitizeSettingsPatch(
  patch: unknown,
  current: AppSettings
): { patch: Partial<AppSettings>; dropped: string[] } {
  const out: Record<string, unknown> = {}
  const dropped: string[] = []
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { patch: {}, dropped }
  const now = current as unknown as Record<string, unknown>
  for (const [k, v] of Object.entries(patch)) {
    const allowed =
      !k.includes('.') &&
      !(SECRET_KEYS as readonly string[]).includes(k) &&
      !MAIN_ONLY.includes(k) &&
      Object.prototype.hasOwnProperty.call(now, k) &&
      fits(k, v, now[k])
    if (allowed) out[k] = v
    else dropped.push(k.slice(0, 40))
  }
  return { patch: out as Partial<AppSettings>, dropped }
}

/** The settings change that stores a secret from the window (cleaned, see cleanSecret: a key pasted
 *  from a web page often carries a stray space or line break). An empty value removes it. Null for a
 *  request that is not one. */
export function secretPatch(current: AppSettings, update: unknown): Partial<AppSettings> | null {
  if (!update || typeof update !== 'object') return null
  const u = update as Partial<SecretUpdate> & { value?: unknown; provider?: unknown }
  if (typeof u.value !== 'string') return null
  const value = cleanSecret(u.value)
  if (u.kind === 'hfToken') return { hfToken: value || null }
  if (u.kind === 'apiKey' && PROVIDERS.includes(u.provider as NotesProvider)) {
    const keys = { ...(current.notesApiKeys ?? {}) }
    if (value) keys[u.provider as NotesProvider] = value
    else delete keys[u.provider as NotesProvider]
    return { notesApiKeys: keys }
  }
  return null
}
