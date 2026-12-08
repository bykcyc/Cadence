/**
 * Cuts an excerpt of the evaluation set out of a meeting folder of the app (only read) and drafts its
 * reference from the meeting's transcript, for proofreading.
 *
 *   node node_modules/vite-node/vite-node.mjs --config vitest.config.ts scripts/eval/make-excerpt.ts ^
 *     --meeting "D:\Transcriber\Records\2026-12-10_10-00-00" --start 1800 --duration 720 ^
 *     --set D:\cadence-eval --id headphones-1 --condition headphones [--speakers 4] [--no-draft-text]
 *
 * Writes <set>/excerpts/<id>/ with mic.flac and system.flac (or mixed.flac), excerpt.json, and a
 * reference.json marked as a draft: its turns are the transcript's segments in the range, times made
 * relative to the excerpt. The draft carries the current engine's mistakes and speaker labels, which
 * favours that engine until every word and every change of speaker is corrected; with
 * --no-draft-text the turns keep their times and speakers but the text is left empty, to be typed.
 * Remove "draft": true from excerpt.json once the reference is proofread.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import ffmpegStatic from 'ffmpeg-static'

const args = process.argv.slice(2)
const opt = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : undefined
}
const meeting = opt('meeting')
const setDir = opt('set')
const id = opt('id')
const start = Number(opt('start'))
const duration = Number(opt('duration') ?? 720)
if (!meeting || !setDir || !id || !Number.isFinite(start) || !(duration > 0)) {
  console.error('usage: make-excerpt.ts --meeting <folder> --start <s> --duration <s> --set <folder> --id <name> [--condition c] [--speakers n] [--no-draft-text]')
  process.exit(2)
}
const ffmpeg = opt('ffmpeg') ?? (ffmpegStatic as unknown as string)
const out = join(setDir, 'excerpts', id)
if (existsSync(join(out, 'reference.json'))) {
  console.error(`${out} already has a reference.json: not overwritten`)
  process.exit(1)
}
mkdirSync(out, { recursive: true })

const m = JSON.parse(readFileSync(join(meeting, 'meeting.json'), 'utf8')) as {
  id?: string
  audio?: { mic?: string | null; system?: string | null; mixed?: string | null }
}
const cut = (src: string, name: string): void => {
  execFileSync(ffmpeg, ['-v', 'error', '-nostdin', '-y', '-ss', String(start), '-t', String(duration), '-i', join(meeting, src), '-c:a', 'flac', join(out, `${name}.flac`)])
}
const audio = m.audio ?? {}
if (audio.mic) cut(audio.mic, 'mic')
if (audio.system) cut(audio.system, 'system')
if (!audio.mic && !audio.system && audio.mixed) cut(audio.mixed, 'mixed')

type Seg = { start: number; end: number; speaker: string; text: string }
const transcript = ['transcript.diarized.json', 'transcript.json'].map((f) => join(meeting, f)).find((f) => existsSync(f))
const segs: Seg[] = transcript ? (JSON.parse(readFileSync(transcript, 'utf8')) as { segments: Seg[] }).segments ?? [] : []
const keepText = !args.includes('--no-draft-text')
const turns = segs
  .filter((s) => s.end > start && s.start < start + duration)
  .map((s) => ({
    start: Math.max(0, +(s.start - start).toFixed(2)),
    end: Math.min(duration, +(s.end - start).toFixed(2)),
    speaker: s.speaker,
    text: keepText ? s.text : ''
  }))

const folderName = meeting.replace(/[\\/]+$/, '').split(/[\\/]/).pop()
const speakers = opt('speakers')
writeFileSync(
  join(out, 'excerpt.json'),
  JSON.stringify(
    {
      id,
      condition: opt('condition') ?? '',
      language: 'ru',
      source: { meeting: folderName, offsetSec: start, ...(speakers ? { speakers: Number(speakers) } : {}) },
      terms: [],
      draft: true
    },
    null,
    1
  ) + '\n',
  'utf8'
)
writeFileSync(join(out, 'reference.json'), JSON.stringify({ turns }, null, 1) + '\n', 'utf8')
console.log(`${out}: ${turns.length} draft turns; proofread reference.json, then remove "draft": true from excerpt.json`)
