/**
 * What happens to the turns of a speaker-detection engine before words get their speakers. Plain
 * functions, the same for every engine (pyannote 3.1, pyannote community-1, Nemotron), so the app
 * and the benchmark (scripts/eval) attribute words by one code path:
 *
 *   engine turns -> cleanDiarization (join short pauses, merge tiny speakers, apply the chosen
 *   number of speakers by merging labels) -> attributeWords (with "me" from the two tracks when the
 *   engine heard only the meeting track) -> groupTaggedWords (transcript.ts)
 *
 * Nemotron has no "number of speakers" input and at most 8 speaker slots, so the count the user
 * picks is applied here, after detection, by merging labels; and a meeting where all 8 slots were
 * taken is marked (more people may have spoken than it could tell apart).
 */
import { assignSpeaker, type DiarSeg, type Word } from './transcript'
import type { TrackLabel } from './track-speakers'

/** Two turns of one speaker this close (seconds) become one turn. */
export const JOIN_GAP_SEC = 1.0
/** A speaker with less speech than this in total (seconds) is merged into its nearest neighbour.
 *  Absolute, not a share of the meeting: in a 3-hour meeting two minutes are 1%, and still a person. */
export const MIN_SPEAKER_SEC = 8
/** Speaker slots of Nemotron 3 Diarization. */
export const NEMOTRON_SLOTS = 8

export interface CleanOptions {
  /** The number of speakers the user chose; undefined = Auto. */
  numSpeakers?: number
  /** The engine's speaker slots (Nemotron: 8); undefined = no limit. */
  slots?: number
}

export interface CleanResult {
  segments: DiarSeg[]
  /** Distinct speaker labels the engine returned, before any merge. */
  rawSpeakers: number
  /** The engine used all its speaker slots (only when `slots` was given). */
  slotsFull: boolean
  /** label -> label it was merged into, for the log. */
  merged: Record<string, string>
}

/** Sorted copy without empty or broken turns (end must be after start, both finite). */
export function validTurns(segs: DiarSeg[]): DiarSeg[] {
  return segs
    .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start && typeof s.speaker === 'string')
    .map((s) => ({ start: s.start, end: s.end, speaker: s.speaker }))
    .sort((a, b) => a.start - b.start || a.end - b.end)
}

/** Joins turns of the same speaker separated by at most `gap` seconds (overlaps too). Turns of other
 *  speakers in between are left as they are. */
export function joinPauses(segs: DiarSeg[], gap = JOIN_GAP_SEC): DiarSeg[] {
  const out: DiarSeg[] = []
  const lastOf = new Map<string, DiarSeg>()
  for (const s of validTurns(segs)) {
    const last = lastOf.get(s.speaker)
    if (last && s.start - last.end <= gap) {
      last.end = Math.max(last.end, s.end)
      continue
    }
    const copy = { ...s }
    out.push(copy)
    lastOf.set(s.speaker, copy)
  }
  return out.sort((a, b) => a.start - b.start)
}

/** Seconds of speech per speaker. */
export function speechBySpeaker(segs: DiarSeg[]): Map<string, number> {
  const m = new Map<string, number>()
  for (const s of segs) m.set(s.speaker, (m.get(s.speaker) ?? 0) + (s.end - s.start))
  return m
}

/** The speaker `from` most likely belongs to: for each turn of `from`, every other speaker's nearest
 *  turn counts with weight duration / (1 + gap). Null when there is no other speaker. */
export function nearestSpeaker(segs: DiarSeg[], from: string): string | null {
  const score = new Map<string, number>()
  const others = segs.filter((s) => s.speaker !== from)
  if (others.length === 0) return null
  for (const t of segs) {
    if (t.speaker !== from) continue
    const nearest = new Map<string, number>()
    for (const o of others) {
      const gap = Math.max(0, Math.max(o.start, t.start) - Math.min(o.end, t.end))
      const prev = nearest.get(o.speaker)
      if (prev === undefined || gap < prev) nearest.set(o.speaker, gap)
    }
    for (const [spk, gap] of nearest) score.set(spk, (score.get(spk) ?? 0) + (t.end - t.start) / (1 + gap))
  }
  let best: string | null = null
  let bestScore = -1
  for (const [spk, sc] of score) {
    if (sc > bestScore || (sc === bestScore && best !== null && spk < best)) {
      best = spk
      bestScore = sc
    }
  }
  return best
}

function relabel(segs: DiarSeg[], from: string, to: string): DiarSeg[] {
  return segs.map((s) => (s.speaker === from ? { ...s, speaker: to } : s))
}

/** Speakers ordered from the least speech to the most (ties by label, so the result is stable). */
function bySpeech(segs: DiarSeg[]): string[] {
  const m = speechBySpeaker(segs)
  return [...m.keys()].sort((a, b) => (m.get(a) ?? 0) - (m.get(b) ?? 0) || (a < b ? -1 : 1))
}

/**
 * Cleans an engine's turns: joins short pauses, merges speakers with too little speech into their
 * nearest neighbour, and, when the user chose a number of speakers, merges the smallest ones until
 * no more than that remain. Never merges the last speaker away.
 */
export function cleanDiarization(input: DiarSeg[], opts: CleanOptions = {}): CleanResult {
  let segs = joinPauses(input)
  const rawSpeakers = new Set(segs.map((s) => s.speaker)).size
  const merged: Record<string, string> = {}
  const mergeInto = (from: string, to: string): void => {
    merged[from] = to
    for (const k of Object.keys(merged)) if (merged[k] === from) merged[k] = to
    segs = joinPauses(relabel(segs, from, to))
  }
  // Tiny speakers, smallest first.
  for (;;) {
    const speech = speechBySpeaker(segs)
    if (speech.size <= 1) break
    const tiny = bySpeech(segs).find((spk) => (speech.get(spk) ?? 0) < MIN_SPEAKER_SEC)
    if (!tiny) break
    const to = nearestSpeaker(segs, tiny)
    if (!to) break
    mergeInto(tiny, to)
  }
  // The chosen number of speakers.
  const want = opts.numSpeakers && opts.numSpeakers > 0 ? Math.floor(opts.numSpeakers) : 0
  while (want > 0 && speechBySpeaker(segs).size > want) {
    const smallest = bySpeech(segs)[0]
    const to = nearestSpeaker(segs, smallest)
    if (!to) break
    mergeInto(smallest, to)
  }
  return {
    segments: segs,
    rawSpeakers,
    slotsFull: opts.slots !== undefined && rawSpeakers >= opts.slots,
    merged
  }
}

/** A speaker-detection result that cannot be right for a recording of `durationSec`: no turn at all,
 *  or one turn over (nearly) the whole file. The benchmark counts it as a failure, and the app falls
 *  back to pyannote 3.1. */
export function diarizationFailed(segs: DiarSeg[], durationSec: number): string | null {
  const turns = validTurns(segs)
  if (turns.length === 0) return 'no speaker turns'
  if (turns.length === 1 && durationSec > 60 && turns[0].end - turns[0].start >= 0.9 * durationSec) {
    return 'one turn over the whole recording'
  }
  return null
}

/**
 * The speaker of each word: the turn that overlaps it most (assignSpeaker). With `me` (labels from
 * the two tracks, see track-speakers.ts), the engine heard only the meeting track: the user's words
 * are "me" and the others' words get the engine's speakers.
 */
export function attributeWords(words: Word[], turns: DiarSeg[], me?: TrackLabel[] | null): string[] {
  return words.map((w, i) => {
    if (me && me[i] === 'me') return 'me'
    return turns.length ? assignSpeaker(w, turns) : me ? 'them' : 'speaker'
  })
}
