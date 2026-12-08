// The arithmetic of a list that renders only the rows near its visible part (VirtualList), and of
// the transcript row that is playing now. Pure, so it is unit-tested.

/** Offsets of rows of the given heights: offsets[i] is the top of row i, offsets[n] the total. */
export function prefixOffsets(heights: ArrayLike<number>): Float64Array {
  const out = new Float64Array(heights.length + 1)
  for (let i = 0; i < heights.length; i++) out[i + 1] = out[i] + Math.max(0, heights[i] || 0)
  return out
}

/** The row at `y` (px from the top of the list): the last row whose top is at or above it. */
export function rowAt(offsets: Float64Array, y: number): number {
  const n = offsets.length - 1
  if (n <= 0) return 0
  let lo = 0
  let hi = n - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (offsets[mid] <= y) lo = mid
    else hi = mid - 1
  }
  return lo
}

/** The rows to render for a scroll position: [start, end) covering the viewport plus `overscan` px
 *  above and below it. Empty ([0, 0)) for an empty list. */
export function visibleRange(
  offsets: Float64Array,
  scrollTop: number,
  viewport: number,
  overscan: number
): [number, number] {
  const n = offsets.length - 1
  if (n <= 0) return [0, 0]
  const start = rowAt(offsets, Math.max(0, scrollTop - overscan))
  const end = rowAt(offsets, scrollTop + Math.max(0, viewport) + overscan) + 1
  return [start, Math.min(n, end)]
}

/** A height for a row of text not yet measured: its lines at about `charsPerLine` characters each,
 *  plus the fixed part of the row (padding, a speaker line). Only the scrollbar uses it until the row
 *  is rendered and measured. */
export function estimateRowHeight(
  textLength: number,
  charsPerLine: number,
  lineHeight: number,
  extra: number
): number {
  const lines = Math.max(1, Math.ceil(Math.max(0, textLength) / Math.max(10, charsPerLine)))
  return lines * lineHeight + extra
}

/** The segment playing at `time` (seconds): the last one that has started by then, while it lasts
 *  or until the next one starts; -1 before the first and after a gap past the last one's end.
 *  `starts` must be sorted (the transcript's order). */
export function activeSegment(starts: ArrayLike<number>, ends: ArrayLike<number>, time: number): number {
  const n = starts.length
  if (n === 0 || !Number.isFinite(time) || time < starts[0]) return -1
  let lo = 0
  let hi = n - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (starts[mid] <= time) lo = mid
    else hi = mid - 1
  }
  // Past the end of the last segment (silence after it): nothing is playing. Between two segments
  // the earlier one stays marked, so the mark does not blink in a short pause.
  if (lo === n - 1 && time > ends[lo] + 1) return -1
  return lo
}
