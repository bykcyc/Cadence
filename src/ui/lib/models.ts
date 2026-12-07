import type { LlmModelInfo } from '@shared/types'

/** Free on OpenRouter: both input and output cost nothing. */
export function isFree(m: LlmModelInfo): boolean {
  return m.promptPrice === 0 && m.completionPrice === 0
}

/** Every whitespace-separated term must appear in the id or the display name (case-insensitive),
 *  so "nemotron ultra" finds "nvidia/nemotron-3-ultra-550b". */
export function filterModels(
  models: LlmModelInfo[],
  query: string,
  freeOnly: boolean
): LlmModelInfo[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  return models.filter((m) => {
    if (freeOnly && !isFree(m)) return false
    if (terms.length === 0) return true
    const hay = `${m.id} ${m.name}`.toLowerCase()
    return terms.every((t) => hay.includes(t))
  })
}

/** Context window as "131K" / "1M" / "1.5M"; empty when unknown. */
export function formatContext(tokens: number | null): string {
  if (!tokens || tokens <= 0) return ''
  if (tokens >= 1_000_000) {
    const m = Math.round(tokens / 100_000) / 10
    return `${m}M`
  }
  return `${Math.round(tokens / 1000)}K`
}

/** USD per 1M tokens: "$0.15", "$3.00", "$0.0025"; empty when the price is variable/unknown. */
export function formatPrice(usdPerM: number | null): string {
  if (usdPerM === null) return ''
  if (usdPerM === 0) return '$0'
  if (usdPerM >= 0.01) return `$${usdPerM.toFixed(2)}`
  return `$${Number(usdPerM.toPrecision(2))}`
}
