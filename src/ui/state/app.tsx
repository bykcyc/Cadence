import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode
} from 'react'
import type {
  JobProgress,
  Meeting,
  MlState,
  PublicSettings,
  RecordingState,
  SecretUpdate,
  SettingsPatch
} from '@shared/types'
import { isRtl, resolveLocale, translate, type Locale } from '@shared/i18n'

type TranslateFn = (key: string, vars?: Record<string, string | number>) => string

/** How long to wait before reading the meetings again while one of them cannot be read right now. */
const UNAVAILABLE_RETRY_MS = 10_000

interface AppContextValue {
  /** The settings without the secrets (only their last 4 characters). */
  settings: PublicSettings | null
  meetings: Meeting[]
  recording: RecordingState
  ml: MlState
  jobs: Record<string, JobProgress>
  loading: boolean
  locale: Locale
  t: TranslateFn
  refreshMeetings: () => Promise<void>
  updateSettings: (patch: SettingsPatch) => Promise<void>
  /** Stores an API key or the HF token (write-only). */
  setSecret: (update: SecretUpdate) => Promise<void>
  /** Reads the settings again: after a change the main process made (the records folder dialog). */
  refreshSettings: () => Promise<void>
  toggleRecording: () => Promise<void>
  runTranscription: (id: string, diarize: boolean, numSpeakers?: number) => Promise<void>
  runNotes: (id: string) => Promise<void>
}

export function jobKey(meetingId: string, kind: JobProgress['kind']): string {
  return `${meetingId}:${kind}`
}

// The state is split into contexts that change at different rates, so a part of the window
// re-renders only for what it shows: the recording's timer ticks every second, notes stream their
// progress, and the meeting screen (a transcript of 30,000+ words) needs neither. useApp() still
// gives all of it, for the parts that show a bit of everything (Settings, the shell).

/** The language of the window and its translate function: changes only with the language setting. */
interface I18nValue {
  locale: Locale
  t: TranslateFn
}
/** The settings without the secrets, and the ways to change them. */
interface SettingsValue {
  settings: PublicSettings | null
  updateSettings: AppContextValue['updateSettings']
  setSecret: AppContextValue['setSecret']
  refreshSettings: AppContextValue['refreshSettings']
}
interface MeetingsValue {
  meetings: Meeting[]
  loading: boolean
  refreshMeetings: () => Promise<void>
}
/** Which meeting is being recorded or saved: changes at start and stop, not with the timer. */
interface LiveValue {
  status: RecordingState['status']
  meetingId: string | null
}
/** The functions that start jobs: never change. */
interface ActionsValue {
  toggleRecording: () => Promise<void>
  runTranscription: AppContextValue['runTranscription']
  runNotes: AppContextValue['runNotes']
}

const AppContext = createContext<AppContextValue | null>(null)
const I18nContext = createContext<I18nValue | null>(null)
const SettingsContext = createContext<SettingsValue | null>(null)
const MeetingsContext = createContext<MeetingsValue | null>(null)
const RecordingContext = createContext<RecordingState | null>(null)
const LiveContext = createContext<LiveValue | null>(null)
const MlContext = createContext<MlState | null>(null)
const JobsContext = createContext<Record<string, JobProgress> | null>(null)
const ActionsContext = createContext<ActionsValue | null>(null)

const initialRecording: RecordingState = {
  status: 'idle',
  meetingId: null,
  startedAt: null,
  durationSec: 0,
  repairing: false
}

function applyTheme(theme: PublicSettings['theme']): void {
  const root = document.documentElement
  const dark =
    theme === 'dark' ||
    (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches)
  root.classList.toggle('dark', dark)
}

function currentLocale(settings: PublicSettings | null): Locale {
  return resolveLocale(settings?.language ?? 'system', navigator.language)
}

function applyLocale(locale: Locale): void {
  const root = document.documentElement
  root.lang = locale
  root.dir = isRtl(locale) ? 'rtl' : 'ltr'
}

export function AppProvider({ children }: { children: ReactNode }): ReactNode {
  const [settings, setSettings] = useState<PublicSettings | null>(null)
  const [meetings, setMeetings] = useState<Meeting[]>([])
  const [recording, setRecording] = useState<RecordingState>(initialRecording)
  const [ml, setMl] = useState<MlState>({
    status: 'idle',
    message: '',
    asrResolvedDevice: null,
    progress: null
  })
  const [jobs, setJobs] = useState<Record<string, JobProgress>>({})
  const [loading, setLoading] = useState(true)

  const runTranscription = useCallback(
    async (id: string, diarize: boolean, numSpeakers?: number) => {
      await window.api.transcription.run(id, { diarize, numSpeakers })
    },
    []
  )

  const runNotes = useCallback(async (id: string) => {
    await window.api.transcription.runNotes(id)
  }, [])

  const refreshMeetings = useCallback(async () => {
    const list = await window.api.meetings.list()
    setMeetings(list)
  }, [])

  const updateSettings = useCallback(async (patch: SettingsPatch) => {
    const next = await window.api.settings.set(patch)
    setSettings(next)
    if ('theme' in patch) applyTheme(next.theme)
    if ('language' in patch) applyLocale(currentLocale(next))
  }, [])

  const setSecret = useCallback(async (update: SecretUpdate) => {
    setSettings(await window.api.settings.setSecret(update))
  }, [])

  const refreshSettings = useCallback(async () => {
    setSettings(await window.api.settings.get())
  }, [])

  const toggleRecording = useCallback(async () => {
    await window.api.recording.toggle()
  }, [])

  // A meeting.json that cannot be read right now (another program holds it, a cloud file not yet
  // downloaded, a drive not connected) sends no change event when it comes back: read the list again
  // a little later, for as long as such a meeting is in it.
  const anyUnavailable = meetings.some((m) => m.readErrorKind === 'unavailable')
  useEffect(() => {
    if (!anyUnavailable) return
    const timer = setTimeout(() => void refreshMeetings(), UNAVAILABLE_RETRY_MS)
    return () => clearTimeout(timer)
  }, [anyUnavailable, meetings, refreshMeetings])

  useEffect(() => {
    let active = true
    void (async () => {
      const [s, r] = await Promise.all([
        window.api.settings.get(),
        window.api.recording.get()
      ])
      if (!active) return
      setSettings(s)
      applyTheme(s.theme)
      applyLocale(resolveLocale(s.language, navigator.language))
      setRecording(r)
      const mlState = await window.api.ml.get()
      if (active) setMl(mlState)
      await refreshMeetings()
      setLoading(false)
    })()

    const offState = window.api.recording.onState((state) => setRecording(state))
    const offChanged = window.api.meetings.onChanged(() => void refreshMeetings())
    const offMl = window.api.ml.onStatus((s) => setMl(s))
    const offJob = window.api.transcription.onProgress((p) =>
      setJobs((prev) => ({ ...prev, [`${p.meetingId}:${p.kind}`]: p }))
    )
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const onScheme = (): void => {
      // Re-apply only when following the system theme.
      window.api.settings.get().then((s) => {
        if (s.theme === 'system') applyTheme('system')
      })
    }
    mq.addEventListener('change', onScheme)

    return () => {
      active = false
      offState()
      offChanged()
      offMl()
      offJob()
      mq.removeEventListener('change', onScheme)
    }
  }, [refreshMeetings])

  const locale = useMemo(() => currentLocale(settings), [settings])
  const t = useCallback<TranslateFn>((key, vars) => translate(locale, key, vars), [locale])

  const value = useMemo<AppContextValue>(
    () => ({
      settings,
      meetings,
      recording,
      ml,
      jobs,
      loading,
      locale,
      t,
      refreshMeetings,
      updateSettings,
      setSecret,
      refreshSettings,
      toggleRecording,
      runTranscription,
      runNotes
    }),
    [
      settings,
      meetings,
      recording,
      ml,
      jobs,
      loading,
      locale,
      t,
      refreshMeetings,
      updateSettings,
      setSecret,
      refreshSettings,
      toggleRecording,
      runTranscription,
      runNotes
    ]
  )

  const i18n = useMemo<I18nValue>(() => ({ locale, t }), [locale, t])
  const settingsValue = useMemo<SettingsValue>(
    () => ({ settings, updateSettings, setSecret, refreshSettings }),
    [settings, updateSettings, setSecret, refreshSettings]
  )
  const meetingsValue = useMemo<MeetingsValue>(
    () => ({ meetings, loading, refreshMeetings }),
    [meetings, loading, refreshMeetings]
  )
  const live = useMemo<LiveValue>(
    () => ({ status: recording.status, meetingId: recording.meetingId }),
    [recording.status, recording.meetingId]
  )
  const actions = useMemo<ActionsValue>(
    () => ({ toggleRecording, runTranscription, runNotes }),
    [toggleRecording, runTranscription, runNotes]
  )

  return (
    <AppContext.Provider value={value}>
      <I18nContext.Provider value={i18n}>
        <SettingsContext.Provider value={settingsValue}>
          <MeetingsContext.Provider value={meetingsValue}>
            <LiveContext.Provider value={live}>
              <RecordingContext.Provider value={recording}>
                <MlContext.Provider value={ml}>
                  <JobsContext.Provider value={jobs}>
                    <ActionsContext.Provider value={actions}>{children}</ActionsContext.Provider>
                  </JobsContext.Provider>
                </MlContext.Provider>
              </RecordingContext.Provider>
            </LiveContext.Provider>
          </MeetingsContext.Provider>
        </SettingsContext.Provider>
      </I18nContext.Provider>
    </AppContext.Provider>
  )
}

function need<T>(value: T | null, hook: string): T {
  if (value === null) throw new Error(`${hook} must be used within AppProvider`)
  return value
}

/** All of the state. A component that uses it re-renders on every change, the recording timer
 *  included: the meeting screen uses the narrow hooks below instead. */
export function useApp(): AppContextValue {
  return need(useContext(AppContext), 'useApp')
}

/** The language and the translate function. */
export function useT(): I18nValue {
  return need(useContext(I18nContext), 'useT')
}

export function useSettings(): SettingsValue {
  return need(useContext(SettingsContext), 'useSettings')
}

export function useMeetings(): MeetingsValue {
  return need(useContext(MeetingsContext), 'useMeetings')
}

/** The whole recording state, its timer included (changes every second while recording). */
export function useRecording(): RecordingState {
  return need(useContext(RecordingContext), 'useRecording')
}

/** Which meeting is being recorded or saved, without the timer. */
export function useLiveRecording(): LiveValue {
  return need(useContext(LiveContext), 'useLiveRecording')
}

export function useMl(): MlState {
  return need(useContext(MlContext), 'useMl')
}

/** The latest progress of every job, by jobKey. */
export function useJobs(): Record<string, JobProgress> {
  return need(useContext(JobsContext), 'useJobs')
}

export function useActions(): ActionsValue {
  return need(useContext(ActionsContext), 'useActions')
}
