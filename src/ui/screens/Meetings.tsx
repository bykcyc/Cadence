import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  AudioLines,
  ChevronLeft,
  FolderOpen,
  Pencil,
  Check,
  FileText,
  Users,
  StickyNote,
  Clock,
  Mic,
  Wand2,
  AlertCircle,
  CheckCircle2,
  Circle,
  Trash2,
  Sparkles
} from 'lucide-react'
import type {
  ArtifactState,
  JobKind,
  Meeting,
  TranscriptFile,
  TranscriptPartial,
  TranscriptSegment
} from '@shared/types'
import { currentModel } from '@shared/notes'
import { keyReady } from '@shared/llm'
import {
  jobKey,
  useActions,
  useJobs,
  useLiveRecording,
  useMeetings,
  useMl,
  useSettings,
  useT
} from '../state/app'
import { formatDuration, formatDateTime, formatRelativeDay, formatTime, formatTimeRanges } from '../lib/format'
import { mediaUrl } from '../lib/media'
import { cn } from '../lib/cn'
import { ipcErrorText } from '../lib/errors'
import { Badge, Button, Card, IconButton, Spinner, Toggle } from '../components/ui'
import { TrackBadges } from '../components/TrackBadges'
import { VirtualList } from '../components/VirtualList'
import { activeSegment, estimateRowHeight } from '../lib/virtual'

/** A job that is running or waiting in the (one-at-a-time) ML queue. */
function isBusy(status: string | undefined): boolean {
  return status === 'running' || status === 'queued'
}

/** Busy state of one job. A live job event from this session is authoritative — every job ends with
 *  a done/error event — so a stale status left in meeting.json (e.g. a failed write) can't pin the
 *  spinner forever. Without one (fresh window), fall back to the stored status. */
function jobBusy(job: { status: string } | undefined, stored: string): boolean {
  return job ? isBusy(job.status) : isBusy(stored)
}

/** This meeting is the recording that is running or being saved: Delete, Transcribe and Rename stay
 *  off until it is saved (main refuses them too). */
function useLive(meeting: Meeting): boolean {
  // Only which meeting is live: the recording's timer does not re-render the meeting screen.
  const recording = useLiveRecording()
  return recording.status !== 'idle' && recording.meetingId === meeting.id
}

/** Why the meeting.json of a meeting cannot be read, for the user, or null when it can: damaged
 *  (fix or delete it), or not readable right now (locked, a cloud file not downloaded). */
function readErrorText(meeting: Meeting, t: (key: string, vars?: Record<string, string>) => string): string | null {
  if (meeting.readError === undefined) return null
  const key = meeting.readErrorKind === 'unavailable' ? 'meeting.unavailable' : 'meeting.unreadable'
  return t(key, { reason: meeting.readError })
}

/** Why the meeting cannot be changed now (for a tooltip), or null: it is the recording that is
 *  running or being saved, or its meeting.json cannot be read (main refuses both too). Delete and
 *  Open folder stay available for an unreadable one. */
function useEditBlock(meeting: Meeting): string | null {
  const { t } = useT()
  const live = useLive(meeting)
  if (live) return t('tip.live')
  return readErrorText(meeting, t)
}

/** Renaming a meeting in place. The draft starts from the title shown when editing begins, and a
 *  draft left as it was renames nothing: a title made meanwhile (automatic title, a bot) stays, and
 *  is not marked as typed by the user. */
function useTitleEditor(meeting: Meeting): {
  editing: boolean
  draft: string
  setDraft: (v: string) => void
  start: () => void
  save: () => Promise<void>
  cancel: () => void
} {
  const { refreshMeetings } = useMeetings()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(meeting.title)
  const from = useRef(meeting.title)
  // Ends at the first of Enter, Escape or blur (the input's blur can follow the other two).
  const open = useRef(false)
  const start = (): void => {
    from.current = meeting.title
    open.current = true
    setDraft(meeting.title)
    setEditing(true)
  }
  const cancel = (): void => {
    open.current = false
    setEditing(false)
  }
  const save = async (): Promise<void> => {
    if (!open.current) return
    open.current = false
    setEditing(false)
    const trimmed = draft.trim()
    if (!trimmed || trimmed === from.current || trimmed === meeting.title) return
    try {
      await window.api.meetings.rename(meeting.id, trimmed)
    } catch (e) {
      console.warn('rename failed:', ipcErrorText(e))
    }
    await refreshMeetings()
  }
  return { editing, draft, setDraft, start, save, cancel }
}

/** A job works on this meeting (transcript, speakers, notes or title, queued or running): Delete
 *  stays off until it ends (main refuses it too). */
function useJobsBusy(meeting: Meeting): boolean {
  const jobs = useJobs()
  return (['transcript', 'diarizedTranscript', 'notes', 'title'] as const).some((k) =>
    jobBusy(jobs[jobKey(meeting.id, k)], k === 'title' ? 'none' : meeting.artifacts[k].status)
  )
}

/** Marks next to a title: "auto" when the language model made it, a warning when meeting.json cannot
 *  be read, a spinner while a title is being made. */
function TitleMarks({ meeting }: { meeting: Meeting }): ReactNode {
  const jobs = useJobs()
  const { t } = useT()
  const making = jobBusy(jobs[jobKey(meeting.id, 'title')], 'none')
  return (
    <>
      {meeting.titleSource === 'auto' && (
        <span
          title={t('title.autoTip')}
          className="shrink-0 rounded bg-accent-50 px-1.5 py-px text-[10px] font-medium text-accent-600 dark:bg-accent-500/15 dark:text-accent-300"
        >
          {t('title.auto')}
        </span>
      )}
      {meeting.readError !== undefined && (
        <span
          title={readErrorText(meeting, t) ?? undefined}
          className="inline-flex shrink-0 items-center gap-1 rounded bg-red-50 px-1.5 py-px text-[10px] font-medium text-red-600 dark:bg-red-500/15 dark:text-red-300"
        >
          <AlertCircle className="h-3 w-3" />
          {t(meeting.readErrorKind === 'unavailable' ? 'meeting.unavailableBadge' : 'meeting.readErrorBadge')}
        </span>
      )}
      {making && <Spinner className="h-3.5 w-3.5 shrink-0" />}
    </>
  )
}

/** "Make the title again" (with the language model, also over a title typed by the user). An error
 *  is shown in the button's tooltip and next to it until the next try. */
function RegenerateTitle({ meeting, compact }: { meeting: Meeting; compact?: boolean }): ReactNode {
  const jobs = useJobs()
  const { settings } = useSettings()
  const { refreshMeetings } = useMeetings()
  const { t } = useT()
  const [error, setError] = useState<string | null>(null)
  const blocked = useEditBlock(meeting)
  const making = jobBusy(jobs[jobKey(meeting.id, 'title')], 'none')
  const hasText =
    meeting.artifacts.transcript.status === 'done' ||
    meeting.artifacts.diarizedTranscript.status === 'done' ||
    meeting.artifacts.notes.status === 'done'
  const keyMissing = !(settings && keyReady(settings))
  const disabled = blocked !== null || making || !hasText || keyMissing
  const tip = blocked
    ? blocked
    : !hasText
      ? t('tip.needTranscript')
      : keyMissing
        ? t('notes.needApiKey')
        : (error ?? t('title.regenerate'))
  const run = async (): Promise<void> => {
    setError(null)
    const r = await window.api.transcription.runTitle(meeting.id).catch((e: unknown) => ({
      ok: false as const,
      error: ipcErrorText(e)
    }))
    if (!r.ok) setError(r.error)
    await refreshMeetings()
  }
  return (
    <span className="inline-flex items-center gap-1">
      <IconButton
        className={cn(compact && 'h-6 w-6', error && 'text-red-500')}
        title={tip}
        disabled={disabled}
        onClick={(e) => {
          e.stopPropagation()
          void run()
        }}
      >
        <Sparkles className={compact ? 'h-3.5 w-3.5' : 'h-4 w-4'} />
      </IconButton>
      {error && !compact && <span className="max-w-[16rem] truncate text-xs text-red-500" title={error}>{error}</span>}
    </span>
  )
}

type Filter = 'all' | 'unprocessed' | 'processed'

function meetingIdFromHash(): string | null {
  const m = window.location.hash.match(/^#meeting\/(.+)$/)
  return m ? decodeURIComponent(m[1]) : null
}

export function MeetingsScreen(): ReactNode {
  const { meetings, loading } = useMeetings()
  const [selectedId, setSelectedId] = useState<string | null>(meetingIdFromHash)
  // Deep-link support (used for automated screenshots; harmless otherwise).
  useEffect(() => {
    const onHash = (): void => {
      const id = meetingIdFromHash()
      if (id) setSelectedId(id)
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])
  const selected = meetings.find((m) => m.id === selectedId) ?? null

  if (selected) {
    return <MeetingDetail meeting={selected} onBack={() => setSelectedId(null)} />
  }
  return <MeetingList meetings={meetings} loading={loading} onOpen={setSelectedId} />
}

function RowActions({ meeting }: { meeting: Meeting }): ReactNode {
  const { runTranscription, runNotes } = useActions()
  const jobs = useJobs()
  const { settings } = useSettings()
  const { t } = useT()
  const blocked = useEditBlock(meeting)
  const hasTranscript =
    meeting.artifacts.transcript.status === 'done' ||
    meeting.artifacts.diarizedTranscript.status === 'done'

  const items: {
    key: JobKind
    label: string
    icon: typeof FileText
    artifact: ArtifactState
    run: () => Promise<void>
    disabled?: boolean
    title?: string
  }[] = [
    {
      key: 'transcript',
      label: t('action.transcript'),
      icon: FileText,
      artifact: meeting.artifacts.transcript,
      run: () => runTranscription(meeting.id, false)
    },
    {
      key: 'diarizedTranscript',
      label: t('action.speakers'),
      icon: Users,
      artifact: meeting.artifacts.diarizedTranscript,
      run: () => runTranscription(meeting.id, true),
      title: settings?.hfTokenTail != null ? undefined : t('tip.needHfToken')
    },
    {
      key: 'notes',
      label: t('action.notes'),
      icon: StickyNote,
      artifact: meeting.artifacts.notes,
      run: () => runNotes(meeting.id),
      disabled: !hasTranscript,
      title: hasTranscript ? undefined : t('tip.needTranscript')
    }
  ]

  return (
    <div className="flex items-center gap-1.5">
      {items.map((it) => {
        const job = jobs[jobKey(meeting.id, it.key)]
        const running = jobBusy(job, it.artifact.status)
        const done = it.artifact.status === 'done'
        const error = it.artifact.status === 'error'
        // A transcript with gaps (some chunks failed in recognition): done, but flagged.
        const partial = done && it.artifact.partial === true
        const Icon = it.icon
        return (
          <button
            key={it.key}
            title={blocked ?? (partial ? t('transcript.partialTip') : it.title)}
            disabled={running || it.disabled || blocked !== null}
            onClick={(e) => {
              e.stopPropagation()
              void it.run()
            }}
            className={cn(
              'app-no-drag inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors disabled:opacity-40',
              partial
                ? 'bg-amber-50 text-amber-600 hover:bg-amber-100 dark:bg-amber-500/15 dark:text-amber-300'
                : done
                  ? 'bg-emerald-50 text-emerald-600 hover:bg-emerald-100 dark:bg-emerald-500/15 dark:text-emerald-300'
                  : error
                    ? 'bg-red-50 text-red-500 hover:bg-red-100 dark:bg-red-500/15 dark:text-red-300'
                    : 'bg-neutral-100 text-neutral-500 hover:bg-neutral-200 hover:text-neutral-800 dark:bg-neutral-700/60 dark:text-neutral-300 dark:hover:bg-neutral-700'
            )}
          >
            {running ? (
              <Spinner className="h-3.5 w-3.5" />
            ) : partial ? (
              <AlertCircle className="h-3.5 w-3.5" />
            ) : done ? (
              <Check className="h-3.5 w-3.5" />
            ) : (
              <Icon className="h-3.5 w-3.5" />
            )}
            {it.label}
          </button>
        )
      })}
    </div>
  )
}

function MeetingList({
  meetings,
  loading,
  onOpen
}: {
  meetings: Meeting[]
  loading: boolean
  onOpen: (id: string) => void
}): ReactNode {
  const { t } = useT()
  const [filter, setFilter] = useState<Filter>('all')
  const filtered = meetings.filter((m) =>
    filter === 'all' ? true : filter === 'processed' ? m.processed : !m.processed
  )
  const filters: { id: Filter; label: string }[] = [
    { id: 'all', label: t('filter.all') },
    { id: 'unprocessed', label: t('filter.unprocessed') },
    { id: 'processed', label: t('filter.processed') }
  ]

  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center justify-between gap-4 px-8 pt-7 pb-4">
        <div>
          <h1 className="text-xl font-semibold text-neutral-900 dark:text-white">
            {t('meetings.title')}
          </h1>
          <p className="text-sm text-neutral-500">
            {meetings.length > 0 ? t('meetings.count', { n: meetings.length }) : t('meetings.none')}
          </p>
        </div>
        {meetings.length > 0 && (
          <div className="inline-flex rounded-lg bg-neutral-100 p-0.5 dark:bg-neutral-700/60">
            {filters.map((f) => (
              <button
                key={f.id}
                onClick={() => setFilter(f.id)}
                className={cn(
                  'rounded-md px-3 py-1 text-sm font-medium transition-colors',
                  filter === f.id
                    ? 'bg-white text-neutral-900 shadow-sm dark:bg-neutral-900 dark:text-white'
                    : 'text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200'
                )}
              >
                {f.label}
              </button>
            ))}
          </div>
        )}
      </header>

      <div className="flex-1 overflow-y-auto px-8 pt-1 pb-8">
        {loading ? (
          <div className="flex h-full items-center justify-center text-neutral-400">
            <Spinner />
          </div>
        ) : meetings.length === 0 ? (
          <EmptyState />
        ) : filtered.length === 0 ? (
          <div className="py-16 text-center text-sm text-neutral-500">
            {t('meetings.emptyFilter')}
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {filtered.map((m) => (
              <MeetingRow key={m.id} meeting={m} onOpen={() => onOpen(m.id)} />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

function EmptyState(): ReactNode {
  const { t } = useT()
  return (
    <div className="flex h-full flex-col items-center justify-center text-center">
      <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-accent-50 text-accent-500 dark:bg-accent-500/15">
        <Mic className="h-8 w-8" />
      </div>
      <h2 className="mt-4 text-base font-semibold text-neutral-800 dark:text-neutral-100">
        {t('meetings.emptyTitle')}
      </h2>
      <p className="mt-1 max-w-xs text-sm text-neutral-500">{t('meetings.emptyText')}</p>
    </div>
  )
}

function MeetingRow({ meeting, onOpen }: { meeting: Meeting; onOpen: () => void }): ReactNode {
  const { refreshMeetings } = useMeetings()
  const { t } = useT()
  const { editing, draft, setDraft, start, save, cancel } = useTitleEditor(meeting)
  const live = useLive(meeting)
  const blocked = useEditBlock(meeting)
  const jobsBusy = useJobsBusy(meeting)

  return (
    <div
      onClick={() => !editing && onOpen()}
      className="group flex cursor-pointer items-center gap-4 rounded-xl bg-white px-4 py-3 ring-1 ring-neutral-200/70 transition-all hover:ring-accent-300 hover:shadow-sm dark:bg-neutral-800/50 dark:ring-neutral-700/60 dark:hover:ring-accent-500/50"
    >
      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-neutral-100 text-neutral-400 dark:bg-neutral-700/60">
        <AudioLines className="h-5 w-5" />
      </div>

      <div className="min-w-0 flex-1">
        {editing ? (
          <input
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void save()
              if (e.key === 'Escape') cancel()
            }}
            onBlur={() => void save()}
            className="w-full rounded-md border border-accent-400 bg-white px-2 py-1 text-sm font-medium text-neutral-900 focus:outline-none dark:bg-neutral-900 dark:text-white"
          />
        ) : (
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-sm font-medium text-neutral-900 dark:text-neutral-100">
              {meeting.title}
            </span>
            <TitleMarks meeting={meeting} />
          </div>
        )}
        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-neutral-500">
          <span>
            {formatRelativeDay(meeting.createdAt)}, {formatTime(meeting.createdAt)}
          </span>
          <span className="text-neutral-300 dark:text-neutral-600">•</span>
          <span className="inline-flex items-center gap-1 tabular-nums">
            <Clock className="h-3 w-3" />
            {formatDuration(meeting.durationSec)}
          </span>
          <TrackBadges meeting={meeting} />
        </div>
      </div>

      <RowActions meeting={meeting} />

      <button
        title={
          meeting.readError !== undefined
            ? (blocked ?? undefined)
            : meeting.processed
              ? t('meetings.unmarkProcessed')
              : t('meetings.markProcessed')
        }
        disabled={meeting.readError !== undefined}
        onClick={(e) => {
          e.stopPropagation()
          void window.api.meetings.setProcessed(meeting.id, !meeting.processed).then(refreshMeetings)
        }}
        className={cn(
          'app-no-drag flex h-8 w-8 items-center justify-center rounded-lg transition-colors disabled:opacity-40',
          meeting.processed
            ? 'text-emerald-500 hover:bg-emerald-50 dark:hover:bg-emerald-500/10'
            : 'text-neutral-300 hover:bg-neutral-200/70 hover:text-neutral-500 dark:text-neutral-600 dark:hover:bg-neutral-700/70'
        )}
      >
        {meeting.processed ? (
          <CheckCircle2 className="h-5 w-5" />
        ) : (
          <Circle className="h-5 w-5" />
        )}
      </button>

      <div className="flex items-center gap-1">
        <RegenerateTitle meeting={meeting} compact />
        <IconButton
          title={blocked ?? t('common.rename')}
          disabled={blocked !== null}
          // The input's blur saves the draft before this click; a click on Check must not open it again.
          onMouseDown={(e) => editing && e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation()
            if (editing) void save()
            else start()
          }}
        >
          {editing ? <Check className="h-4 w-4" /> : <Pencil className="h-4 w-4" />}
        </IconButton>
        <IconButton
          title={t('common.openFolder')}
          onClick={(e) => {
            e.stopPropagation()
            void window.api.meetings.openFolder(meeting.id)
          }}
        >
          <FolderOpen className="h-4 w-4" />
        </IconButton>
        <IconButton
          title={live ? t('tip.live') : jobsBusy ? t('tip.busyDelete') : t('common.delete')}
          disabled={live || jobsBusy}
          className="hover:bg-red-50 hover:text-red-500 dark:hover:bg-red-500/10"
          onClick={(e) => {
            e.stopPropagation()
            releaseAudioHandles() // free mic.flac/etc. so the OS allows the folder to be removed
            void window.api.meetings.delete(meeting.id).then((ok) => {
              if (ok) void refreshMeetings()
            })
          }}
        >
          <Trash2 className="h-4 w-4" />
        </IconButton>
      </div>
    </div>
  )
}

/** Release any <audio> element's file handle before deleting a recording. Chromium keeps the media
 *  file (mic.flac etc.) open while an <audio> has a src — even paused or scrolled off-screen — which
 *  on Windows blocked the app's own delete (and manual deletion) with "file in use". Clearing src +
 *  load() aborts the source so the OS frees the file. */
function releaseAudioHandles(): void {
  document.querySelectorAll('audio').forEach((a) => {
    try {
      a.pause()
      a.removeAttribute('src')
      a.load()
    } catch {
      /* ignore */
    }
  })
}

function AudioPlayer({ meeting }: { meeting: Meeting }): ReactNode {
  const { t } = useT()
  const tracks = [
    meeting.audio.mixed && { key: 'mixed', label: t('audio.mix'), file: meeting.audio.mixed },
    meeting.audio.mic && { key: 'mic', label: t('audio.mic'), file: meeting.audio.mic },
    meeting.audio.system && { key: 'system', label: t('audio.system'), file: meeting.audio.system }
  ].filter(Boolean) as { key: string; label: string; file: string }[]
  const [active, setActive] = useState(0)
  useEffect(() => setActive(0), [meeting.id])
  // Release the audio file handle when leaving this player (navigate back / switch meeting), so a
  // later delete of the recording isn't blocked by Windows still holding the file open.
  useEffect(() => () => releaseAudioHandles(), [meeting.id])
  const current = tracks[active]

  return (
    <Card className="p-5">
      <div className="mb-3 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-sm font-medium text-neutral-700 dark:text-neutral-200">
          <AudioLines className="h-4 w-4 text-accent-500" />
          {t('audio.title')} ({formatDuration(meeting.durationSec)})
        </div>
        {tracks.length > 1 && (
          <div className="inline-flex rounded-lg bg-neutral-100 p-0.5 dark:bg-neutral-700/60">
            {tracks.map((tr, i) => (
              <button
                key={tr.key}
                onClick={() => setActive(i)}
                className={cn(
                  'rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
                  i === active
                    ? 'bg-white text-neutral-900 shadow-sm dark:bg-neutral-900 dark:text-white'
                    : 'text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200'
                )}
              >
                {tr.label}
              </button>
            ))}
          </div>
        )}
      </div>
      {current ? (
        <>
          <audio
            key={current.file}
            data-meeting-player=""
            controls
            src={mediaUrl(meeting.id, current.file)}
            className="w-full"
          />
          <div className="mt-2 text-xs text-neutral-400">
            {current.label} · {meeting.audio.format.toUpperCase()}
          </div>
        </>
      ) : (
        <p className="text-sm text-neutral-400">{t('audio.notFound')}</p>
      )}
    </Card>
  )
}

function MeetingDetail({ meeting, onBack }: { meeting: Meeting; onBack: () => void }): ReactNode {
  const { refreshMeetings } = useMeetings()
  const { t } = useT()
  const { editing, draft, setDraft, start, save, cancel } = useTitleEditor(meeting)
  const live = useLive(meeting)
  const blocked = useEditBlock(meeting)
  const jobsBusy = useJobsBusy(meeting)

  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center gap-3 px-8 pt-7 pb-4">
        <IconButton onClick={onBack} title={t('detail.back')}>
          <ChevronLeft className="h-5 w-5" />
        </IconButton>
        <div className="min-w-0 flex-1">
          {editing ? (
            <input
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void save()
                if (e.key === 'Escape') cancel()
              }}
              onBlur={() => void save()}
              className="w-full rounded-md border border-accent-400 bg-white px-2 py-1 text-lg font-semibold text-neutral-900 focus:outline-none dark:bg-neutral-900 dark:text-white"
            />
          ) : (
            <h1
              className="flex items-center gap-2 truncate text-lg font-semibold text-neutral-900 dark:text-white"
              onDoubleClick={() => blocked === null && start()}
            >
              <span className="truncate">{meeting.title}</span>
              <TitleMarks meeting={meeting} />
              <IconButton
                className="h-6 w-6"
                title={blocked ?? t('common.rename')}
                disabled={blocked !== null}
                onClick={start}
              >
                <Pencil className="h-3.5 w-3.5" />
              </IconButton>
              <RegenerateTitle meeting={meeting} compact />
            </h1>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm text-neutral-500">{formatDateTime(meeting.createdAt)}</p>
            <TrackBadges meeting={meeting} />
          </div>
        </div>
        <label className="flex items-center gap-2 text-sm text-neutral-600 dark:text-neutral-300">
          {t('detail.processed')}
          <Toggle
            checked={meeting.processed}
            disabled={meeting.readError !== undefined}
            onChange={(v) =>
              void window.api.meetings.setProcessed(meeting.id, v).then(refreshMeetings)
            }
          />
        </label>
        <Button variant="secondary" onClick={() => void window.api.meetings.openFolder(meeting.id)}>
          <FolderOpen className="h-4 w-4" />
          {t('detail.folder')}
        </Button>
        <Button
          variant="ghost"
          title={live ? t('tip.live') : jobsBusy ? t('tip.busyDelete') : t('detail.delete')}
          disabled={live || jobsBusy}
          className="text-red-500 hover:bg-red-50 dark:hover:bg-red-500/10"
          onClick={async () => {
            releaseAudioHandles() // free the recording's audio file so delete isn't blocked
            const ok = await window.api.meetings.delete(meeting.id)
            if (ok) onBack()
          }}
        >
          <Trash2 className="h-4 w-4" />
        </Button>
      </header>

      <div className="flex-1 space-y-4 overflow-y-auto px-8 pb-8">
        <AudioPlayer meeting={meeting} />

        <TranscriptSection meeting={meeting} />
        <NotesSection meeting={meeting} />
      </div>
    </div>
  )
}

const MiniMarkdown = memo(function MiniMarkdown({ text }: { text: string }): ReactNode {
  const lines = text.split(/\r?\n/)
  const inline = (s: string): ReactNode => {
    const parts = s.split(/(\*\*[^*]+\*\*)/g)
    return parts.map((p, i) =>
      p.startsWith('**') && p.endsWith('**') ? <strong key={i}>{p.slice(2, -2)}</strong> : p
    )
  }
  return (
    <div className="space-y-1.5 text-sm leading-relaxed text-neutral-800 dark:text-neutral-100">
      {lines.map((line, i) => {
        const t = line.trim()
        if (!t) return <div key={i} className="h-1" />
        if (t.startsWith('### '))
          return <h4 key={i} className="pt-1 text-sm font-semibold">{inline(t.slice(4))}</h4>
        if (t.startsWith('## '))
          return <h3 key={i} className="pt-2 text-base font-semibold">{inline(t.slice(3))}</h3>
        if (t.startsWith('# '))
          return <h2 key={i} className="pt-2 text-lg font-semibold">{inline(t.slice(2))}</h2>
        if (/^[-*]\s/.test(t))
          return (
            <div key={i} className="flex gap-2 pl-2">
              <span className="text-accent-500">•</span>
              <span>{inline(t.replace(/^[-*]\s/, ''))}</span>
            </div>
          )
        if (/^\d+[.)]\s/.test(t))
          return (
            <div key={i} className="flex gap-2 pl-2">
              <span className="text-accent-500">{t.match(/^\d+/)?.[0]}.</span>
              <span>{inline(t.replace(/^\d+[.)]\s/, ''))}</span>
            </div>
          )
        return <p key={i}>{inline(t)}</p>
      })}
    </div>
  )
})

function NotesSection({ meeting }: { meeting: Meeting }): ReactNode {
  const { runNotes } = useActions()
  const jobs = useJobs()
  const { settings } = useSettings()
  const { t } = useT()
  const blocked = useEditBlock(meeting)
  const [notes, setNotes] = useState<string | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const n = meeting.artifacts.notes
  const job = jobs[jobKey(meeting.id, 'notes')]
  const running = jobBusy(job, n.status)
  const hasTranscript =
    meeting.artifacts.transcript.status === 'done' ||
    meeting.artifacts.diarizedTranscript.status === 'done'

  // Read through IPC: since Electron 45 (Chromium 156) the page may not fetch() a tmedia:// URL.
  useEffect(() => {
    let current = true
    setLoadFailed(false)
    if (n.status === 'done' && n.path) {
      void window.api.meetings
        .readText(meeting.id, n.path)
        .catch(() => null)
        .then((text) => {
          if (!current) return
          setNotes(text)
          setLoadFailed(text === null)
        })
    } else setNotes(null)
    return () => {
      current = false
    }
  }, [meeting.id, n.status, n.path, n.completedAt])

  return (
    <Card className="p-5">
      <div className="mb-3 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-sm font-medium text-neutral-700 dark:text-neutral-200">
          <StickyNote className="h-4 w-4 text-accent-500" />
          {t('notes.title')}
          {/* Show the currently-configured model (updates when you change provider/model),
              not the historical artifact model that produced the existing notes. */}
          {settings && currentModel(settings) && (
            <span className="text-xs font-normal text-neutral-400">{currentModel(settings)}</span>
          )}
        </div>
        <Button
          variant="primary"
          disabled={running || !hasTranscript || blocked !== null}
          title={
            blocked
              ? blocked
              : !hasTranscript
                ? t('tip.needTranscript')
                : !(settings && keyReady(settings))
                  ? t('notes.needApiKey')
                  : ''
          }
          onClick={() => void runNotes(meeting.id)}
        >
          {running ? <Spinner className="text-white" /> : <Wand2 className="h-4 w-4" />}
          {n.status === 'done' ? t('notes.update') : t('notes.make')}
        </Button>
      </div>

      {running ? (
        <div className="py-6">
          <div className="flex items-center gap-3 text-sm text-neutral-500">
            <Spinner />
            <span>{job?.message ?? t('common.processing')}</span>
            {typeof job?.percent === 'number' && (
              <span className="ml-auto tabular-nums text-neutral-400">
                {Math.round(job.percent * 100)}%
              </span>
            )}
          </div>
          {typeof job?.percent === 'number' && (
            <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-neutral-200 dark:bg-neutral-700">
              <div
                className="h-full rounded-full bg-accent-500 transition-[width] duration-300 ease-out"
                style={{ width: `${Math.max(2, Math.round(job.percent * 100))}%` }}
              />
            </div>
          )}
        </div>
      ) : n.status === 'error' ? (
        <div className="flex items-start gap-2 rounded-lg bg-red-50 px-4 py-3 text-sm text-red-600 dark:bg-red-500/10 dark:text-red-300">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{n.error ?? job?.message ?? t('common.error')}</span>
        </div>
      ) : notes ? (
        <>
          {n.truncated === true && (
            <div className="mb-3 flex items-start gap-2 rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-700 dark:bg-amber-500/15 dark:text-amber-200">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{t('notes.truncated')}</span>
            </div>
          )}
          <MiniMarkdown text={notes} />
        </>
      ) : loadFailed ? (
        <div className="flex items-start gap-2 rounded-lg bg-red-50 px-4 py-3 text-sm text-red-600 dark:bg-red-500/10 dark:text-red-300">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{t('notes.loadError')}</span>
        </div>
      ) : (
        <p className="py-4 text-sm text-neutral-500">
          {hasTranscript ? t('notes.empty') : t('notes.needTranscript')}
        </p>
      )}
    </Card>
  )
}

function MlBanner(): ReactNode {
  const ml = useMl()
  const { settings } = useSettings()
  const { t } = useT()
  if (ml.status === 'setup' || ml.status === 'starting') {
    return (
      <div className="mb-4 flex items-center gap-3 rounded-xl bg-accent-50 px-4 py-3 text-sm text-accent-700 dark:bg-accent-500/15 dark:text-accent-100">
        <Spinner />
        <div className="min-w-0">
          <div className="font-medium">
            {ml.status === 'setup' ? t('ml.preparing') : t('ml.starting')}
          </div>
          <div className="truncate text-xs opacity-80">{ml.message}</div>
        </div>
      </div>
    )
  }
  if (settings?.asrDevice === 'gpu' && ml.asrResolvedDevice === 'cpu') {
    // GPU mode is selected, but once the model loaded its sessions were on the CPU: CUDA did not
    // start (driver, CUDA/cuDNN libraries, no NVIDIA GPU). The reason is in main.log. The resolved
    // device is known only after the model has loaded, and is cleared when the worker stops, so a
    // starting worker never shows this. The default CPU mode on the CPU shows no banner.
    return (
      <div className="mb-4 flex items-center gap-2 rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-700 dark:bg-amber-500/15 dark:text-amber-200">
        <AlertCircle className="h-4 w-4 shrink-0" />
        <span>{t('ml.cpuWarning')}</span>
      </div>
    )
  }
  return null
}

function SpeakerChips({ meeting, speakers }: { meeting: Meeting; speakers: string[] }): ReactNode {
  const { refreshMeetings } = useMeetings()
  const blocked = useEditBlock(meeting)
  const [editing, setEditing] = useState<string | null>(null)
  const [value, setValue] = useState('')

  const save = async (key: string): Promise<void> => {
    setEditing(null)
    const v = value.trim()
    if (v && v !== meeting.speakers[key]) {
      try {
        await window.api.meetings.setSpeakers(meeting.id, { [key]: v })
      } catch (e) {
        console.warn('renaming a speaker failed:', ipcErrorText(e))
      }
      await refreshMeetings()
    }
  }

  if (speakers.length === 0) return null
  return (
    <div className="mb-3 flex flex-wrap gap-2">
      {speakers.map((s) => (
        <span
          key={s}
          className="inline-flex items-center gap-1 rounded-full bg-neutral-100 px-2.5 py-1 text-xs dark:bg-neutral-700/60"
        >
          <span className="h-2 w-2 rounded-full" style={{ background: speakerColor(s) }} />
          {editing === s ? (
            <input
              autoFocus
              value={value}
              onChange={(e) => setValue(e.target.value)}
              onBlur={() => void save(s)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void save(s)
                if (e.key === 'Escape') setEditing(null)
              }}
              className="w-24 bg-transparent focus:outline-none"
            />
          ) : (
            <button
              disabled={blocked !== null}
              title={blocked ?? undefined}
              onClick={() => {
                setEditing(s)
                setValue(meeting.speakers[s] ?? s)
              }}
              className="font-medium hover:underline disabled:no-underline"
            >
              {meeting.speakers[s] ?? s}
            </button>
          )}
        </span>
      ))}
    </div>
  )
}

const SPEAKER_COLORS = ['#5865f2', '#16a34a', '#ea580c', '#db2777', '#0891b2', '#9333ea']
function speakerColor(speaker: string): string {
  if (speaker === 'me') return '#5865f2'
  let hash = 0
  for (let i = 0; i < speaker.length; i++) hash = (hash * 31 + speaker.charCodeAt(i)) >>> 0
  return SPEAKER_COLORS[hash % SPEAKER_COLORS.length]
}

/** Moves the meeting's player to `sec` and plays from there (a click on a time in the transcript). */
function playFrom(sec: number): void {
  const player = document.querySelector<HTMLAudioElement>('audio[data-meeting-player]')
  if (!player || !Number.isFinite(sec)) return
  player.currentTime = Math.max(0, sec)
  void player.play().catch(() => {})
  player.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
}

/** The segment of the transcript the meeting's player is at now, or -1: follows the player's
 *  position (timeupdate, a few times a second, and seeks), but re-renders only when the segment
 *  changes. The player is found by its data-meeting-player mark, so a switch of track is followed. */
function usePlayingSegment(starts: Float64Array, ends: Float64Array): number {
  const [index, setIndex] = useState(-1)
  useEffect(() => {
    const onTime = (e: Event): void => {
      const el = e.target
      if (!(el instanceof HTMLAudioElement) || !el.matches('audio[data-meeting-player]')) return
      // A player without a source (released before a delete) is at no segment.
      const at = el.currentSrc ? activeSegment(starts, ends, el.currentTime) : -1
      setIndex(at)
    }
    // Media events do not bubble, but a listener on the document in the capture phase gets them.
    const events = ['timeupdate', 'seeked', 'loadedmetadata', 'emptied'] as const
    for (const ev of events) document.addEventListener(ev, onTime, true)
    const player = document.querySelector<HTMLAudioElement>('audio[data-meeting-player]')
    if (player?.currentSrc && player.currentTime > 0) setIndex(activeSegment(starts, ends, player.currentTime))
    return () => {
      for (const ev of events) document.removeEventListener(ev, onTime, true)
    }
  }, [starts, ends])
  return index
}

/** One segment of the transcript: memoized, so the rows on screen re-render only when their own
 *  props change (the playing mark moves, a speaker is renamed). */
const TranscriptRow = memo(function TranscriptRow({
  seg,
  label,
  single,
  playing,
  playTitle
}: {
  seg: TranscriptSegment
  label: string
  single: boolean
  playing: boolean
  playTitle: string
}): ReactNode {
  return (
    <div className="pb-3">
      <div
        className={cn(
          'flex gap-3 rounded-lg transition-colors',
          playing && 'bg-accent-50 ring-1 ring-accent-200 dark:bg-accent-500/10 dark:ring-accent-500/30'
        )}
        aria-current={playing ? 'true' : undefined}
      >
        <div className="w-28 shrink-0 pt-0.5 text-right">
          {!single && (
            <div className="truncate text-xs font-medium" style={{ color: speakerColor(seg.speaker) }}>
              {label}
            </div>
          )}
          <button
            type="button"
            onClick={() => playFrom(seg.start)}
            title={playTitle}
            className="text-[11px] tabular-nums text-neutral-400 hover:text-accent-500 hover:underline"
          >
            {formatDuration(seg.start)}
          </button>
        </div>
        <div className="min-w-0 flex-1 break-words text-sm leading-relaxed text-neutral-800 dark:text-neutral-100">
          {seg.text}
        </div>
      </div>
    </div>
  )
})

// Sizes for the height estimate of a row not yet measured (TranscriptRow): the time column (w-28 plus
// the gap), text-sm at leading-relaxed (14 px x 1.625), about 7.4 px a character, the row's bottom
// padding, and the left column's two lines when speakers are shown.
const TIME_COLUMN_PX = 124
const LINE_PX = 22.75
const CHAR_PX = 7.4
const ROW_GAP_PX = 12

function sameSpeakers(a: Record<string, string>, b: Record<string, string>): boolean {
  if (a === b) return true
  const ka = Object.keys(a)
  if (ka.length !== Object.keys(b).length) return false
  return ka.every((k) => a[k] === b[k])
}

/** The segments of a transcript in a virtualized list: a 30,000-word transcript renders only the
 *  rows near the visible part, and re-renders only when the transcript, the speaker names or the
 *  playing segment change, not when the rest of the window does. */
const TranscriptList = memo(
  function TranscriptList({
    file,
    speakerNames,
    single,
    playTitle
  }: {
    file: TranscriptFile
    speakerNames: Record<string, string>
    single: boolean
    playTitle: string
  }): ReactNode {
    const segments = file.segments
    const { starts, ends } = useMemo(() => {
      const s = new Float64Array(segments.length)
      const e = new Float64Array(segments.length)
      segments.forEach((seg, i) => {
        s[i] = Number(seg.start) || 0
        e[i] = Number(seg.end) || s[i]
      })
      return { starts: s, ends: e }
    }, [segments])
    const playing = usePlayingSegment(starts, ends)
    const estimate = useCallback(
      (i: number, width: number) => {
        const chars = width > TIME_COLUMN_PX + 100 ? (width - TIME_COLUMN_PX) / CHAR_PX : 60
        const text = estimateRowHeight(segments[i]?.text.length ?? 0, chars, LINE_PX, 0)
        return Math.max(text, single ? 20 : 38) + ROW_GAP_PX
      },
      [segments, single]
    )
    const renderRow = useCallback(
      (i: number) => {
        const seg = segments[i]
        return (
          <TranscriptRow
            seg={seg}
            label={speakerNames[seg.speaker] ?? seg.speaker}
            single={single}
            playing={i === playing}
            playTitle={playTitle}
          />
        )
      },
      [segments, speakerNames, single, playing, playTitle]
    )
    // Fixed-height, self-scrolling window so a long transcript doesn't grow the whole page.
    return (
      <VirtualList
        count={segments.length}
        estimate={estimate}
        renderRow={renderRow}
        className="max-h-[55vh] overflow-y-auto pr-1"
      />
    )
  },
  (a, b) =>
    a.file === b.file && a.single === b.single && a.playTitle === b.playTitle && sameSpeakers(a.speakerNames, b.speakerNames)
)

function TranscriptView({ file, meeting }: { file: TranscriptFile; meeting: Meeting }): ReactNode {
  const { t } = useT()
  const speakers = useMemo(() => [...new Set(file.segments.map((s) => s.speaker))], [file])
  // Single speaker = a one-stream transcript (e.g. bleed) — drop the speaker column entirely.
  const single = speakers.length <= 1
  return (
    <div>
      {!single && <SpeakerChips meeting={meeting} speakers={speakers} />}
      <TranscriptList file={file} speakerNames={meeting.speakers} single={single} playTitle={t('audio.playFrom')} />
    </div>
  )
}

/** Some chunks of the recording failed in recognition: say how many and which time ranges are
 *  missing from the transcript. */
function PartialNotice({ partial }: { partial: TranscriptPartial }): ReactNode {
  const { t } = useT()
  const ranges = formatTimeRanges(Array.isArray(partial.failedRanges) ? partial.failedRanges : [])
  return (
    <div className="mb-3 flex items-start gap-2 rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-700 dark:bg-amber-500/15 dark:text-amber-200">
      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
      <span>
        {t('transcript.partial', {
          failed: partial.failedChunks,
          total: partial.totalChunks,
          ranges: ranges || '?'
        })}
      </span>
    </div>
  )
}

function TranscriptSection({ meeting }: { meeting: Meeting }): ReactNode {
  const { runTranscription } = useActions()
  const jobs = useJobs()
  const { settings } = useSettings()
  const { t } = useT()
  const blocked = useEditBlock(meeting)
  const [tab, setTab] = useState<'transcript' | 'diarized'>('transcript')
  const [plain, setPlain] = useState<TranscriptFile | null>(null)
  const [diar, setDiar] = useState<TranscriptFile | null>(null)
  // Speaker count hint for diarization: undefined = Auto (let pyannote decide). With bleed
  // (mic on speakers picks up the other side) Auto can over-split, so let the user pin the count.
  const [numSpeakers, setNumSpeakers] = useState<number | undefined>(undefined)

  const tA = meeting.artifacts.transcript
  const dA = meeting.artifacts.diarizedTranscript
  const tJob = jobs[jobKey(meeting.id, 'transcript')]
  const dJob = jobs[jobKey(meeting.id, 'diarizedTranscript')]
  const tRunning = jobBusy(tJob, tA.status)
  const dRunning = jobBusy(dJob, dA.status)

  useEffect(() => {
    if (tA.status === 'done' && tA.path) {
      void window.api.meetings.readArtifact<TranscriptFile>(meeting.id, tA.path).then(setPlain)
    } else setPlain(null)
  }, [meeting.id, tA.status, tA.path])

  useEffect(() => {
    if (dA.status === 'done' && dA.path) {
      void window.api.meetings.readArtifact<TranscriptFile>(meeting.id, dA.path).then(setDiar)
    } else setDiar(null)
  }, [meeting.id, dA.status, dA.path])

  const active = tab === 'transcript' ? plain : diar
  const activeArtifact = tab === 'transcript' ? tA : dA
  const activeJob = tab === 'transcript' ? tJob : dJob
  const activeRunning = tab === 'transcript' ? tRunning : dRunning

  return (
    <Card className="p-5">
      <MlBanner />
      <div className="mb-4 flex items-center justify-between gap-3">
        <div className="inline-flex rounded-lg bg-neutral-100 p-0.5 dark:bg-neutral-700/60">
          {(['transcript', 'diarized'] as const).map((tabId) => (
            <button
              key={tabId}
              onClick={() => setTab(tabId)}
              className={cn(
                'rounded-md px-3 py-1 text-sm font-medium transition-colors',
                tab === tabId
                  ? 'bg-white text-neutral-900 shadow-sm dark:bg-neutral-900 dark:text-white'
                  : 'text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200'
              )}
            >
              {tabId === 'transcript' ? t('tab.transcript') : t('tab.diarized')}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button
            variant="primary"
            disabled={tRunning || blocked !== null}
            title={blocked ?? ''}
            onClick={() => {
              setTab('transcript')
              void runTranscription(meeting.id, false)
            }}
          >
            {tRunning ? <Spinner className="text-white" /> : <FileText className="h-4 w-4" />}
            {tA.status === 'done' ? t('btn.again') : t('btn.transcribe')}
          </Button>
          <select
            value={numSpeakers ?? 'auto'}
            disabled={dRunning}
            title={t('diar.speakers')}
            onChange={(e) =>
              setNumSpeakers(e.target.value === 'auto' ? undefined : Number(e.target.value))
            }
            className="rounded-lg border border-neutral-200 bg-white px-2 py-1.5 text-sm text-neutral-700 disabled:opacity-50 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-200"
          >
            <option value="auto">{`${t('diar.speakers')}: ${t('diar.auto')}`}</option>
            {[2, 3, 4, 5, 6].map((n) => (
              <option key={n} value={n}>{`${t('diar.speakers')}: ${n}`}</option>
            ))}
          </select>
          <Button
            variant="secondary"
            disabled={dRunning || blocked !== null}
            title={blocked ?? (settings?.hfTokenTail != null ? '' : t('tip.needHfToken'))}
            onClick={() => {
              setTab('diarized')
              void runTranscription(meeting.id, true, numSpeakers)
            }}
          >
            {dRunning ? <Spinner /> : <Users className="h-4 w-4" />}
            {t('btn.bySpeakers')}
          </Button>
        </div>
      </div>

      {activeRunning ? (
        <div className="py-8">
          <div className="flex items-center gap-3 text-sm text-neutral-500">
            <Spinner />
            <span>{activeJob?.message ?? t('common.processing')}</span>
            {typeof activeJob?.percent === 'number' && (
              <span className="ml-auto tabular-nums text-neutral-400">
                {Math.round(activeJob.percent * 100)}%
              </span>
            )}
          </div>
          {typeof activeJob?.percent === 'number' && (
            <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-neutral-200 dark:bg-neutral-700">
              <div
                className="h-full rounded-full bg-accent-500 transition-[width] duration-300 ease-out"
                style={{ width: `${Math.max(2, Math.round(activeJob.percent * 100))}%` }}
              />
            </div>
          )}
        </div>
      ) : activeArtifact.status === 'error' ? (
        <div className="flex items-start gap-2 rounded-lg bg-red-50 px-4 py-3 text-sm text-red-600 dark:bg-red-500/10 dark:text-red-300">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{activeArtifact.error ?? activeJob?.message ?? t('common.error')}</span>
        </div>
      ) : active ? (
        <>
          {typeof active.partial?.failedChunks === 'number' && (
            <PartialNotice partial={active.partial} />
          )}
          <TranscriptView file={active} meeting={meeting} />
        </>
      ) : (
        <div className="flex flex-col items-center gap-2 py-10 text-center text-sm text-neutral-500">
          <Wand2 className="h-7 w-7 text-neutral-300" />
          {tab === 'transcript' ? t('transcript.empty') : t('transcript.emptyDiarized')}
        </div>
      )}
    </Card>
  )
}
