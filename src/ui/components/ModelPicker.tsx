import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { RefreshCw, Search, X } from 'lucide-react'
import type { LlmModelInfo } from '@shared/types'
import { useT } from '../state/app'
import { cn } from '../lib/cn'
import { ipcErrorText } from '../lib/errors'
import { filterModels, formatContext, formatPrice, isFree } from '../lib/models'
import { Button, Spinner } from './ui'

// The catalog is cached for the app session, so reopening the picker is instant. "Refresh" reloads.
// The list of a custom server is not cached: the server, or the models in it, change more often.
let catalogCache: LlmModelInfo[] | null = null

const PAGE = 10

/**
 * Modal for choosing an OpenRouter model out of the full catalog (hundreds of models): search,
 * "free only", a scrollable list with price and context size, keyboard navigation
 * (arrows / PgUp / PgDn, Enter = OK, Esc = cancel). Double-click picks a model right away.
 * With provider 'custom': the models the user's own server lists, without prices.
 */
export function ModelPickerModal({
  current,
  onPick,
  onClose,
  provider = 'openrouter'
}: {
  current: string
  onPick: (id: string) => void
  onClose: () => void
  provider?: 'openrouter' | 'custom'
}): ReactNode {
  const { t } = useT()
  const custom = provider === 'custom'
  const [models, setModels] = useState<LlmModelInfo[] | null>(custom ? null : catalogCache)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [freeOnly, setFreeOnly] = useState(false)
  const [selected, setSelected] = useState(current.trim())
  const listRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const centeredOnce = useRef(false)

  const load = async (): Promise<void> => {
    setLoading(true)
    setError('')
    try {
      // With the stored OpenRouter key, if there is one: the window never has it.
      const res = await window.api.llm.getModels(provider)
      if (res.models) {
        if (!custom) catalogCache = res.models
        setModels(res.models)
      } else {
        setError(`${t('llm.modelsError')}${res.error ? `: ${res.error}` : ''}`)
      }
    } catch (e) {
      setError(`${t('llm.modelsError')}: ${ipcErrorText(e)}`)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (custom || !catalogCache) void load()
    searchRef.current?.focus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const shown = useMemo(() => filterModels(models ?? [], query, freeOnly), [models, query, freeOnly])

  // Keep the selected row in view: centered the first time the list appears (so the current
  // model is visible on open), then only nudged into view while moving with the keyboard.
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>('[data-selected="true"]')
    if (!el) return
    el.scrollIntoView({ block: centeredOnce.current ? 'nearest' : 'center' })
    centeredOnce.current = true
  }, [selected, shown])

  const confirm = (id: string = selected): void => {
    const v = id.trim()
    if (!v) return
    onPick(v)
    onClose()
  }

  const move = (delta: number): void => {
    if (shown.length === 0) return
    const i = shown.findIndex((m) => m.id === selected)
    const next = i < 0 ? (delta > 0 ? 0 : shown.length - 1) : i + delta
    setSelected(shown[Math.max(0, Math.min(shown.length - 1, next))].id)
  }

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.preventDefault()
      onClose()
    } else if (e.key === 'Enter') {
      const el = e.target as HTMLElement
      const rowId = el.dataset.model
      // Enter on a focused button (Cancel, Refresh, close) keeps its own meaning.
      if (el.tagName === 'BUTTON' && rowId === undefined) return
      e.preventDefault()
      confirm(rowId ?? selected)
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      move(e.key === 'ArrowDown' ? 1 : -1)
    } else if (e.key === 'PageDown' || e.key === 'PageUp') {
      e.preventDefault()
      move(e.key === 'PageDown' ? PAGE : -PAGE)
    }
  }

  const filtered = query.trim() !== '' || freeOnly

  return createPortal(
    <div
      className="app-no-drag fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-6 backdrop-blur-sm"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose() // click on the backdrop
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t(custom ? 'models.titleCustom' : 'models.title')}
        onKeyDown={onKeyDown}
        className="flex h-[min(80vh,760px)] w-full max-w-2xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl ring-1 ring-black/5 dark:bg-neutral-800 dark:ring-white/10"
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-neutral-200 px-5 py-4 dark:border-neutral-700">
          <h2 className="text-base font-semibold text-neutral-900 dark:text-white">
            {t(custom ? 'models.titleCustom' : 'models.title')}
          </h2>
          <button
            type="button"
            aria-label={t('common.cancel')}
            onClick={onClose}
            className="rounded-lg p-1 text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700 dark:hover:bg-neutral-700 dark:hover:text-neutral-200"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Search + filter */}
        <div className="flex flex-col gap-2 border-b border-neutral-200 px-5 py-3 dark:border-neutral-700">
          <div className="flex items-center gap-3">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-neutral-400" />
              <input
                ref={searchRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t('models.search')}
                className="w-full rounded-lg border border-neutral-200 bg-white py-2 pl-8 pr-3 text-sm text-neutral-800 outline-none focus:border-accent-400 dark:border-neutral-600 dark:bg-neutral-900 dark:text-neutral-100"
              />
            </div>
            {!custom && (
              <label className="flex shrink-0 cursor-pointer select-none items-center gap-1.5 text-sm text-neutral-600 dark:text-neutral-300">
                <input
                  type="checkbox"
                  checked={freeOnly}
                  onChange={(e) => setFreeOnly(e.target.checked)}
                  className="h-4 w-4 accent-accent-500"
                />
                {t('models.freeOnly')}
              </label>
            )}
          </div>
          {!custom && <p className="text-xs text-neutral-400">{t('models.perM')}</p>}
        </div>

        {/* List */}
        <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
          {loading && !models ? (
            <div className="flex h-full items-center justify-center text-neutral-400">
              <Spinner />
            </div>
          ) : error && !models ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-sm text-red-500">
              <span>{error}</span>
              <Button variant="secondary" onClick={() => void load()}>
                <RefreshCw className="h-4 w-4" />
                {t('models.refresh')}
              </Button>
            </div>
          ) : shown.length === 0 ? (
            <div className="flex h-full items-center justify-center text-sm text-neutral-400">
              {t('models.empty')}
            </div>
          ) : (
            shown.map((m) => {
              const sel = m.id === selected
              const free = isFree(m)
              const price =
                m.promptPrice === null && m.completionPrice === null
                  ? ''
                  : `${formatPrice(m.promptPrice)} / ${formatPrice(m.completionPrice)}`
              const ctx = formatContext(m.contextLength)
              return (
                <button
                  key={m.id}
                  type="button"
                  data-selected={sel ? 'true' : undefined}
                  data-model={m.id}
                  title={m.id}
                  onClick={() => setSelected(m.id)}
                  onDoubleClick={() => confirm(m.id)}
                  className={cn(
                    'flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left transition-colors',
                    sel
                      ? 'bg-accent-500/10 ring-1 ring-accent-500/60 dark:bg-accent-500/20'
                      : 'hover:bg-neutral-100 dark:hover:bg-neutral-700/60'
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-neutral-800 dark:text-neutral-100">
                      {m.name}
                    </div>
                    {m.name !== m.id && <div className="truncate font-mono text-xs text-neutral-500">{m.id}</div>}
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-0.5 text-xs text-neutral-500">
                    {free ? (
                      <span className="rounded bg-emerald-50 px-1.5 py-0.5 font-medium text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-300">
                        {t('models.free')}
                      </span>
                    ) : (
                      price && <span className="tabular-nums">{price}</span>
                    )}
                    {ctx && <span className="tabular-nums text-neutral-400">{ctx}</span>}
                  </div>
                </button>
              )
            })
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-3 border-t border-neutral-200 px-5 py-3 dark:border-neutral-700">
          <div className="flex min-w-0 items-center gap-2 text-xs text-neutral-500">
            {models && (
              <span className="truncate">
                {filtered
                  ? t('models.shown', { n: shown.length, total: models.length })
                  : t('llm.modelsLoaded', { n: models.length })}
              </span>
            )}
            <button
              type="button"
              onClick={() => void load()}
              disabled={loading}
              title={t('models.refresh')}
              aria-label={t('models.refresh')}
              className="rounded p-1 text-neutral-400 hover:text-neutral-700 disabled:opacity-50 dark:hover:text-neutral-200"
            >
              <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />
            </button>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button variant="secondary" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button variant="primary" onClick={() => confirm()} disabled={!selected.trim()}>
              {t('common.ok')}
            </Button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  )
}
