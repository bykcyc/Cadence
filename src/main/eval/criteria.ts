/**
 * The win criteria of the phase 3 evaluation, as code (the same text is in
 * scripts/eval/CRITERIA.md, written before any result existed). A candidate replaces the current
 * engine only when every criterion holds; the report lists each one with its numbers.
 */

/** One configuration's pooled numbers over the evaluation set. */
export interface AsrSummary {
  config: string
  /** Pooled WER, 0..1. */
  wer: number
  /** WER of each excerpt, by excerpt id. */
  perExcerpt: Record<string, number>
  /** Deletions / reference words of each excerpt (quiet speakers lost). */
  deletionsPerExcerpt: Record<string, number>
  /** Pooled share of Latin IT terms recognized, or null without terms. */
  terms: number | null
  /** Pooled WER of the turns across the old 120 s cuts, or null when none. */
  boundaryWer: number | null
  /** Seconds of processing per hour of audio. */
  secPerHour: number
  /** Windows or chunks that failed. */
  failures: number
}

export interface Verdict {
  pass: boolean
  checks: Array<{ name: string; pass: boolean; detail: string }>
}

const pct = (v: number): string => `${(v * 100).toFixed(1)}%`

/** 3.3: a speech model replaces Parakeet v3 (same device, fixed or VAD chunking as in the app). */
export const ASR_WIN = {
  /** Pooled WER at least this much lower, relatively. */
  minRelativeWerGain: 0.15,
  /** No excerpt worse than the baseline by more than this (absolute). */
  maxExcerptLoss: 0.02,
  /** Pooled share of IT terms not lower by more than this (absolute). */
  maxTermLoss: 0.05,
  /** Processing time per audio hour at most this many times the baseline's. */
  maxSlowdown: 2,
  /** ... and at most this many seconds per audio hour on the GPU. */
  maxSecPerHour: 300
}

export function judgeAsrCandidate(candidate: AsrSummary, baseline: AsrSummary): Verdict {
  const checks: Verdict['checks'] = []
  const gain = baseline.wer > 0 ? (baseline.wer - candidate.wer) / baseline.wer : 0
  checks.push({
    name: `pooled WER at least ${pct(ASR_WIN.minRelativeWerGain)} lower`,
    pass: gain >= ASR_WIN.minRelativeWerGain,
    detail: `${pct(candidate.wer)} vs ${pct(baseline.wer)} (${pct(gain)} lower)`
  })
  const worse = Object.entries(candidate.perExcerpt).filter(
    ([id, w]) => baseline.perExcerpt[id] !== undefined && w - baseline.perExcerpt[id] > ASR_WIN.maxExcerptLoss
  )
  checks.push({
    name: `no excerpt worse by more than ${pct(ASR_WIN.maxExcerptLoss)}`,
    pass: worse.length === 0,
    detail: worse.length ? worse.map(([id, w]) => `${id}: ${pct(w)} vs ${pct(baseline.perExcerpt[id])}`).join('; ') : 'none worse'
  })
  if (candidate.terms !== null && baseline.terms !== null) {
    checks.push({
      name: `IT terms not lower by more than ${pct(ASR_WIN.maxTermLoss)}`,
      pass: baseline.terms - candidate.terms <= ASR_WIN.maxTermLoss,
      detail: `${pct(candidate.terms)} vs ${pct(baseline.terms)}`
    })
  }
  checks.push({
    name: `at most ${ASR_WIN.maxSlowdown}x slower and ${ASR_WIN.maxSecPerHour} s per audio hour`,
    pass:
      candidate.secPerHour <= ASR_WIN.maxSlowdown * Math.max(baseline.secPerHour, 1) &&
      candidate.secPerHour <= ASR_WIN.maxSecPerHour,
    detail: `${Math.round(candidate.secPerHour)} s vs ${Math.round(baseline.secPerHour)} s per hour`
  })
  checks.push({ name: 'no failed chunks', pass: candidate.failures === 0, detail: `${candidate.failures} failed` })
  return { pass: checks.every((c) => c.pass), checks }
}

/** 3.2: silence-based chunking replaces the blind 120 s cuts (same model, same device). */
export const VAD_WIN = {
  /** Pooled WER not worse than this (absolute). */
  maxWerLoss: 0.005,
  /** No excerpt loses more words (deletions share) than this: the VAD must not eat quiet speech. */
  maxDeletionGain: 0.02
}

export function judgeVad(vad: AsrSummary, fixed: AsrSummary): Verdict {
  const checks: Verdict['checks'] = []
  checks.push({
    name: `pooled WER not worse by more than ${pct(VAD_WIN.maxWerLoss)}`,
    pass: vad.wer - fixed.wer <= VAD_WIN.maxWerLoss,
    detail: `${pct(vad.wer)} vs ${pct(fixed.wer)}`
  })
  if (vad.boundaryWer !== null && fixed.boundaryWer !== null) {
    checks.push({
      name: 'fewer errors across the old 120 s cuts',
      pass: vad.boundaryWer <= fixed.boundaryWer,
      detail: `${pct(vad.boundaryWer)} vs ${pct(fixed.boundaryWer)}`
    })
  }
  const eaten = Object.entries(vad.deletionsPerExcerpt).filter(
    ([id, d]) => fixed.deletionsPerExcerpt[id] !== undefined && d - fixed.deletionsPerExcerpt[id] > VAD_WIN.maxDeletionGain
  )
  checks.push({
    name: `no excerpt loses more than ${pct(VAD_WIN.maxDeletionGain)} more words (quiet speakers)`,
    pass: eaten.length === 0,
    detail: eaten.length ? eaten.map(([id, d]) => `${id}: ${pct(d)} vs ${pct(fixed.deletionsPerExcerpt[id])}`).join('; ') : 'none'
  })
  checks.push({ name: 'no failed windows', pass: vad.failures === 0, detail: `${vad.failures} failed` })
  return { pass: checks.every((c) => c.pass), checks }
}

/** One speaker engine's numbers over the meetings. */
export interface DiarSummary {
  config: string
  /** Meetings with no turn, one turn over the whole file, or an error. */
  failures: number
  /** Pooled word attribution error rate on the excerpts, or null when nothing was scored. */
  attribution: number | null
  /** Seconds per hour of audio. */
  secPerHour: number
  /** Highest peak of video memory (MB), or null when not measured. */
  peakVramMb: number | null
  /** Meetings whose true number of speakers is known: found minus true (after merging). */
  countErrors: number[]
}

/** 3.4: a speaker engine replaces pyannote 3.1 (which stays the fallback). */
export const DIAR_WIN = {
  /** Attribution error at least this much lower, relatively ... */
  minRelativeGain: 0.2,
  /** ... or not worse than this (absolute) while at least `minSpeedup` times faster. */
  maxLossWhenFaster: 0.01,
  minSpeedup: 3,
  /** Found speakers within this of the true number on every meeting where it is known. */
  maxCountError: 1,
  /** Peak video memory, MB (8 GB card, the speech model may be loaded too). */
  maxVramMb: 6000
}

export function judgeDiarCandidate(candidate: DiarSummary, baseline: DiarSummary): Verdict {
  const checks: Verdict['checks'] = []
  checks.push({ name: 'no failed meeting (no turn, one turn for the whole file, an error)', pass: candidate.failures === 0, detail: `${candidate.failures} failed` })
  if (candidate.attribution !== null && baseline.attribution !== null) {
    const gain = baseline.attribution > 0 ? (baseline.attribution - candidate.attribution) / baseline.attribution : 0
    const speedup = candidate.secPerHour > 0 ? baseline.secPerHour / candidate.secPerHour : Infinity
    const better = gain >= DIAR_WIN.minRelativeGain
    const fasterAndEqual = candidate.attribution - baseline.attribution <= DIAR_WIN.maxLossWhenFaster && speedup >= DIAR_WIN.minSpeedup
    checks.push({
      name: `attribution errors ${pct(DIAR_WIN.minRelativeGain)} lower, or equal within ${pct(DIAR_WIN.maxLossWhenFaster)} and ${DIAR_WIN.minSpeedup}x faster`,
      pass: better || fasterAndEqual,
      detail: `${pct(candidate.attribution)} vs ${pct(baseline.attribution)}, ${speedup.toFixed(1)}x speed`
    })
  } else {
    checks.push({ name: 'attribution errors measured', pass: false, detail: 'no proofread excerpt of these meetings' })
  }
  const off = candidate.countErrors.filter((e) => Math.abs(e) > DIAR_WIN.maxCountError)
  checks.push({
    name: `speakers found within ${DIAR_WIN.maxCountError} of the true number`,
    pass: off.length === 0,
    detail: candidate.countErrors.length ? `differences: ${candidate.countErrors.join(', ')}` : 'true numbers not given'
  })
  checks.push({
    name: `peak video memory at most ${DIAR_WIN.maxVramMb} MB`,
    pass: candidate.peakVramMb === null || candidate.peakVramMb <= DIAR_WIN.maxVramMb,
    detail: candidate.peakVramMb === null ? 'not measured' : `${Math.round(candidate.peakVramMb)} MB`
  })
  return { pass: checks.every((c) => c.pass), checks }
}
