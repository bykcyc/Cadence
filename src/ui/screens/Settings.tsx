import { useEffect, useRef, useState, type ReactNode } from 'react'
import { FolderOpen, Activity, Square, Copy, Trash2, ListFilter } from 'lucide-react'
import { useApp } from '../state/app'
import { Button, Card, Spinner, Toggle } from '../components/ui'
import { ModelPickerModal } from '../components/ModelPicker'
import { ExperimentalEngines } from '../components/ExperimentalEngines'
import { cn } from '../lib/cn'
import { ipcErrorText } from '../lib/errors'
import { startLevelMonitor, type LevelMonitor } from '../recorder/monitor'
import {
  audioEntries,
  outputSplit,
  realDevices,
  roleName,
  type DeviceEntry
} from '../recorder/devices'
import { DEFAULT_MODELS, defaultNotesPrompt, effectiveNotesPrompt } from '@shared/notes'
import {
  MAX_CUSTOM_CONTEXT,
  MIN_CUSTOM_CONTEXT,
  customChatEndpoint,
  customContext,
  customServerLabel
} from '@shared/llm'
import { DEFAULT_POLISH_PROMPT } from '@shared/dictation'
import { findDuplicate, isModifierOnly } from '@shared/hotkey-chords'
import { captureAlertMessage, meterFraction } from '@shared/capture-alerts'
import { LOCALES, TRANSLATE_LANGUAGES } from '@shared/i18n'
import { TTS_VOICES } from '@shared/tts-voices'
import { DONATE_URL } from '@shared/links'
import type {
  DictationHistoryItem,
  DictationOutput,
  HotkeyBinding,
  HotkeyMode,
  NotesProvider,
  PublicSettings,
  SettingsPatch,
  TitleBackfillResult,
  TitleBackfillState
} from '@shared/types'

const PROVIDER_LABELS: Record<Exclude<NotesProvider, 'custom'>, string> = {
  deepseek: 'DeepSeek',
  openrouter: 'OpenRouter',
  mistral: 'Mistral'
}

/** How the settings name the provider in use: a custom server by its host ("localhost:11434"). */
function providerName(s: PublicSettings): string {
  return s.notesProvider === 'custom' ? customServerLabel(s.customLlmUrl) : PROVIDER_LABELS[s.notesProvider]
}

function Section({
  title,
  description,
  children
}: {
  title: string
  description?: string
  children: ReactNode
}): ReactNode {
  return (
    <div>
      <h2 className="mb-2 px-1 text-xs font-semibold uppercase tracking-wide text-neutral-400">
        {title}
      </h2>
      <Card className="divide-y divide-neutral-100 dark:divide-neutral-700/50">
        {description && (
          <p className="px-5 py-3 text-xs leading-relaxed text-neutral-500">{description}</p>
        )}
        {children}
      </Card>
    </div>
  )
}

function Row({
  label,
  hint,
  children
}: {
  label: string
  hint?: string
  children: ReactNode
}): ReactNode {
  return (
    <div className="flex items-center justify-between gap-4 px-5 py-3.5">
      <div className="min-w-0">
        <div className="text-sm font-medium text-neutral-800 dark:text-neutral-100">{label}</div>
        {hint && <div className="mt-0.5 text-xs text-neutral-500">{hint}</div>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  )
}

function Segmented<T extends string>({
  value,
  options,
  onChange
}: {
  value: T
  options: { value: T; label: string }[]
  onChange: (v: T) => void
}): ReactNode {
  return (
    <div className="inline-flex rounded-lg bg-neutral-100 p-0.5 dark:bg-neutral-700/60">
      {options.map((o) => (
        <button
          key={o.value}
          onClick={() => onChange(o.value)}
          className={cn(
            'rounded-md px-3 py-1 text-sm font-medium transition-colors',
            value === o.value
              ? 'bg-white text-neutral-900 shadow-sm dark:bg-neutral-900 dark:text-white'
              : 'text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200'
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

function selectClass(): string {
  return 'app-no-drag w-56 rounded-lg border border-neutral-200 bg-white px-2.5 py-1.5 text-sm text-neutral-800 focus:border-accent-400 focus:outline-none dark:border-neutral-600 dark:bg-neutral-900 dark:text-neutral-100'
}

function inputClass(): string {
  return 'app-no-drag w-64 rounded-lg border border-neutral-200 bg-white px-2.5 py-1.5 text-sm text-neutral-800 focus:border-accent-400 focus:outline-none dark:border-neutral-600 dark:bg-neutral-900 dark:text-neutral-100'
}

/**
 * A secret (an API key, a token): typed or pasted, saved on Enter or when the field is left, and never
 * shown back: the window gets only its last 4 characters. A saved one can be removed.
 */
function SecretField({
  tail,
  placeholder,
  onSave
}: {
  /** Last 4 characters of the saved secret ('' when too short to show any); null or undefined: none. */
  tail: string | null | undefined
  placeholder: string
  onSave: (value: string) => Promise<void>
}): ReactNode {
  const { t } = useApp()
  const [draft, setDraft] = useState('')
  const [error, setError] = useState<string | null>(null)
  const saved = tail !== null && tail !== undefined
  const save = async (value: string): Promise<void> => {
    try {
      await onSave(value)
      setDraft('')
      setError(null)
    } catch (e) {
      setError(ipcErrorText(e))
    }
  }
  return (
    <div className="flex flex-col items-end gap-1">
      <input
        type="password"
        autoComplete="off"
        spellCheck={false}
        className={inputClass()}
        placeholder={saved ? t('field.secretReplace') : placeholder}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && draft.trim()) void save(draft)
        }}
        onBlur={() => {
          if (draft.trim()) void save(draft)
        }}
      />
      {saved && (
        <span className="flex items-center gap-2 text-xs font-medium text-emerald-600 dark:text-emerald-400">
          ✓ {t('field.keySaved')}
          {tail ? ` · …${tail}` : ''}
          <button
            className="font-normal text-neutral-400 hover:text-red-500 hover:underline"
            onClick={() => {
              if (window.confirm(t('field.secretRemoveConfirm'))) void save('')
            }}
          >
            {t('field.secretRemove')}
          </button>
        </span>
      )}
      {error && <span className="text-xs text-red-500">{error}</span>}
    </div>
  )
}

/** The port of the local API: saved on Enter or when the field is left, and only a valid one
 *  (1024-65535); otherwise the field says so and the port in use stays. */
function PortField({ value, onSave }: { value: number; onSave: (port: number) => void }): ReactNode {
  const { t } = useApp()
  const [draft, setDraft] = useState(String(value))
  useEffect(() => setDraft(String(value)), [value])
  const n = Number(draft)
  const valid = /^\d+$/.test(draft.trim()) && Number.isInteger(n) && n >= 1024 && n <= 65535
  const commit = (): void => {
    if (valid && n !== value) onSave(n)
  }
  return (
    <div className="flex flex-col items-end gap-1">
      <input
        inputMode="numeric"
        className={cn(inputClass(), !valid && 'border-red-400 focus:border-red-400')}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit()
          if (e.key === 'Escape') setDraft(String(value))
        }}
        onBlur={commit}
      />
      {!valid && <span className="text-xs text-red-500">{t('field.portInvalid')}</span>}
    </div>
  )
}

/** The base address of a custom OpenAI-compatible server: saved on Enter or when the field is left,
 *  so a half-typed address is never used. The line under it shows where requests will go. */
function ServerUrlField({ value, onSave }: { value: string; onSave: (url: string) => void }): ReactNode {
  const { t } = useApp()
  const [draft, setDraft] = useState(value)
  useEffect(() => setDraft(value), [value])
  const endpoint = customChatEndpoint(draft)
  const valid = !draft.trim() || endpoint !== null
  const commit = (): void => {
    const v = draft.trim()
    if ((v === '' || endpoint) && v !== value) onSave(v)
  }
  return (
    <div className="flex flex-col items-end gap-1">
      <input
        spellCheck={false}
        className={cn(inputClass(), !valid && 'border-red-400 focus:border-red-400')}
        placeholder="http://localhost:11434/v1"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit()
          if (e.key === 'Escape') setDraft(value)
        }}
        onBlur={commit}
      />
      {valid ? (
        endpoint && <span className="max-w-64 truncate text-xs text-neutral-400" title={endpoint}>{endpoint}</span>
      ) : (
        <span className="text-xs text-red-500">{t('field.baseUrlInvalid')}</span>
      )}
    </div>
  )
}

/** The context of a custom server, in tokens: saved on Enter or when the field is left, only within
 *  MIN_CUSTOM_CONTEXT..MAX_CUSTOM_CONTEXT. */
function ContextField({ value, onSave }: { value: number; onSave: (n: number) => void }): ReactNode {
  const [draft, setDraft] = useState(String(value))
  useEffect(() => setDraft(String(value)), [value])
  const n = Number(draft)
  const valid = /^d+$/.test(draft.trim()) && n >= MIN_CUSTOM_CONTEXT && n <= MAX_CUSTOM_CONTEXT
  const commit = (): void => {
    if (valid && n !== value) onSave(n)
  }
  return (
    <input
      inputMode="numeric"
      className={cn(inputClass(), 'w-32', !valid && 'border-red-400 focus:border-red-400')}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit()
        if (e.key === 'Escape') setDraft(String(value))
      }}
      onBlur={commit}
    />
  )
}

/** The one-off titling of meetings still named by their date: asks first (in a dialog of the main
 *  process, with the count and the provider), then shows how far it is and can be stopped. */
function BackfillTitles(): ReactNode {
  const { t } = useApp()
  // Kept by the main process (it goes on while Settings is closed): read when this opens, then pushed.
  const [state, setState] = useState<TitleBackfillState | null>(null)
  const [startError, setStartError] = useState<string | null>(null)
  // From the click until the question is answered (and through the run): a second click starts nothing.
  const [starting, setStarting] = useState(false)
  useEffect(() => {
    let pushed = false
    const off = window.api.transcription.onBackfillState((s) => {
      pushed = true
      setState(s)
    })
    void window.api.transcription.backfillState().then((s) => {
      if (!pushed) setState(s)
    })
    return off
  }, [])
  const summary = (r: TitleBackfillResult): string =>
    r.total === 0
      ? t('title.backfillNone')
      : r.stoppedBy
        ? t('title.backfillStopped', { titled: r.titled, error: r.stoppedBy })
        : t(r.cancelled ? 'title.backfillCancelled' : 'title.backfillDone', {
            titled: r.titled,
            failed: r.failed,
            skipped: r.skipped
          })
  const start = async (): Promise<void> => {
    if (starting) return
    setStarting(true)
    setStartError(null)
    try {
      await window.api.transcription.backfillTitles()
    } catch (e) {
      setStartError(ipcErrorText(e))
    } finally {
      setStarting(false)
    }
  }
  const running = state?.running ?? false
  const progress = state?.progress ?? null
  const message = startError ?? state?.error ?? (state?.result ? summary(state.result) : null)
  return (
    <div className="flex flex-col items-end gap-1">
      {running ? (
        <div className="flex items-center gap-2">
          <Spinner className="h-4 w-4" />
          <span className="text-xs tabular-nums text-neutral-500">
            {progress ? t('title.backfillRunning', { done: progress.done, total: progress.total }) : ''}
          </span>
          <Button variant="secondary" onClick={() => void window.api.transcription.cancelBackfill()}>
            {t('title.backfillCancel')}
          </Button>
        </div>
      ) : (
        <Button variant="secondary" disabled={starting} onClick={() => void start()}>
          {t('title.backfill')}
        </Button>
      )}
      {!running && message && <span className="max-w-xs text-right text-xs text-neutral-500">{message}</span>}
    </div>
  )
}

function LevelBar({ value, label }: { value: number; label: string }): ReactNode {
  return (
    <div className="flex items-center gap-2">
      <span className="w-14 text-xs text-neutral-500">{label}</span>
      <div className="h-2 flex-1 overflow-hidden rounded-full bg-neutral-200 dark:bg-neutral-700">
        {/* Same log scale as the meters during a recording: an empty bar is a silent track. */}
        <div
          className="h-full rounded-full bg-accent-500 transition-[width] duration-75"
          style={{ width: `${Math.round(meterFraction(value) * 100)}%` }}
        />
      </div>
    </div>
  )
}

type HotkeySetting = 'dictateHotkey' | 'polishHotkey' | 'translateHotkey' | 'ttsHotkey'

const HOTKEY_FIELDS: { key: HotkeySetting; label: string }[] = [
  { key: 'dictateHotkey', label: 'field.hotkeyDictate' },
  { key: 'polishHotkey', label: 'field.hotkeyPolish' },
  { key: 'translateHotkey', label: 'field.hotkeyTranslate' },
  { key: 'ttsHotkey', label: 'field.ttsHotkey' }
]

/** Every hotkey except `self`, named by its field: a field refuses keys another one already uses. */
function otherHotkeys(
  settings: PublicSettings,
  self: HotkeySetting,
  t: (key: string) => string
): { name: string; keys: number[] }[] {
  return HOTKEY_FIELDS.filter((f) => f.key !== self).map((f) => ({
    name: t(f.label),
    keys: settings[f.key].keys
  }))
}

function HotkeyField({
  binding,
  others,
  onChange
}: {
  binding: HotkeyBinding
  others: { name: string; keys: number[] }[]
  onChange: (b: HotkeyBinding) => void
}): ReactNode {
  const { t } = useApp()
  const [capturing, setCapturing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // The capture is global (main listens to every key): it must end with the field, also when the
  // screen is left mid-capture.
  const capturingRef = useRef(false)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (capturingRef.current) void window.api.dictation.cancelHotkeyCapture()
    }
  }, [])
  useEffect(() => {
    if (!capturing) return
    const onKey = (e: KeyboardEvent): void => {
      // The chord's keys must not reach the focused capture button: Space or Enter would click it,
      // and a click cancels the capture (or, after it, starts a new one).
      e.preventDefault()
      if (e.key === 'Escape') void window.api.dictation.cancelHotkeyCapture()
    }
    // Closing the window to the tray, minimizing it or switching to another app ends the capture:
    // it is global, so it would otherwise take the next chord typed anywhere.
    const onBlur = (): void => void window.api.dictation.cancelHotkeyCapture()
    window.addEventListener('keydown', onKey)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('blur', onBlur)
    }
  }, [capturing])
  const capture = async (): Promise<void> => {
    if (capturingRef.current) {
      // A second click cancels, like Esc.
      void window.api.dictation.cancelHotkeyCapture()
      return
    }
    capturingRef.current = true
    setCapturing(true)
    setError(null)
    try {
      const res = await window.api.dictation.captureHotkey()
      if (!res || !mountedRef.current) return
      // A chord that took the focus away (Alt+Tab, Win+D) left the window: it is not a hotkey.
      // The focus change can land just after the keys come up, so look again a moment later.
      await new Promise((r) => setTimeout(r, 200))
      if (!mountedRef.current || !document.hasFocus()) return
      const taken = findDuplicate(res.keys, others)
      if (taken) {
        setError(t('hotkey.duplicate', { name: taken.name }))
        return
      }
      onChange({ ...binding, keys: res.keys, label: res.label })
    } finally {
      capturingRef.current = false
      if (mountedRef.current) setCapturing(false)
    }
  }
  // A toggle chord of modifiers only (Ctrl+Win) fires when the keys are released, and only if no
  // other key joined it (Win+Ctrl+Left switches desktops).
  const onRelease = binding.mode === 'toggle' && isModifierOnly(binding.keys)
  // Saved settings may already hold a clash (main then keeps only the first of the two hotkeys).
  const clash = findDuplicate(binding.keys, others)
  const note = capturing
    ? { text: t('hotkey.escCancels'), error: false }
    : error
      ? { text: error, error: true }
      : clash
        ? { text: t('hotkey.duplicate', { name: clash.name }), error: true }
        : onRelease
          ? { text: t('hotkey.onRelease'), error: false }
          : null
  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex items-center gap-2">
        <button
          onClick={() => void capture()}
          title={capturing ? t('hotkey.escCancels') : undefined}
          className={cn(
            'app-no-drag min-w-[150px] rounded-lg px-3 py-1.5 text-sm font-medium ring-1 transition-colors',
            capturing
              ? 'bg-accent-50 text-accent-700 ring-accent-300 dark:bg-accent-500/15 dark:text-accent-100'
              : note?.error
                ? 'bg-white text-neutral-800 ring-red-300 hover:bg-neutral-50 dark:bg-neutral-900 dark:text-neutral-100 dark:ring-red-500/60'
                : 'bg-white text-neutral-800 ring-neutral-200 hover:bg-neutral-50 dark:bg-neutral-900 dark:text-neutral-100 dark:ring-neutral-700'
          )}
        >
          {capturing ? t('hotkey.press') : binding.label}
        </button>
        <Segmented<HotkeyMode>
          value={binding.mode}
          onChange={(m) => onChange({ ...binding, mode: m })}
          options={[
            { value: 'hold', label: t('hotkey.hold') },
            { value: 'toggle', label: t('hotkey.toggle') }
          ]}
        />
      </div>
      {note && (
        <p
          className={cn(
            'max-w-[22rem] text-right text-xs',
            note.error ? 'text-red-600 dark:text-red-400' : 'text-neutral-500'
          )}
        >
          {note.text}
        </p>
      )}
    </div>
  )
}

function HistoryList(): ReactNode {
  const { t, locale } = useApp()
  const [items, setItems] = useState<DictationHistoryItem[]>([])
  const refresh = (): void => void window.api.dictation.historyGet().then(setItems)
  useEffect(() => {
    refresh()
    const id = setInterval(refresh, 4000)
    return () => clearInterval(id)
  }, [])
  if (items.length === 0) {
    return <div className="px-5 py-4 text-sm text-neutral-500">{t('history.empty')}</div>
  }
  return (
    <div className="divide-y divide-neutral-100 dark:divide-neutral-700/50">
      {items.map((it) => (
        <div key={it.id} className="flex items-start gap-3 px-5 py-3">
          <div className="min-w-0 flex-1">
            <div className="text-sm text-neutral-800 dark:text-neutral-100">{it.text}</div>
            <div className="mt-0.5 text-xs text-neutral-400">
              {it.kind === 'translate'
                ? t('kind.translate')
                : it.kind === 'polish'
                  ? t('kind.deepseek')
                  : t('kind.dictation')}{' '}
              ·{' '}
              {new Date(it.at).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}
            </div>
          </div>
          <button
            title={t('history.copy')}
            onClick={() => void window.api.app.copyText(it.text)}
            className="app-no-drag mt-0.5 shrink-0 rounded-md p-1.5 text-neutral-400 hover:bg-neutral-200/70 hover:text-neutral-700 dark:hover:bg-neutral-700/70"
          >
            <Copy className="h-4 w-4" />
          </button>
        </div>
      ))}
    </div>
  )
}

function DictationSection(): ReactNode {
  const { settings, updateSettings, t } = useApp()
  if (!settings) return null
  const set = (patch: SettingsPatch): void => void updateSettings(patch)
  return (
    <>
      <Section title={t('section.dictation')}>
        <Row label={t('field.dictationEnable')}>
          <Toggle checked={settings.dictationEnabled} onChange={(v) => set({ dictationEnabled: v })} />
        </Row>
        <Row label={t('field.hotkeyDictate')}>
          <HotkeyField
            binding={settings.dictateHotkey}
            others={otherHotkeys(settings, 'dictateHotkey', t)}
            onChange={(b) => set({ dictateHotkey: b })}
          />
        </Row>
        <Row label={t('field.hotkeyPolish')}>
          <HotkeyField
            binding={settings.polishHotkey}
            others={otherHotkeys(settings, 'polishHotkey', t)}
            onChange={(b) => set({ polishHotkey: b })}
          />
        </Row>
        <Row label={t('field.hotkeyTranslate')}>
          <HotkeyField
            binding={settings.translateHotkey}
            others={otherHotkeys(settings, 'translateHotkey', t)}
            onChange={(b) => set({ translateHotkey: b })}
          />
        </Row>
        <Row label={t('field.translateLang')}>
          <select
            className={selectClass()}
            value={settings.dictationTranslateLang}
            onChange={(e) => set({ dictationTranslateLang: e.target.value })}
          >
            {TRANSLATE_LANGUAGES.map((lang) => (
              <option key={lang} value={lang}>
                {lang}
              </option>
            ))}
          </select>
        </Row>
        <Row label={t('field.dictationOutput')}>
          <Segmented<DictationOutput>
            value={settings.dictationOutput}
            onChange={(v) => set({ dictationOutput: v })}
            options={[
              { value: 'insert', label: t('opt.insert') },
              { value: 'clipboard', label: t('opt.clipboard') }
            ]}
          />
        </Row>
        <Row label={t('field.restoreClipboard')}>
          <Toggle
            checked={settings.dictationRestoreClipboard}
            onChange={(v) => set({ dictationRestoreClipboard: v })}
          />
        </Row>
        <div className="px-5 py-4">
          <div className="mb-1.5 flex items-center justify-between">
            <span className="text-sm font-medium text-neutral-800 dark:text-neutral-100">
              {t('field.promptDeepseek')}
            </span>
            <button
              onClick={() => set({ dictationPolishPrompt: DEFAULT_POLISH_PROMPT })}
              className="text-xs font-medium text-accent-600 hover:underline dark:text-accent-300"
            >
              {t('common.reset')}
            </button>
          </div>
          <textarea
            value={settings.dictationPolishPrompt}
            onChange={(e) => set({ dictationPolishPrompt: e.target.value })}
            rows={7}
            className="app-no-drag w-full resize-y rounded-lg border border-neutral-200 bg-white p-3 font-mono text-xs leading-relaxed text-neutral-800 focus:border-accent-400 focus:outline-none dark:border-neutral-600 dark:bg-neutral-900 dark:text-neutral-100"
          />
          <p className="mt-1.5 text-xs text-neutral-400">{t('dictPrompt.vars')}</p>
        </div>
      </Section>

      <div>
        <div className="mb-2 flex items-center justify-between px-1">
          <h2 className="text-xs font-semibold uppercase tracking-wide text-neutral-400">
            {t('section.historyDictation')}
          </h2>
          <button
            onClick={() => void window.api.dictation.historyClear()}
            className="app-no-drag inline-flex items-center gap-1 text-xs font-medium text-neutral-400 hover:text-red-500"
          >
            <Trash2 className="h-3.5 w-3.5" /> {t('common.clear')}
          </button>
        </div>
        <Card>
          <HistoryList />
        </Card>
      </div>
    </>
  )
}

export function SettingsScreen(): ReactNode {
  const { settings, updateSettings, setSecret, refreshSettings, t, locale } = useApp()
  const [version, setVersion] = useState('')
  useEffect(() => void window.api.app.getVersion().then(setVersion), [])
  // Audio devices with Windows' role entries ('default', 'communications'), kept up to date.
  const [devices, setDevices] = useState<DeviceEntry[]>([])
  const [devicesLoaded, setDevicesLoaded] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)

  const [monitoring, setMonitoring] = useState(false)
  const [levels, setLevels] = useState({ mic: 0, system: 0 })
  const [monitorInfo, setMonitorInfo] = useState<{
    hasMic: boolean
    hasSystem: boolean
    micFallback: boolean
  } | null>(null)
  const monitorRef = useRef<LevelMonitor | null>(null)
  // Bumped by every stop (and on unmount): a check still starting when it changes is stopped at once.
  const monitorSeq = useRef(0)

  useEffect(() => {
    let active = true
    let reads = 0 // only the latest read is shown (device changes come in bursts)
    const load = async (): Promise<void> => {
      const read = ++reads
      try {
        const list = audioEntries(await navigator.mediaDevices.enumerateDevices())
        if (!active || read !== reads) return
        setDevices(list)
        setDevicesLoaded(true)
      } catch {
        /* keep the last list */
      }
    }
    void (async () => {
      try {
        const s = await navigator.mediaDevices.getUserMedia({ audio: true })
        s.getTracks().forEach((t) => t.stop())
      } catch {
        /* labels may be blank without permission */
      }
      await load()
    })()
    // Devices plugged in or out, and Windows moving a default to another device, while this is open.
    const onChange = (): void => void load()
    navigator.mediaDevices.addEventListener('devicechange', onChange)
    return () => {
      active = false
      navigator.mediaDevices.removeEventListener('devicechange', onChange)
    }
  }, [])

  useEffect(() => {
    return () => {
      monitorSeq.current++
      monitorRef.current?.stop()
    }
  }, [])

  if (!settings) {
    return (
      <div className="flex h-full items-center justify-center text-neutral-400">
        <Spinner />
      </div>
    )
  }

  const set = (patch: SettingsPatch): void => void updateSettings(patch)

  // Microphone choices: Windows' 'Default' and 'Communications' roles, named after the device each one
  // points to now, then the devices themselves. A chosen device that is not connected stays shown.
  const micDevices = realDevices(devices, 'audioinput')
  const micValue = settings.micDeviceId ?? 'default'
  const micDefaultName = roleName(devices, 'audioinput', 'default')
  const micCommsName = roleName(devices, 'audioinput', 'communications')
  const hasMicComms =
    micValue === 'communications' ||
    devices.some((d) => d.kind === 'audioinput' && d.deviceId === 'communications')
  const micListed =
    micValue === 'default' || micValue === 'communications' || micDevices.some((d) => d.deviceId === micValue)
  // System audio is the Windows default output (the recording follows it when it changes), or with
  // "all output devices" on, every app on any output.
  const systemName = roleName(devices, 'audiooutput', 'default')
  const systemText = settings.captureAllOutputs
    ? t('systemAudio.allOutputs')
    : systemName
      ? t('systemAudio.default', { name: systemName })
      : t('systemAudio.defaultNoName')
  // Calls may play on another output than the recorded one: the same text as the recording's banner.
  // Not with all output devices: the call is recorded wherever it plays.
  const split = settings.captureAllOutputs ? null : outputSplit(devices)
  const splitMessage = split ? captureAlertMessage({ kind: 'outputSplit', split }) : null

  const toggleMonitor = async (): Promise<void> => {
    if (monitoring) {
      monitorSeq.current++
      monitorRef.current?.stop()
      monitorRef.current = null
      setMonitoring(false)
      setLevels({ mic: 0, system: 0 })
      return
    }
    const seq = ++monitorSeq.current
    setMonitoring(true)
    setMonitorInfo(null)
    const mon = await startLevelMonitor(settings.micDeviceId, settings.captureAllOutputs, (l) => setLevels(l))
    if (seq !== monitorSeq.current) {
      mon.stop() // stopped (or left the screen) while the devices were opening
      return
    }
    monitorRef.current = mon
    setMonitorInfo({ hasMic: mon.hasMic, hasSystem: mon.hasSystem, micFallback: !!mon.micFallback })
  }

  return (
    <div className="flex h-full flex-col">
      <header className="px-8 pt-7 pb-4">
        <h1 className="text-xl font-semibold text-neutral-900 dark:text-white">
          {t('settings.title')}
        </h1>
      </header>

      <div className="flex-1 space-y-6 overflow-y-auto px-8 pb-10">
        <Section title={t('section.recording')}>
          <Row label={t('field.mic')} hint={t('mic.rolesHint')}>
            <select
              className={selectClass()}
              value={micValue}
              onChange={(e) => set({ micDeviceId: e.target.value === 'default' ? null : e.target.value })}
            >
              <option value="default">
                {micDefaultName ? t('opt.defaultDevice', { name: micDefaultName }) : t('opt.default')}
              </option>
              {hasMicComms && (
                <option value="communications">
                  {micCommsName ? t('opt.commsDevice', { name: micCommsName }) : t('opt.comms')}
                </option>
              )}
              {micDevices.map((d) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {d.label || `${t('field.mic')} ${d.deviceId.slice(0, 6)}`}
                </option>
              ))}
              {!micListed && (
                <option value={micValue}>{devicesLoaded ? t('opt.missingDevice') : '…'}</option>
              )}
            </select>
          </Row>
          <div className="px-5 py-3.5">
            <div className="flex items-baseline justify-between gap-4">
              <div className="shrink-0 text-sm font-medium text-neutral-800 dark:text-neutral-100">
                {t('field.systemAudio')}
              </div>
              <div
                className="min-w-0 truncate text-sm text-neutral-600 dark:text-neutral-300"
                title={systemText}
              >
                {systemText}
              </div>
            </div>
            <div className="mt-0.5 text-xs text-neutral-500">
              {t(settings.captureAllOutputs ? 'systemAudio.allOutputsHint' : 'systemAudio.hint')}
            </div>
            {splitMessage && (
              <div className="mt-1.5 text-xs text-amber-600 dark:text-amber-400">
                {t(splitMessage.key, splitMessage.vars)}
              </div>
            )}
          </div>
          <Row label={t('field.allOutputs')} hint={t('allOutputs.hint')}>
            <Toggle
              checked={settings.captureAllOutputs}
              onChange={(v) => set({ captureAllOutputs: v })}
            />
          </Row>
          <Row label={t('field.keepMix')}>
            <Toggle checked={settings.keepMixed} onChange={(v) => set({ keepMixed: v })} />
          </Row>
          <Row label={t('field.levelCheck')}>
            <Button variant={monitoring ? 'danger' : 'secondary'} onClick={() => void toggleMonitor()}>
              {monitoring ? <Square className="h-4 w-4" /> : <Activity className="h-4 w-4" />}
              {monitoring ? t('btn.stop') : t('btn.check')}
            </Button>
          </Row>
          <Row label={t('field.asrEngine')} hint={t('asr.hint')}>
            {/* Both run the ONNX Parakeet engine; the choice is the device. CPU = lightweight
                default; GPU = onnxruntime-gpu (~7x faster on long meetings, larger one-time install). */}
            <Segmented<'cpu' | 'gpu'>
              value={settings.asrDevice}
              onChange={(v) => set({ asrDevice: v })}
              options={[
                { value: 'cpu', label: 'CPU' },
                { value: 'gpu', label: 'GPU' }
              ]}
            />
          </Row>
          <Row label={t('field.speakersFromTracks')} hint={t('speakersFromTracks.hint')}>
            <Toggle
              checked={settings.speakersFromTracks}
              onChange={(v) => set({ speakersFromTracks: v })}
            />
          </Row>
          <Row label={t('field.asrIdleUnload')} hint={t('asrIdleUnload.hint')}>
            <Segmented<string>
              value={String(settings.asrIdleUnloadMin)}
              onChange={(v) => set({ asrIdleUnloadMin: Number(v) })}
              options={[0, 10, 15, 30].map((n) => ({
                value: String(n),
                label: n === 0 ? t('asrIdleUnload.never') : t('asrIdleUnload.min', { n })
              }))}
            />
          </Row>
          {monitoring && (
            <div className="space-y-2 px-5 py-4">
              <LevelBar label={t('level.mic')} value={levels.mic} />
              <LevelBar label={t('level.meeting')} value={levels.system} />
              {monitorInfo && (!monitorInfo.hasMic || !monitorInfo.hasSystem) && (
                <p className="pt-1 text-xs text-amber-600 dark:text-amber-400">
                  {!monitorInfo.hasMic && t('level.micUnavailable')}
                  {!monitorInfo.hasSystem && t('level.systemUnavailable')}
                </p>
              )}
              {monitorInfo?.hasMic && monitorInfo.micFallback && (
                <p className="pt-1 text-xs text-amber-600 dark:text-amber-400">
                  {t('level.micFallback')}
                </p>
              )}
            </div>
          )}
        </Section>

        <DictationSection />

        <Section title={t('section.tts')}>
          <Row label={t('field.ttsEnable')}>
            <Toggle checked={settings.ttsEnabled} onChange={(v) => set({ ttsEnabled: v })} />
          </Row>
          <Row label={t('field.ttsHotkey')}>
            <HotkeyField
              binding={settings.ttsHotkey}
              others={otherHotkeys(settings, 'ttsHotkey', t)}
              onChange={(b) => set({ ttsHotkey: b })}
            />
          </Row>
          <Row label={t('field.ttsLang')}>
            <select
              className={selectClass()}
              value={settings.ttsLang}
              onChange={(e) => set({ ttsLang: e.target.value })}
            >
              <option value="auto">{t('tts.langAuto')}</option>
              {LOCALES.map((l) => (
                <option key={l.code} value={l.code}>
                  {l.label}
                </option>
              ))}
            </select>
          </Row>
          <Row label={t('field.ttsVoice')}>
            <select
              className={selectClass()}
              value={settings.ttsVoice}
              onChange={(e) => set({ ttsVoice: e.target.value })}
            >
              <option value="">{t('tts.voiceAuto')}</option>
              {LOCALES.map((l) => {
                const voices = TTS_VOICES.filter((v) => v.lang === l.code)
                return voices.length ? (
                  <optgroup key={l.code} label={l.label}>
                    {voices.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.label}
                      </option>
                    ))}
                  </optgroup>
                ) : null
              })}
            </select>
          </Row>
          <Row label={t('field.ttsSpeed')}>
            <Segmented
              value={String(settings.ttsSpeed)}
              onChange={(v) => set({ ttsSpeed: Number(v) })}
              options={[
                { value: '0.8', label: '0.8×' },
                { value: '1', label: '1×' },
                { value: '1.2', label: '1.2×' },
                { value: '1.5', label: '1.5×' }
              ]}
            />
          </Row>
        </Section>

        <Section title={t('section.llm')} description={t('section.llm.desc')}>
          <Row label={t('field.provider')}>
            <Segmented<NotesProvider>
              value={settings.notesProvider}
              onChange={(v) => set({ notesProvider: v })}
              options={[
                { value: 'deepseek', label: 'DeepSeek' },
                { value: 'openrouter', label: 'OpenRouter' },
                { value: 'mistral', label: 'Mistral' },
                { value: 'custom', label: t('provider.custom') }
              ]}
            />
          </Row>
          {settings.notesProvider === 'custom' && (
            <>
              <Row label={t('field.baseUrl')} hint={t('baseUrl.hint')}>
                <ServerUrlField value={settings.customLlmUrl} onSave={(url) => set({ customLlmUrl: url })} />
              </Row>
              <Row label={t('field.contextSize')} hint={t('contextSize.hint')}>
                <ContextField
                  value={customContext(settings)}
                  onSave={(n) => set({ customLlmContext: n })}
                />
              </Row>
            </>
          )}
          <Row label={t('field.model')}>
            <div className="flex flex-col items-end gap-1.5">
              {/* Model is stored per provider, so switching DeepSeek/OpenRouter/Mistral keeps each
                  one's model (no more leftover OpenRouter model after switching to DeepSeek). */}
              {(() => {
                const provider = settings.notesProvider
                const modelValue = settings.notesModels?.[provider] ?? DEFAULT_MODELS[provider] ?? ''
                const setModel = (m: string): void =>
                  set({ notesModels: { ...settings.notesModels, [provider]: m } })
                return (
                  <>
                    {/* Free text stays possible (any model id); for OpenRouter the catalog is
                        picked from a full-size modal instead of a cramped dropdown. */}
                    <input
                      className={inputClass()}
                      placeholder={DEFAULT_MODELS[provider] || 'model-id'}
                      value={modelValue}
                      title={modelValue}
                      onChange={(e) => setModel(e.target.value)}
                    />
                    {(provider === 'openrouter' || provider === 'custom') && (
                      <Button variant="secondary" onClick={() => setPickerOpen(true)}>
                        <ListFilter className="h-4 w-4" />
                        {t('field.chooseModel')}
                      </Button>
                    )}
                    {(provider === 'openrouter' || provider === 'custom') && pickerOpen && (
                      <ModelPickerModal
                        provider={provider}
                        current={modelValue}
                        onPick={setModel}
                        onClose={() => setPickerOpen(false)}
                      />
                    )}
                  </>
                )
              })()}
            </div>
          </Row>
          <Row label={t('field.apiKey')}>
            {/* Write-only: the window never gets the key, only its last 4 characters, so it is
                always clear which key is active. Main trims it (a key pasted from a web page often
                carries a stray space or line break, which the provider rejects as invalid). */}
            <SecretField
              key={settings.notesProvider}
              tail={settings.notesApiKeyTails[settings.notesProvider]}
              placeholder={settings.notesProvider === 'custom' ? t('placeholder.optionalKey') : t('placeholder.providerKey')}
              onSave={(value) => setSecret({ kind: 'apiKey', provider: settings.notesProvider, value })}
            />
          </Row>
        </Section>

        <Section title={t('section.notesPrompt')}>
          <div className="px-5 py-4">
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-sm font-medium text-neutral-800 dark:text-neutral-100">
                {t('field.template')}
              </span>
              <button
                onClick={() => set({ notesPrompt: defaultNotesPrompt(locale) })}
                className="text-xs font-medium text-accent-600 hover:underline dark:text-accent-300"
              >
                {t('common.reset')}
              </button>
            </div>
            <textarea
              value={effectiveNotesPrompt(settings.notesPrompt, locale)}
              onChange={(e) => set({ notesPrompt: e.target.value })}
              rows={7}
              className="app-no-drag w-full resize-y rounded-lg border border-neutral-200 bg-white p-3 font-mono text-xs leading-relaxed text-neutral-800 focus:border-accent-400 focus:outline-none dark:border-neutral-600 dark:bg-neutral-900 dark:text-neutral-100"
            />
            <p className="mt-1.5 text-xs text-neutral-400">{t('notesPrompt.vars')}</p>
          </div>
        </Section>

        <Section title={t('section.diarization')} description={t('section.diarization.desc')}>
          <Row label={t('field.hfToken')}>
            <SecretField
              tail={settings.hfTokenTail}
              placeholder="hf_..."
              onSave={(value) => setSecret({ kind: 'hfToken', value })}
            />
          </Row>
        </Section>

        <ExperimentalEngines />

        <Section title={t('section.autoAfter')}>
          <Row label={t('field.autoTranscript')}>
            <Toggle checked={settings.autoTranscribe} onChange={(v) => set({ autoTranscribe: v })} />
          </Row>
          <Row label={t('field.autoDiarize')}>
            <Toggle checked={settings.autoDiarize} onChange={(v) => set({ autoDiarize: v })} />
          </Row>
          <Row label={t('field.autoNotes')}>
            <Toggle checked={settings.autoNotes} onChange={(v) => set({ autoNotes: v })} />
          </Row>
          <Row
            label={t('field.autoTitles', { provider: providerName(settings) })}
            hint={t('autoTitles.hint')}
          >
            <Toggle checked={settings.autoTitles} onChange={(v) => set({ autoTitles: v })} />
          </Row>
          <Row label={t('title.backfillLabel')} hint={t('title.backfillHint')}>
            <BackfillTitles />
          </Row>
        </Section>

        <Section title={t('section.overlay')}>
          <Row label={t('field.overlayPos')}>
            <Segmented<'bottom' | 'top'>
              value={settings.overlayPosition}
              onChange={(v) => set({ overlayPosition: v })}
              options={[
                { value: 'bottom', label: t('opt.bottom') },
                { value: 'top', label: t('opt.top') }
              ]}
            />
          </Row>
          <Row label={t('field.overlayOpacity')}>
            <input
              type="range"
              min={0.3}
              max={1}
              step={0.05}
              value={settings.overlayOpacity}
              onChange={(e) => set({ overlayOpacity: Number(e.target.value) })}
              className="app-no-drag w-40 accent-accent-500"
            />
          </Row>
        </Section>

        <Section title={t('section.recordsFolder')}>
          <Row label={settings.recordsDir}>
            <div className="flex gap-2">
              <Button
                variant="secondary"
                onClick={async () => {
                  // The main process stores the folder it was given; only read the settings again.
                  const dir = await window.api.settings.chooseRecordsDir()
                  if (dir) void refreshSettings()
                }}
              >
                {t('common.change')}
              </Button>
              <Button variant="ghost" onClick={() => void window.api.app.openRecordsFolder()}>
                <FolderOpen className="h-4 w-4" />
              </Button>
            </div>
          </Row>
        </Section>

        <Section title={t('section.system')}>
          <Row label={t('field.language')}>
            <select
              className={selectClass()}
              value={settings.language}
              onChange={(e) => set({ language: e.target.value as PublicSettings['language'] })}
            >
              <option value="system">{t('opt.themeSystem')}</option>
              {LOCALES.map((l) => (
                <option key={l.code} value={l.code}>
                  {l.label}
                </option>
              ))}
            </select>
          </Row>
          <Row label={t('field.autoStart')}>
            <Toggle checked={settings.autoStart} onChange={(v) => set({ autoStart: v })} />
          </Row>
          <Row label={t('field.startMinimized')}>
            <Toggle checked={settings.startMinimized} onChange={(v) => set({ startMinimized: v })} />
          </Row>
          <Row label={t('field.theme')}>
            <Segmented
              value={settings.theme}
              onChange={(v) => set({ theme: v })}
              options={[
                { value: 'system', label: t('opt.themeSystem') },
                { value: 'light', label: t('opt.themeLight') },
                { value: 'dark', label: t('opt.themeDark') }
              ]}
            />
          </Row>
        </Section>

        <Section title={t('section.integration')} description={t('section.integration.desc')}>
          <Row label={t('field.localApi')}>
            <Toggle checked={settings.localApiEnabled} onChange={(v) => set({ localApiEnabled: v })} />
          </Row>
          {settings.localApiEnabled && (
            <Row label={`${t('field.port')} (127.0.0.1:${settings.localApiPort})`}>
              <PortField value={settings.localApiPort} onSave={(port) => set({ localApiPort: port })} />
            </Row>
          )}
        </Section>

        <Section title={t('section.about')}>
          <Row label={t('field.developer')}>
            <span className="text-sm text-neutral-500">Jurijs Ivanenko</span>
          </Row>
          <Row label={t('field.version')}>
            <span className="text-sm text-neutral-500">{version || '—'}</span>
          </Row>
          <Row label={t('field.logs')}>
            <Button variant="secondary" onClick={() => void window.api.app.openLogs()}>
              {t('btn.openLogs')}
            </Button>
          </Row>
          <Row label={t('field.support')}>
            <Button
              variant="secondary"
              title={t('support.tooltip')}
              onClick={() => void window.api.app.openExternal(DONATE_URL)}
            >
              {t('btn.support')}
            </Button>
          </Row>
        </Section>
      </div>
    </div>
  )
}
