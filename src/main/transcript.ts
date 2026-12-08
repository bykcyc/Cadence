import type { TranscriptPartial, TranscriptSegment } from '@shared/types'

export interface Word {
  start: number
  end: number
  word: string
}

export interface DiarSeg {
  start: number
  end: number
  speaker: string
}

const GAP = 1.2 // seconds of silence that splits an utterance
// Also break a running utterance at a sentence end once it's at least this long, so a long
// continuous monologue (no pauses) becomes readable, time-stamped sentence-sized lines instead
// of one giant block. (Parakeet already punctuates words like "понял." / "начнем?".)
const SENTENCE_MIN_CHARS = 80
const SENTENCE_END = /[.!?…]["»)'`]*$/

/** The speech engine gives each word a start only: the worker stretches the end to the next word's
 *  start, so across a pause of 10 s a word "lasts" 10 s, and no pause is ever seen. A word is taken
 *  to end at most this long after it starts. */
export const MAX_WORD_SEC = 0.6

/** The end of a word for grouping and speaker matching (see MAX_WORD_SEC). */
export function wordEnd(w: Word): number {
  return Math.max(w.start, Math.min(w.end, w.start + MAX_WORD_SEC))
}

/** True when `cur` already reads as a long-enough complete sentence and should be closed off. */
function sentenceBreak(cur: TranscriptSegment): boolean {
  return cur.text.length >= SENTENCE_MIN_CHARS && SENTENCE_END.test(cur.text)
}

/** Group a speaker's words into utterances, splitting on long gaps and sentence ends. */
export function groupWords(words: Word[], speaker: string): TranscriptSegment[] {
  const out: TranscriptSegment[] = []
  let cur: TranscriptSegment | null = null
  for (const w of words) {
    if (!cur || w.start - cur.end > GAP || sentenceBreak(cur)) {
      if (cur) out.push(cur)
      cur = { speaker, start: w.start, end: wordEnd(w), text: w.word }
    } else {
      cur.end = wordEnd(w)
      cur.text += ' ' + w.word
    }
  }
  if (cur) out.push(cur)
  return out
}

type TaggedWord = Word & { speaker: string }

/** Group already-tagged words into utterances, interleaving by time: a new segment starts when the
 *  speaker changes or after a long gap. Used to merge two tracks turn-by-turn (correct order). */
export function groupTaggedWords(words: TaggedWord[]): TranscriptSegment[] {
  const sorted = [...words].sort((a, b) => a.start - b.start)
  const out: TranscriptSegment[] = []
  let cur: TranscriptSegment | null = null
  for (const w of sorted) {
    if (!cur || cur.speaker !== w.speaker || w.start - cur.end > GAP || sentenceBreak(cur)) {
      if (cur) out.push(cur)
      cur = { speaker: w.speaker, start: w.start, end: wordEnd(w), text: w.word }
    } else {
      cur.end = wordEnd(w)
      cur.text += ' ' + w.word
    }
  }
  if (cur) out.push(cur)
  return out
}

/** Assign each word to the diarization speaker whose turn overlaps it most; a word in no turn (a
 *  pause of the diarization) gets the nearest turn. The overlap of two disjoint spans is minus the
 *  gap between them, so the largest overlap is also the nearest turn. */
export function assignSpeaker(word: Word, diar: DiarSeg[]): string {
  let best = diar[0]?.speaker ?? 'spk_1'
  let bestOverlap = -Infinity
  const end = wordEnd(word)
  for (const seg of diar) {
    const overlap = Math.min(end, seg.end) - Math.max(word.start, seg.start)
    if (overlap > bestOverlap) {
      bestOverlap = overlap
      best = seg.speaker
    }
  }
  return best
}

/** Map raw pyannote labels (SPEAKER_00, ...) to stable spk_1.. ids in first-appearance order. */
export function normalizeDiarSegments(segments: DiarSeg[]): { segments: DiarSeg[]; speakers: string[] } {
  const map = new Map<string, string>()
  const ordered = [...segments].sort((a, b) => a.start - b.start)
  for (const s of ordered) {
    if (!map.has(s.speaker)) map.set(s.speaker, `spk_${map.size + 1}`)
  }
  const remapped = segments.map((s) => ({ ...s, speaker: map.get(s.speaker) ?? 'spk_1' }))
  return { segments: remapped, speakers: [...map.values()] }
}

export function segmentsToText(segments: TranscriptSegment[], labels: Record<string, string>): string {
  return segments
    .map((s) => `${labels[s.speaker] ?? s.speaker}: ${s.text}`)
    .join('\n')
}

const finiteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** A valid TranscriptPartial from untrusted JSON (the ASR words cache), or undefined: missing,
 *  malformed, or no chunk actually failed. Bad range entries are dropped. */
export function normalizePartial(v: unknown): TranscriptPartial | undefined {
  if (!v || typeof v !== 'object') return undefined
  const p = v as { failedChunks?: unknown; totalChunks?: unknown; failedRanges?: unknown }
  if (!finiteNumber(p.failedChunks) || !finiteNumber(p.totalChunks)) return undefined
  const failedChunks = Math.round(p.failedChunks)
  const totalChunks = Math.round(p.totalChunks)
  if (failedChunks <= 0 || totalChunks <= 0) return undefined
  const failedRanges: [number, number][] = []
  if (Array.isArray(p.failedRanges)) {
    for (const r of p.failedRanges) {
      if (Array.isArray(r) && finiteNumber(r[0]) && finiteNumber(r[1]) && r[1] >= r[0]) {
        failedRanges.push([r[0], r[1]])
      }
    }
  }
  return { failedChunks, totalChunks: Math.max(totalChunks, failedChunks), failedRanges }
}

/** Partial-transcript info from the ASR worker's result (snake_case fields, present only when some
 *  chunks failed), or undefined when the whole recording was recognized. */
export function partialFromAsr(r: {
  failed_chunks?: unknown
  total_chunks?: unknown
  failed_ranges?: unknown
}): TranscriptPartial | undefined {
  return normalizePartial({
    failedChunks: r.failed_chunks,
    totalChunks: r.total_chunks,
    failedRanges: r.failed_ranges
  })
}

/** "120-240, 480-600" (seconds) for log lines. */
export function formatRangesSec(ranges: [number, number][]): string {
  return ranges.map(([a, b]) => `${a}-${b}`).join(', ')
}
