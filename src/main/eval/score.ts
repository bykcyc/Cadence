/**
 * Scoring for the evaluation set (scripts/eval): word error rate, the share of Latin IT terms that
 * came out right, and word-to-speaker attribution errors. Pure functions; the speaker of a word is
 * found with the app's own code (assignSpeaker in transcript.ts), for the reference as for the
 * hypothesis, so the numbers measure what the app would show.
 */
import { assignSpeaker, wordEnd, type DiarSeg, type Word } from '../transcript'

/** One turn of the proofread reference: who spoke from `start` to `end` (seconds from the start of
 *  the excerpt) and what was said. */
export interface RefTurn {
  start: number
  end: number
  speaker: string
  text: string
}

/** Words of a text for scoring: lower case, ё as е, punctuation gone. Letters, digits, '+' and '#'
 *  stay (C++, C#), a hyphen or a slash splits a word ("какой-то" -> "какой", "то"), and an apostrophe
 *  inside a word is dropped ("don't" -> "dont"). */
export function normalizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/(\p{L})['’](\p{L})/gu, '$1$2')
    .replace(/[^\p{L}\p{N}+#]+/gu, ' ')
    .split(' ')
    .filter((w) => w.length > 0 && /[\p{L}\p{N}]/u.test(w))
}

export type AlignOp = { op: 'ok' | 'sub'; ref: number; hyp: number } | { op: 'del'; ref: number } | { op: 'ins'; hyp: number }

/** Minimal edit alignment of two word lists (Levenshtein, ties prefer a match, then a substitution).
 *  O(n*m) time; memory is one byte per cell for the backtrace. */
export function align(ref: string[], hyp: string[]): AlignOp[] {
  const n = ref.length
  const m = hyp.length
  const w = m + 1
  const back = new Uint8Array((n + 1) * w) // 0 diag, 1 up (del), 2 left (ins)
  let prev = new Uint32Array(w)
  let cur = new Uint32Array(w)
  for (let j = 0; j <= m; j++) {
    prev[j] = j
    back[j] = 2
  }
  for (let i = 1; i <= n; i++) {
    cur[0] = i
    back[i * w] = 1
    for (let j = 1; j <= m; j++) {
      const diag = prev[j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1)
      const up = prev[j] + 1
      const left = cur[j - 1] + 1
      let best = diag
      let dir = 0
      if (up < best) {
        best = up
        dir = 1
      }
      if (left < best) {
        best = left
        dir = 2
      }
      cur[j] = best
      back[i * w + j] = dir
    }
    ;[prev, cur] = [cur, prev]
  }
  const ops: AlignOp[] = []
  let i = n
  let j = m
  while (i > 0 || j > 0) {
    const dir = i === 0 ? 2 : j === 0 ? 1 : back[i * w + j]
    if (dir === 0) {
      ops.push({ op: ref[i - 1] === hyp[j - 1] ? 'ok' : 'sub', ref: i - 1, hyp: j - 1 })
      i--
      j--
    } else if (dir === 1) {
      ops.push({ op: 'del', ref: i - 1 })
      i--
    } else {
      ops.push({ op: 'ins', hyp: j - 1 })
      j--
    }
  }
  return ops.reverse()
}

export interface WerResult {
  refWords: number
  hypWords: number
  substitutions: number
  deletions: number
  insertions: number
  /** (S + D + I) / reference words; 0 for an empty reference with an empty hypothesis. */
  wer: number
}

export function wer(refText: string, hypText: string): WerResult & { ops: AlignOp[]; ref: string[]; hyp: string[] } {
  const ref = normalizeWords(refText)
  const hyp = normalizeWords(hypText)
  const ops = align(ref, hyp)
  let s = 0
  let d = 0
  let ins = 0
  for (const o of ops) {
    if (o.op === 'sub') s++
    else if (o.op === 'del') d++
    else if (o.op === 'ins') ins++
  }
  const errors = s + d + ins
  return {
    refWords: ref.length,
    hypWords: hyp.length,
    substitutions: s,
    deletions: d,
    insertions: ins,
    wer: ref.length ? errors / ref.length : hyp.length ? 1 : 0,
    ops,
    ref,
    hyp
  }
}

/** A reference word is a Latin IT term when it has a Latin letter (Jira, API, k8s, C#). `extra`
 *  adds terms of the excerpt written otherwise (1С, ЗУП), compared after normalizeWords. */
export function isTerm(word: string, extra: Set<string>): boolean {
  return /[a-z]/.test(word) || extra.has(word)
}

export interface TermResult {
  terms: number
  recognized: number
  /** recognized / terms, or null when the excerpt has no terms. */
  share: number | null
  /** Terms that did not come out right, with what came out instead ('' when nothing did). */
  missed: Array<{ term: string; got: string }>
}

/** How many terms of the reference came out exactly right, by the WER alignment (a term is right
 *  when it is aligned to the same word of the hypothesis). */
export function termRecall(refText: string, hypText: string, extraTerms: string[] = []): TermResult {
  const extra = new Set(extraTerms.flatMap((t) => normalizeWords(t)))
  const { ops, ref, hyp } = wer(refText, hypText)
  let terms = 0
  let recognized = 0
  const missed: TermResult['missed'] = []
  for (const o of ops) {
    if (o.op === 'ins') continue
    const word = ref[o.ref]
    if (!isTerm(word, extra)) continue
    terms++
    if (o.op === 'ok') recognized++
    else missed.push({ term: word, got: o.op === 'sub' ? hyp[o.hyp] : '' })
  }
  return { terms, recognized, share: terms ? recognized / terms : null, missed }
}

/** Reference turns as diarization turns, for assignSpeaker. */
export function refTurnsAsDiar(turns: RefTurn[]): DiarSeg[] {
  return turns.filter((t) => t.end > t.start).map((t) => ({ start: t.start, end: t.end, speaker: t.speaker }))
}

/** A word farther than this (seconds) from every reference turn is not scored: the reference has no
 *  speaker there (noise the engine took for speech, or a gap in the proofreading). */
export const UNSCORED_GAP_SEC = 1.0

function distanceToTurns(w: Word, turns: DiarSeg[]): number {
  let best = Infinity
  const end = wordEnd(w)
  for (const t of turns) {
    const gap = Math.max(0, Math.max(t.start, w.start) - Math.min(t.end, end))
    if (gap < best) best = gap
  }
  return best
}

/** The one-to-one mapping of hypothesis labels to reference labels that agrees on the most words
 *  (exact over subsets of reference labels for up to 12 of them, greedy above). */
export function bestLabelMap(pairs: Array<{ hyp: string; ref: string }>): Map<string, string> {
  const hypLabels = [...new Set(pairs.map((p) => p.hyp))].sort()
  const refLabels = [...new Set(pairs.map((p) => p.ref))].sort()
  const count = hypLabels.map((h) => refLabels.map((r) => pairs.filter((p) => p.hyp === h && p.ref === r).length))
  const map = new Map<string, string>()
  if (refLabels.length <= 12) {
    // dp over (hyp index, set of reference labels used)
    const R = refLabels.length
    const memo = new Map<string, number>()
    const best = (h: number, used: number): number => {
      if (h === hypLabels.length) return 0
      const key = `${h}:${used}`
      const hit = memo.get(key)
      if (hit !== undefined) return hit
      let v = best(h + 1, used) // this hypothesis label maps to nothing
      for (let r = 0; r < R; r++) if (!(used & (1 << r))) v = Math.max(v, count[h][r] + best(h + 1, used | (1 << r)))
      memo.set(key, v)
      return v
    }
    let used = 0
    for (let h = 0; h < hypLabels.length; h++) {
      const target = best(h, used)
      if (best(h + 1, used) === target) continue
      for (let r = 0; r < R; r++) {
        if (!(used & (1 << r)) && count[h][r] + best(h + 1, used | (1 << r)) === target) {
          map.set(hypLabels[h], refLabels[r])
          used |= 1 << r
          break
        }
      }
    }
    return map
  }
  const cells: Array<{ h: number; r: number; n: number }> = []
  count.forEach((row, h) => row.forEach((n, r) => cells.push({ h, r, n })))
  cells.sort((a, b) => b.n - a.n)
  const usedR = new Set<number>()
  for (const c of cells) {
    if (c.n === 0 || map.has(hypLabels[c.h]) || usedR.has(c.r)) continue
    map.set(hypLabels[c.h], refLabels[c.r])
    usedR.add(c.r)
  }
  return map
}

export interface AttributionResult {
  /** Words that were scored (near a reference turn). */
  scored: number
  /** Scored words whose speaker (after the best label mapping) is not the reference speaker. */
  errors: number
  /** errors / scored, or null when nothing was scored. */
  rate: number | null
  /** Speakers in the hypothesis / in the reference (scored words only). */
  hypSpeakers: number
  refSpeakers: number
  /** "Me / Others" alone: words where the hypothesis "me" and the reference "me" disagree (null when
   *  the hypothesis has no "me": an engine that heard the mixed audio). */
  meErrors: number | null
  mapping: Record<string, string>
}

/**
 * Word-to-speaker attribution errors of a hypothesis: `speakers[i]` is the app's speaker of `words[i]`.
 * The reference speaker of a word comes from the reference turns by assignSpeaker; labels are matched
 * one to one so that the most words agree ("spk_2" may be "Анна"). A hypothesis "me" (from the two
 * tracks) is the user and counts as right only on the reference "me".
 */
export function attributionErrors(words: Word[], speakers: string[], ref: RefTurn[]): AttributionResult {
  const turns = refTurnsAsDiar(ref)
  const pairs: Array<{ hyp: string; ref: string }> = []
  words.forEach((w, i) => {
    if (!turns.length || distanceToTurns(w, turns) > UNSCORED_GAP_SEC) return
    pairs.push({ hyp: speakers[i] ?? '', ref: assignSpeaker(w, turns) })
  })
  // A hypothesis with "me" (from the two tracks) means the user: it maps to the reference "me" only.
  // Without it (an engine on the mixed audio), the reference "me" is matched like any other label.
  const meInHyp = pairs.some((p) => p.hyp === 'me')
  const map = meInHyp ? bestLabelMap(pairs.filter((p) => p.hyp !== 'me' && p.ref !== 'me')) : bestLabelMap(pairs)
  if (meInHyp) map.set('me', 'me')
  let errors = 0
  let meErrors = 0
  for (const p of pairs) {
    if (map.get(p.hyp) !== p.ref) errors++
    if ((p.hyp === 'me') !== (p.ref === 'me')) meErrors++
  }
  const meOnBoth = meInHyp
  return {
    scored: pairs.length,
    errors,
    rate: pairs.length ? errors / pairs.length : null,
    hypSpeakers: new Set(pairs.map((p) => p.hyp)).size,
    refSpeakers: new Set(pairs.map((p) => p.ref)).size,
    meErrors: meOnBoth ? meErrors : null,
    mapping: Object.fromEntries(map)
  }
}

/** Distinct labels of the turns that start in [from, to) seconds (the "first and last hour" check). */
export function labelsBetween(turns: DiarSeg[], from: number, to: number): string[] {
  return [...new Set(turns.filter((t) => t.start >= from && t.start < to).map((t) => t.speaker))].sort()
}

/** Errors near the old blind cuts (plan 3.2): WER over the reference turns that span a multiple of
 *  `every` seconds of the excerpt, against the hypothesis words inside those turns (0.5 s slack). */
export function boundaryWer(ref: RefTurn[], words: Word[], every = 120): WerResult {
  const turns = ref.filter((t) => Math.floor(t.start / every) !== Math.floor(t.end / every) && t.end > t.start)
  const refText = turns.map((t) => t.text).join(' ')
  const hypText = turns
    .map((t) => words.filter((w) => w.start >= t.start - 0.5 && w.start <= t.end + 0.5).map((w) => w.word).join(' '))
    .join(' ')
  const r = wer(refText, hypText)
  return {
    refWords: r.refWords,
    hypWords: r.hypWords,
    substitutions: r.substitutions,
    deletions: r.deletions,
    insertions: r.insertions,
    wer: r.wer
  }
}

/** Sum of several WER results, pooled (errors over all reference words). */
export function pooledWer(results: WerResult[]): WerResult {
  const sum = (k: keyof WerResult): number => results.reduce((a, r) => a + (r[k] as number), 0)
  const refWords = sum('refWords')
  const errors = sum('substitutions') + sum('deletions') + sum('insertions')
  return {
    refWords,
    hypWords: sum('hypWords'),
    substitutions: sum('substitutions'),
    deletions: sum('deletions'),
    insertions: sum('insertions'),
    wer: refWords ? errors / refWords : 0
  }
}
