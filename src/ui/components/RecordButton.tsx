import { useEffect, useState, type ReactNode } from 'react'
import { Mic, Square } from 'lucide-react'
import { useT, useRecording, useActions } from '../state/app'
import { formatDuration } from '../lib/format'
import { cn } from '../lib/cn'
import { Spinner } from './ui'

/** A start still opening the devices (up to ~25 s with a slow headset) can be stopped once it has
 *  taken this long. Not before: a double click on Start must not cancel it. */
const STOP_WHILE_STARTING_MS = 4_000

export function RecordButton(): ReactNode {
  const recording = useRecording()
  const { toggleRecording } = useActions()
  const { t } = useT()
  const status = recording.status
  const [slowStart, setSlowStart] = useState(false)
  useEffect(() => {
    setSlowStart(false)
    if (status !== 'starting') return
    const timer = window.setTimeout(() => setSlowStart(true), STOP_WHILE_STARTING_MS)
    return () => window.clearTimeout(timer)
  }, [status])
  const active = status === 'recording' || status === 'starting' || status === 'stopping'
  // Right after startup, while recordings an earlier run left unfinished are repaired.
  const repairing = status === 'idle' && recording.repairing
  const stopWhileStarting = status === 'starting' && slowStart
  const busy = (status === 'starting' && !slowStart) || status === 'stopping' || repairing

  const label =
    status === 'starting' && !slowStart
      ? t('record.starting')
      : status === 'stopping'
        ? t('record.finishing')
        : active
          ? t('record.stop')
          : repairing
            ? t('record.repairing')
            : t('record.start')

  return (
    <button
      onClick={() => void toggleRecording()}
      disabled={busy}
      className={cn(
        'app-no-drag group flex w-full items-center gap-3 rounded-xl px-4 py-3 text-left',
        'shadow-sm transition-all duration-150 disabled:opacity-70',
        active
          ? 'bg-red-500 text-white hover:bg-red-600'
          : 'bg-accent-500 text-white hover:bg-accent-600'
      )}
    >
      <span
        className={cn(
          'flex h-9 w-9 items-center justify-center rounded-lg',
          active ? 'bg-white/20' : 'bg-white/20'
        )}
      >
        {busy ? (
          <Spinner className="text-white" />
        ) : active ? (
          <Square className="h-4 w-4 fill-current" />
        ) : (
          <Mic className="h-5 w-5" />
        )}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-semibold">{label}</span>
        <span className="block text-xs text-white/75 tabular-nums">
          {stopWhileStarting
            ? t('record.starting')
            : active
              ? formatDuration(recording.durationSec)
              : t('record.subtitle')}
        </span>
      </span>
    </button>
  )
}
