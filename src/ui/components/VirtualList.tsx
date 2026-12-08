import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react'
import { prefixOffsets, visibleRange } from '../lib/virtual'

/**
 * A scrolling list that renders only the rows near its visible part, for lists of thousands of rows
 * of different heights (the segments of a long transcript). Rows not yet seen get an estimated
 * height; a rendered row is measured (ResizeObserver) and keeps its real height, so the scrollbar
 * settles as the list is read. Empty blocks above and below the rendered rows keep the scroll
 * height; Chromium's scroll anchoring keeps the view still when a row above it gets its real height.
 *
 * Find in page (Ctrl+F) and selecting the whole list see only the rendered rows.
 */
export const VirtualList = memo(function VirtualList({
  count,
  estimate,
  renderRow,
  className,
  overscan = 800
}: {
  count: number
  /** Estimated height in px of row `index` at the list's inner `width` (0 while unknown). */
  estimate: (index: number, width: number) => number
  renderRow: (index: number) => ReactNode
  /** Classes of the scrolling element; it needs a bounded height (max-h-..., h-...). */
  className?: string
  /** Extra px rendered above and below the viewport. */
  overscan?: number
}): ReactNode {
  const scrollRef = useRef<HTMLDivElement>(null)
  const heights = useRef(new Float64Array(0))
  const measured = useRef(new Uint8Array(0))
  const [width, setWidth] = useState(0)
  const [version, setVersion] = useState(0)
  const [range, setRange] = useState<[number, number]>([0, 0])

  // New rows, or a new width (every row wraps differently): estimates for all, measurements again.
  const sizedFor = useRef<{ count: number; width: number; estimate: typeof estimate } | null>(null)
  if (
    !sizedFor.current ||
    sizedFor.current.count !== count ||
    sizedFor.current.width !== width ||
    sizedFor.current.estimate !== estimate
  ) {
    const h = new Float64Array(count)
    for (let i = 0; i < count; i++) h[i] = estimate(i, width)
    heights.current = h
    measured.current = new Uint8Array(count)
    sizedFor.current = { count, width, estimate }
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const offsets = useMemo(() => prefixOffsets(heights.current), [version, count, width, estimate])
  const offsetsRef = useRef(offsets)
  offsetsRef.current = offsets

  const update = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    const next = visibleRange(offsetsRef.current, el.scrollTop, el.clientHeight, overscan)
    setRange((prev) => (prev[0] === next[0] && prev[1] === next[1] ? prev : next))
  }, [overscan])

  // The rows to show follow the offsets (a row measured, the width changed) and the scroll position.
  useLayoutEffect(update, [offsets, update])

  // The list's own size: its width decides how rows wrap, its height how many are visible.
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const ro = new ResizeObserver(() => {
      setWidth(el.clientWidth)
      update()
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [update])

  // One observer measures every rendered row; a change of height redraws once per frame.
  const frame = useRef(0)
  const rowObserver = useMemo(
    () =>
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver((entries) => {
            let changed = false
            for (const entry of entries) {
              const el = entry.target as HTMLElement
              const i = Number(el.dataset.index)
              if (!Number.isInteger(i) || i < 0 || i >= heights.current.length) continue
              const h = el.offsetHeight
              measured.current[i] = 1
              if (Math.abs(heights.current[i] - h) > 0.5) {
                heights.current[i] = h
                changed = true
              }
            }
            if (changed && !frame.current) {
              frame.current = requestAnimationFrame(() => {
                frame.current = 0
                setVersion((v) => v + 1)
              })
            }
          }),
    []
  )
  useEffect(
    () => () => {
      rowObserver?.disconnect()
      if (frame.current) cancelAnimationFrame(frame.current)
    },
    [rowObserver]
  )
  const observe = useCallback(
    (el: HTMLDivElement | null) => {
      if (!el || !rowObserver) return
      rowObserver.observe(el)
      return () => rowObserver.unobserve(el)
    },
    [rowObserver]
  )

  const [start, end] = range[1] <= count ? range : [0, Math.min(count, range[1])]
  const total = offsets[count] ?? 0
  const rows: ReactNode[] = []
  for (let i = start; i < end; i++) {
    rows.push(
      <div key={i} data-index={i} ref={observe}>
        {renderRow(i)}
      </div>
    )
  }
  return (
    <div ref={scrollRef} className={className} onScroll={update}>
      <div style={{ height: offsets[start] ?? 0 }} aria-hidden="true" />
      {rows}
      <div style={{ height: Math.max(0, total - (offsets[end] ?? total)) }} aria-hidden="true" />
    </div>
  )
})
