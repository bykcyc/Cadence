import type { ReactNode } from 'react'
import { AlertCircle } from 'lucide-react'
import type { Meeting } from '@shared/types'
import { useApp } from '../state/app'
import { trackBadges } from '../lib/track-badges'
import { Badge } from './ui'

/** Badges for tracks that were not recorded ('Microphone not recorded'), and a softer note for a
 *  recording made with the default mic instead of the chosen one, or whose device went away or whose
 *  file could not be written further during the recording ('Mic cut off at 5:00', or 'Mic dropped
 *  out' when it came back). Nothing for healthy recordings. */
export function TrackBadges({ meeting }: { meeting: Meeting }): ReactNode {
  const { t } = useApp()
  const badges = trackBadges(meeting.audio?.tracks)
  if (badges.length === 0) return null
  return (
    <>
      {badges.map((b) => {
        const tip = [b.tipKey ? t(b.tipKey) : '', b.detail].filter(Boolean).join(' ')
        return (
          <span key={b.track} title={tip || undefined} className="inline-flex">
            <Badge tone={b.tone === 'warn' ? 'amber' : 'neutral'}>
              {b.tone === 'warn' && <AlertCircle className="h-3 w-3" />}
              {t(b.labelKey, b.labelVars)}
            </Badge>
          </span>
        )
      })}
    </>
  )
}
