import type { ReactNode } from 'react'
import { meterFraction } from '@shared/capture-alerts'
import { useT, useRecording } from '../state/app'
import { useCaptureAlerts, useLiveLevels } from '../state/capture'
import { cn } from '../lib/cn'

function Meter({ label, value, warn }: { label: string; value: number; warn: boolean }): ReactNode {
  return (
    <div className="flex items-center gap-2">
      <span
        className={cn(
          'w-16 truncate text-xs',
          warn ? 'font-medium text-amber-600 dark:text-amber-400' : 'text-neutral-500'
        )}
      >
        {label}
      </span>
      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-neutral-200 dark:bg-neutral-700">
        <div
          className={cn(
            'h-full rounded-full transition-[width] duration-100',
            warn ? 'bg-amber-500' : 'bg-accent-500'
          )}
          style={{ width: `${Math.round(meterFraction(value) * 100)}%` }}
        />
      </div>
    </div>
  )
}

/** Two small live meters (microphone, meeting audio) while a recording runs: an empty bar is a
 *  silent track. The label turns amber while that track has a warning, and both do while the audio
 *  is no longer being saved (the levels still move: they come from the devices, not the files). */
export function RecordingMeters(): ReactNode {
  const recording = useRecording()
  const { t } = useT()
  const live = recording.status === 'starting' || recording.status === 'recording'
  const levels = useLiveLevels(live)
  const alerts = useCaptureAlerts()
  if (!live) return null
  const writeFailed = alerts.some((a) => a.kind === 'writeFailed')
  const micWarn = writeFailed || alerts.some((a) => a.kind === 'micFailed' || a.kind === 'micFlat')
  const systemWarn = writeFailed || alerts.some((a) => a.kind === 'systemFailed' || a.kind === 'systemFlat')
  return (
    <div className="space-y-1.5 rounded-xl bg-white px-3 py-2.5 ring-1 ring-neutral-200/70 dark:bg-neutral-800/50 dark:ring-neutral-700/60">
      <Meter label={t('level.mic')} value={levels.mic} warn={micWarn} />
      <Meter label={t('level.meeting')} value={levels.system} warn={systemWarn} />
    </div>
  )
}
