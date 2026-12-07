import { useEffect, useState } from 'react'
import type { CaptureAlert, LevelUpdate } from '@shared/types'

const NO_LEVELS: LevelUpdate = { mic: 0, system: 0 }

/** Capture problems pushed by main: dead or silent tracks during a recording, a failed start. */
export function useCaptureAlerts(): CaptureAlert[] {
  const [alerts, setAlerts] = useState<CaptureAlert[]>([])
  useEffect(() => {
    let pushed = false // a pushed list is newer than the initial fetch
    const off = window.api.onCaptureAlerts((list) => {
      pushed = true
      setAlerts(list)
    })
    void window.api.getCaptureAlerts().then((list) => {
      if (!pushed) setAlerts(list)
    })
    return off
  }, [])
  return alerts
}

/** Live track levels (~8 a second) while `enabled`; zeros otherwise. Main sends them only while the
 *  window shows (document.hidden can't tell: with background throttling off it stays false). */
export function useLiveLevels(enabled: boolean): LevelUpdate {
  const [levels, setLevels] = useState<LevelUpdate>(NO_LEVELS)
  useEffect(() => {
    if (!enabled) return
    setLevels(NO_LEVELS) // not the last levels of the previous recording
    return window.api.onLevel(setLevels)
  }, [enabled])
  return enabled ? levels : NO_LEVELS
}
