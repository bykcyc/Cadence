import { useState, type ReactNode } from 'react'
import { AlertCircle, X } from 'lucide-react'
import { captureAlertMessage, isSevereAlert } from '@shared/capture-alerts'
import { useApp } from '../state/app'
import { useCaptureAlerts } from '../state/capture'
import { cn } from '../lib/cn'

/** Banners for capture problems: a track that is not recorded or has gone silent during a recording
 *  (each clears when the problem ends), and a failed start (until the next start). Hiding one keeps
 *  it hidden for the rest of that recording. */
export function CaptureAlerts(): ReactNode {
  const { t } = useApp()
  const alerts = useCaptureAlerts()
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set())
  const shown = alerts.filter((a) => !hidden.has(a.id))
  if (shown.length === 0) return null
  return (
    <div className="shrink-0 space-y-2 px-8 pt-5">
      {shown.map((a) => {
        const { key, vars } = captureAlertMessage(a)
        const severe = isSevereAlert(a.kind)
        return (
          <div
            key={a.id}
            role="alert"
            className={cn(
              'flex items-start gap-2 rounded-xl px-4 py-3 text-sm',
              severe
                ? 'bg-red-50 text-red-700 dark:bg-red-500/15 dark:text-red-200'
                : 'bg-amber-50 text-amber-700 dark:bg-amber-500/15 dark:text-amber-200'
            )}
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="min-w-0 flex-1">
              <div>{t(key, vars)}</div>
              {a.detail && a.kind !== 'startFailed' && (
                <div className="mt-0.5 truncate text-xs opacity-75" title={a.detail}>
                  {a.detail}
                </div>
              )}
            </div>
            <button
              type="button"
              title={t('alert.dismiss')}
              aria-label={t('alert.dismiss')}
              onClick={() => setHidden((prev) => new Set(prev).add(a.id))}
              className="app-no-drag -mr-1 rounded-md p-0.5 opacity-60 transition-opacity hover:opacity-100"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )
      })}
    </div>
  )
}
