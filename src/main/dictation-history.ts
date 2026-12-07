import Store from 'electron-store'
import type { DictationHistoryItem } from '@shared/types'
import { getSettings } from './settings'

let store: Store<{ items: DictationHistoryItem[] }>

export function initHistory(): void {
  store = new Store<{ items: DictationHistoryItem[] }>({
    name: 'dictation-history',
    defaults: { items: [] }
  })
}

export function addHistory(item: DictationHistoryItem): void {
  const limit = getSettings().dictationHistoryLimit || 5
  const items = [item, ...store.get('items')].slice(0, limit)
  store.set('items', items)
}

export function getHistory(): DictationHistoryItem[] {
  return store.get('items')
}

/** True when the newest saved dictation result is less than `ms` old (the speech model is prewarmed
 *  at launch only for people who dictate). */
export function dictatedWithin(ms: number, now = Date.now()): boolean {
  try {
    const newest = store?.get('items')[0]
    const at = newest ? Date.parse(newest.at) : NaN
    return Number.isFinite(at) && now - at < ms
  } catch {
    return false
  }
}

export function clearHistory(): void {
  store.set('items', [])
}
