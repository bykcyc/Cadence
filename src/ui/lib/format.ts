import { translate, type Locale } from '@shared/i18n'

/** Current UI locale, read from <html lang> (set by the app context's applyLocale). */
function uiLocale(): Locale {
  return (document.documentElement.lang || 'en') as Locale
}

export function formatDuration(sec: number): string {
  const s = Math.max(0, Math.floor(sec))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = s % 60
  const pad = (n: number): string => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(ss)}` : `${m}:${pad(ss)}`
}

/** "4:00-6:00, 10:00-14:00" for [startSec, endSec] ranges: sorted, touching or overlapping ranges
 *  merged, at most `max` shown (then ", …"). Invalid ranges are skipped. */
export function formatTimeRanges(ranges: [number, number][], max = 4): string {
  const valid = ranges
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b >= a)
    .map(([a, b]): [number, number] => [a, b])
    .sort((x, y) => x[0] - y[0])
  const merged: [number, number][] = []
  for (const [a, b] of valid) {
    const last = merged[merged.length - 1]
    if (last && a <= last[1] + 0.5) last[1] = Math.max(last[1], b)
    else merged.push([a, b])
  }
  const shown = merged.slice(0, max).map(([a, b]) => `${formatDuration(a)}-${formatDuration(b)}`)
  return merged.length > max ? `${shown.join(', ')}, …` : shown.join(', ')
}

export function formatDateTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString(uiLocale(), {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  })
}

/** The time of day of a moment: "14:05" (or "02:05 PM", as the UI language writes it). */
export function formatTime(iso: string, locale: string = uiLocale()): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
}

export function formatRelativeDay(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const now = new Date()
  const startOfDay = (x: Date): number =>
    new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const days = Math.round((startOfDay(now) - startOfDay(d)) / 86_400_000)
  const loc = uiLocale()
  if (days === 0) return translate(loc, 'date.today')
  if (days === 1) return translate(loc, 'date.yesterday')
  if (days < 7) return translate(loc, 'date.daysAgo', { n: days })
  return d.toLocaleDateString(loc, { day: '2-digit', month: 'short', year: 'numeric' })
}
