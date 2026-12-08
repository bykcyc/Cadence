/**
 * Metrics and verdicts of the phase 3 evaluation (format and steps: scripts/eval/README.md).
 * Reads the set and the results of ml/eval/run_asr.py and ml/eval/bench_diar.py, scores them with
 * the app's own code, and writes <out>/report.md and <out>/report.json.
 *
 *   node node_modules/vite-node/vite-node.mjs --config vitest.config.ts scripts/eval/score.ts ^
 *     --set D:\cadence-eval --out D:\cadence-eval\results [--baseline parakeet-v3-fp32-fixed-gpu]
 *     [--diar-baseline pyannote-3.1-mixed] [--words-from <asr config>] [--allow-draft]
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import ffmpegStatic from 'ffmpeg-static'
import { filePowers } from '../../src/main/audio/track-energy'
import { splitByTracks, type TrackLabel } from '../../src/main/track-speakers'
import { normalizeDiarSegments, type DiarSeg, type Word } from '../../src/main/transcript'
import { attributeWords, cleanDiarization, diarizationFailed, NEMOTRON_SLOTS } from '../../src/main/diar-post'
import {
  attributionErrors,
  boundaryWer,
  labelsBetween,
  pooledWer,
  termRecall,
  wer,
  type RefTurn,
  type WerResult
} from '../../src/main/eval/score'
import { judgeAsrCandidate, judgeDiarCandidate, judgeVad, type AsrSummary, type DiarSummary, type Verdict } from '../../src/main/eval/criteria'

interface Excerpt {
  id: string
  dir: string
  condition?: string
  terms?: string[]
  draft?: boolean
  source?: { meeting?: string; offsetSec?: number; speakers?: number }
  ref: RefTurn[]
  durationSec: number
}

const args = process.argv.slice(2)
const opt = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : undefined
}
const setDir = opt('set')
const outDir = opt('out')
if (!setDir || !outDir) {
  console.error('usage: score.ts --set <evaluation set> --out <results folder> [--baseline <asr config>] [--diar-baseline <engine-input>] [--words-from <asr config>] [--allow-draft]')
  process.exit(2)
}
const allowDraft = args.includes('--allow-draft')
const ffmpeg = opt('ffmpeg') ?? (ffmpegStatic as unknown as string)

const readJson = <T>(p: string): T => JSON.parse(readFileSync(p, 'utf8')) as T
const dirs = (p: string): string[] => (existsSync(p) ? readdirSync(p, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort() : [])
const pct = (v: number | null | undefined): string => (v === null || v === undefined ? 'n/a' : `${(v * 100).toFixed(1)}%`)
const audioOf = (dir: string, name: string): string | null =>
  ['.flac', '.wav', '.ogg', '.mp3', '.m4a'].map((e) => join(dir, name + e)).find((p) => existsSync(p)) ?? null

function loadExcerpts(): Excerpt[] {
  const root = join(setDir as string, 'excerpts')
  const out: Excerpt[] = []
  for (const name of dirs(root)) {
    const dir = join(root, name)
    if (!existsSync(join(dir, 'excerpt.json')) || !existsSync(join(dir, 'reference.json'))) continue
    const ex = readJson<Omit<Excerpt, 'dir' | 'ref' | 'durationSec'>>(join(dir, 'excerpt.json'))
    if (ex.draft && !allowDraft) {
      console.log(`skip ${name}: draft (not proofread yet)`)
      continue
    }
    const ref = readJson<{ turns: RefTurn[] }>(join(dir, 'reference.json')).turns ?? []
    out.push({ ...ex, id: ex.id ?? name, dir, ref, durationSec: Math.max(0, ...ref.map((t) => t.end)) })
  }
  return out
}

/** "Me / Others" of the words from the excerpt's two tracks, by the app's code; null when it cannot
 *  be told (a live meeting, a silent track) or a track is missing. */
const powersCache = new Map<string, { mic: Float64Array; sys: Float64Array } | null>()
async function meLabels(ex: Excerpt, words: Word[]): Promise<TrackLabel[] | null> {
  if (!powersCache.has(ex.id)) {
    const mic = audioOf(ex.dir, 'mic')
    const sys = audioOf(ex.dir, 'system')
    powersCache.set(
      ex.id,
      mic && sys ? { mic: await filePowers(ffmpeg, mic, 600_000), sys: await filePowers(ffmpeg, sys, 600_000) } : null
    )
  }
  const p = powersCache.get(ex.id)
  if (!p) return null
  const r = splitByTracks(words, p.mic, p.sys)
  return r.ok ? r.labels : null
}

interface AsrFile {
  excerpt: string
  config: string
  seconds: number
  peakRamMb: number | null
  peakVramMb: number | null
  error: string | null
  text: string
  words: Word[]
  failedRanges: unknown[]
}

async function main(): Promise<void> {
  const excerpts = loadExcerpts()
  if (!excerpts.length) throw new Error('no proofread excerpts in the set')
  const md: string[] = ['# Cadence phase 3 evaluation', '', `Excerpts: ${excerpts.map((e) => `${e.id} (${e.condition ?? '?'})`).join(', ')}`, '']
  const json: Record<string, unknown> = {}

  // ---- speech recognition ----
  const asrRoot = join(outDir as string, 'asr')
  const summaries: AsrSummary[] = []
  const hyps = new Map<string, Map<string, AsrFile>>()
  md.push('## Speech recognition', '', '| config | WER | across 120 s cuts | IT terms | me/others errors | s per audio hour | peak RAM MB | peak VRAM MB | failed |', '|---|---|---|---|---|---|---|---|---|')
  const perExcerptRows: string[] = []
  for (const config of dirs(asrRoot)) {
    const files = new Map<string, AsrFile>()
    const wers: WerResult[] = []
    const bounds: WerResult[] = []
    let terms = 0
    let termsOk = 0
    let meErr = 0
    let meScored = 0
    let seconds = 0
    let audio = 0
    let ram = 0
    let vram = 0
    let failures = 0
    const perExcerpt: Record<string, number> = {}
    const deletions: Record<string, number> = {}
    const missed: string[] = []
    for (const ex of excerpts) {
      const f = join(asrRoot, config, `${ex.id}.json`)
      if (!existsSync(f)) continue
      const h = readJson<AsrFile>(f)
      files.set(ex.id, h)
      const refText = ex.ref.map((t) => t.text).join(' ')
      const hypText = h.words.map((w) => w.word).join(' ')
      const w = wer(refText, hypText)
      wers.push(w)
      perExcerpt[ex.id] = w.wer
      deletions[ex.id] = w.refWords ? w.deletions / w.refWords : 0
      bounds.push(boundaryWer(ex.ref, h.words))
      const t = termRecall(refText, hypText, ex.terms ?? [])
      terms += t.terms
      termsOk += t.recognized
      missed.push(...t.missed.slice(0, 5).map((m) => `${m.term}→${m.got || '∅'}`))
      const me = await meLabels(ex, h.words)
      if (me) {
        const a = attributionErrors(h.words, me, ex.ref)
        if (a.meErrors !== null) {
          meErr += a.meErrors
          meScored += a.scored
        }
      }
      seconds += h.seconds
      audio += ex.durationSec
      ram = Math.max(ram, h.peakRamMb ?? 0)
      vram = Math.max(vram, h.peakVramMb ?? 0)
      failures += (h.error ? 1 : 0) + (h.failedRanges?.length ?? 0)
    }
    if (!files.size) continue
    hyps.set(config, files)
    const pooled = pooledWer(wers)
    const b = pooledWer(bounds)
    const s: AsrSummary = {
      config,
      wer: pooled.wer,
      perExcerpt,
      deletionsPerExcerpt: deletions,
      terms: terms ? termsOk / terms : null,
      boundaryWer: b.refWords ? b.wer : null,
      secPerHour: audio ? (seconds / audio) * 3600 : 0,
      failures
    }
    summaries.push(s)
    md.push(
      `| ${config} | ${pct(s.wer)} | ${pct(s.boundaryWer)} | ${pct(s.terms)} | ${meScored ? pct(meErr / meScored) : 'n/a'} | ${Math.round(s.secPerHour)} | ${ram || 'n/a'} | ${vram || 'n/a'} | ${failures} |`
    )
    perExcerptRows.push(`| ${config} | ${excerpts.map((e) => pct(perExcerpt[e.id])).join(' | ')} |`)
    if (missed.length) json[`missedTerms:${config}`] = missed
  }
  md.push('', '### WER per excerpt', '', `| config | ${excerpts.map((e) => `${e.id} (${e.condition ?? '?'})`).join(' | ')} |`, `|---|${excerpts.map(() => '---').join('|')}|`, ...perExcerptRows, '')
  json.asr = summaries

  const verdicts: Record<string, Verdict> = {}
  const baselineId = opt('baseline') ?? 'parakeet-v3-fp32-fixed-gpu'
  const baseline = summaries.find((s) => s.config === baselineId)
  if (baseline) {
    md.push(`### Verdicts against ${baselineId} (scripts/eval/CRITERIA.md)`, '')
    for (const s of summaries) {
      if (s === baseline) continue
      const sameModelVad = s.config === baselineId.replace('-fixed-', '-vad-')
      const v = sameModelVad ? judgeVad(s, baseline) : judgeAsrCandidate(s, baseline)
      verdicts[s.config] = v
      md.push(`- **${s.config}** (${sameModelVad ? '3.2 chunking' : '3.3 model'}): ${v.pass ? 'WINS' : 'does not win'}`)
      for (const c of v.checks) md.push(`  - ${c.pass ? 'pass' : 'FAIL'}: ${c.name}: ${c.detail}`)
    }
    md.push('')
  } else {
    md.push(`(no results for the baseline ${baselineId}: no verdicts)`, '')
  }

  // ---- speakers ----
  const diarRoot = join(outDir as string, 'diar')
  const wordsFrom = opt('words-from') ?? baselineId
  const words = hyps.get(wordsFrom)
  const diarSummaries: DiarSummary[] = []
  if (dirs(diarRoot).length) {
    md.push('## Speakers', '', `Words of the excerpts from ${wordsFrom}.`, '', '| engine | meeting | hours | turns | speakers raw → merged | true | s per hour | peak RAM MB | peak VRAM MB | first hour | last hour | problem |', '|---|---|---|---|---|---|---|---|---|---|---|---|')
  }
  for (const config of dirs(diarRoot)) {
    let failures = 0
    let seconds = 0
    let hours = 0
    let vram: number | null = null
    let errors = 0
    let scored = 0
    const countErrors: number[] = []
    for (const file of readdirSync(join(diarRoot, config)).filter((f) => f.endsWith('.json'))) {
      const r = readJson<{ meeting: string; engine: string; input: string; durationSec: number; seconds: number; peakRamMb: number | null; peakVramMb: number | null; error: string | null; segments: DiarSeg[]; numSpeakers?: number | null }>(join(diarRoot, config, file))
      const failed = r.error ?? diarizationFailed(r.segments, r.durationSec)
      // As the app does: the default engine as it comes; the experimental ones cleaned (diar-post.ts).
      const clean =
        r.engine === 'pyannote-3.1'
          ? { segments: r.segments, rawSpeakers: new Set(r.segments.map((s) => s.speaker)).size, slotsFull: false }
          : cleanDiarization(r.segments, { numSpeakers: r.numSpeakers ?? undefined, slots: r.engine === 'nemotron' ? NEMOTRON_SLOTS : undefined })
      const norm = normalizeDiarSegments(clean.segments)
      const exs = excerpts.filter((e) => e.source?.meeting === r.meeting)
      const trueCount = exs.find((e) => e.source?.speakers)?.source?.speakers
      // "me" is not among the engine's speakers when it heard only the meeting track.
      if (trueCount) countErrors.push(norm.speakers.length + (r.input === 'system' ? 1 : 0) - trueCount)
      for (const ex of exs) {
        const h = words?.get(ex.id)
        if (!h || failed) continue
        const off = ex.source?.offsetSec ?? 0
        const shifted = h.words.map((w) => ({ ...w, start: w.start + off, end: w.end + off }))
        const me = r.input === 'system' ? await meLabels(ex, h.words) : null
        const spk = attributeWords(shifted, norm.segments, me)
        const a = attributionErrors(h.words, spk, ex.ref)
        errors += a.errors
        scored += a.scored
      }
      if (failed) failures++
      seconds += r.seconds
      hours += r.durationSec / 3600
      if (r.peakVramMb !== null) vram = Math.max(vram ?? 0, r.peakVramMb)
      const last = Math.max(0, r.durationSec - 3600)
      md.push(
        `| ${config} | ${r.meeting} | ${(r.durationSec / 3600).toFixed(2)} | ${r.segments.length} | ${clean.rawSpeakers} → ${norm.speakers.length}${clean.slotsFull ? ' (all 8 slots)' : ''} | ${trueCount ?? '?'} | ${Math.round(r.seconds / (r.durationSec / 3600))} | ${r.peakRamMb ?? 'n/a'} | ${r.peakVramMb ?? 'n/a'} | ${labelsBetween(norm.segments, 0, 3600).join(' ')} | ${labelsBetween(norm.segments, last, Infinity).join(' ')} | ${failed ?? ''} |`
      )
    }
    diarSummaries.push({ config, failures, attribution: scored ? errors / scored : null, secPerHour: hours ? seconds / hours : 0, peakVramMb: vram, countErrors })
  }
  json.diar = diarSummaries
  const diarBaseId = opt('diar-baseline') ?? 'pyannote-3.1-mixed'
  const diarBase = diarSummaries.find((d) => d.config === diarBaseId)
  if (diarSummaries.length) {
    md.push('', '| engine | failed meetings | attribution errors | s per hour | peak VRAM MB |', '|---|---|---|---|---|')
    for (const d of diarSummaries) md.push(`| ${d.config} | ${d.failures} | ${pct(d.attribution)} | ${Math.round(d.secPerHour)} | ${d.peakVramMb ?? 'n/a'} |`)
    md.push('')
    if (diarBase) {
      md.push(`### Verdicts against ${diarBaseId}`, '')
      for (const d of diarSummaries) {
        if (d === diarBase) continue
        const v = judgeDiarCandidate(d, diarBase)
        verdicts[d.config] = v
        md.push(`- **${d.config}**: ${v.pass ? 'WINS' : 'does not win'}`)
        for (const c of v.checks) md.push(`  - ${c.pass ? 'pass' : 'FAIL'}: ${c.name}: ${c.detail}`)
      }
      md.push('', 'Check by hand as well: in meetings longer than 2 h, do labels of the first hour come back in the last one (no drift)?', '')
    }
  }
  json.verdicts = verdicts
  writeFileSync(join(outDir as string, 'report.md'), md.join('\n') + '\n', 'utf8')
  writeFileSync(join(outDir as string, 'report.json'), JSON.stringify(json, null, 1), 'utf8')
  console.log(`report: ${join(outDir as string, 'report.md')}`)
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e)
  process.exit(1)
})
