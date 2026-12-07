import { execFile } from 'node:child_process'
import { rename, rm } from 'node:fs/promises'
import { basename } from 'node:path'
import { app } from 'electron'
import ffmpegStatic from 'ffmpeg-static'
import { resourcePath } from '../resources'
import { log } from '../logger'
import { FLAC_MATCH_TOLERANCE_SEC, flacMatches, probeDurationSec, readFlacInfo, syncFile } from './audio-files'

/** Resolve the ffmpeg binary. In packaged builds it is shipped as a plain
 *  resource (resources/ffmpeg.exe) — far more reliable than asar-unpack path
 *  tricks (which broke in the portable build → ENOENT). */
export function ffmpegPath(): string {
  if (app.isPackaged) return resourcePath('ffmpeg.exe')
  const p = ffmpegStatic as unknown as string | null
  if (!p) throw new Error('ffmpeg-static binary not found')
  return p
}

/** Time limit for an ffmpeg call when the length of its audio cannot be read. */
const UNKNOWN_LENGTH_TIMEOUT_MS = 60 * 60_000

function lengthSec(durationSec: number): number {
  return Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0
}

/**
 * Time limit for an ffmpeg call over `durationSec` of audio: a twentieth of the audio's length, at
 * least 2 minutes. A FLAC encode runs at about 870x real time and the mix at about 570x (4 and 6 s
 * per hour of 48 kHz audio), so only an ffmpeg that hangs (as one did in a finalize on 2026-11-03)
 * gets there. A new recording cannot start before the finalize ends: 3 minutes per hour of audio
 * keeps that wait short (a quarter of the length blocked recording for 84 minutes after 5.6 h).
 */
export function ffmpegTimeoutMs(durationSec: number): number {
  return Math.max(120_000, Math.ceil(lengthSec(durationSec) * 50))
}

/**
 * Tighter limit for the FLAC encodes of the startup repair, which keeps Start disabled while it runs:
 * a fiftieth of the audio's length (still over 15 times what the encode takes), at least 1 minute.
 * A WAV whose encode is cut off stays a playable WAV.
 */
export function repairTimeoutMs(durationSec: number): number {
  return Math.max(60_000, Math.ceil(lengthSec(durationSec) * 20))
}

/** The time limit from the longest input, read from the files' headers. */
async function timeoutForInputs(inputs: string[]): Promise<number> {
  let longest = 0
  for (const input of inputs) {
    const d = await probeDurationSec(input).catch(() => null)
    if (d === null) return UNKNOWN_LENGTH_TIMEOUT_MS
    longest = Math.max(longest, d)
  }
  return ffmpegTimeoutMs(longest)
}

/**
 * Runs ffmpeg and kills it if it is still running after `timeoutMs`. `-nostdin`: it never waits
 * for keyboard input on the pipe it gets as stdin.
 */
function runFfmpeg(args: string[], timeoutMs: number, what: string): Promise<void> {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    execFile(
      ffmpegPath(),
      ['-nostdin', '-y', '-hide_banner', '-loglevel', 'error', ...args],
      { timeout: timeoutMs, killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err, _stdout, stderr) => {
        if (!err) return resolve()
        const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null }
        const secs = Math.round(timeoutMs / 1000)
        // killed is also set when the output overflowed maxBuffer: only a kill at the time limit is a
        // timeout (with a little slack for timer granularity).
        if (e.killed && Date.now() - started >= timeoutMs - 50) {
          log('error', `ffmpeg: ${what} was still running after ${secs} s, killed it`)
          return reject(new Error(`ffmpeg ${what} timed out after ${secs} s`))
        }
        const detail = String(stderr ?? '')
          .trim()
          .split(/\r?\n/)
          .slice(-3)
          .join(' | ')
        reject(new Error(`ffmpeg ${what} failed: ${detail || e.message}`))
      }
    )
  })
}

/** The temp name an encode writes before it gets its final name, e.g. mic.flac.tmp. */
export function encodeTempName(output: string): string {
  return `${output}.tmp`
}

/** A temp file of an encode cut short (app killed): safe to delete. */
export function isEncodeTemp(name: string): boolean {
  return /^(mic|system|mixed)\.(flac|wav)\.tmp$/i.test(name)
}

/** Rename, retrying a few times: on Windows a file that was just closed can stay locked for a moment. */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to)
      return
    } catch (e) {
      if (attempt >= 5) throw e
      await new Promise((r) => setTimeout(r, 200))
    }
  }
}

/**
 * Encodes into a temp name next to `output` (the format is given with -f, as the name does not
 * say it), then renames: a killed or failed ffmpeg never leaves a half-written file under the final
 * name, and the final name only ever holds a finished file. The file is flushed to the disk before
 * the rename, so that also holds after a power cut (the WAVs are deleted soon after).
 */
async function encodeViaTemp(output: string, encode: (tmp: string) => Promise<void>): Promise<void> {
  const tmp = encodeTempName(output)
  try {
    await encode(tmp)
    await syncFile(tmp)
    await renameWithRetry(tmp, output)
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {})
    throw e
  }
}

export interface EncodeOptions {
  /** Kill ffmpeg after this long. Default: from the length of the input audio. */
  timeoutMs?: number
  /** Seconds of audio the FLAC must hold (within FLAC_MATCH_TOLERANCE_SEC), checked before it gets
   *  its final name. */
  expectSec?: number
}

/** Resample any audio to 16 kHz mono WAV (what the ASR/diarization models expect). */
export async function toMono16kWav(input: string, output: string, opts: EncodeOptions = {}): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? (await timeoutForInputs([input]))
  await runFfmpeg(['-i', input, '-ar', '16000', '-ac', '1', output], timeoutMs, `16 kHz conversion of ${basename(input)}`)
}

export async function transcodeToFlac(input: string, output: string, opts: EncodeOptions = {}): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? (await timeoutForInputs([input]))
  const what = `FLAC transcode of ${basename(input)}`
  await encodeViaTemp(output, async (tmp) => {
    await runFfmpeg(
      ['-i', input, '-c:a', 'flac', '-compression_level', '5', '-f', 'flac', tmp],
      timeoutMs,
      what
    )
    if (opts.expectSec === undefined) return
    const info = await readFlacInfo(tmp)
    if (!flacMatches(info, opts.expectSec)) {
      const got = info ? `${info.durationSec.toFixed(1)} s` : 'no readable length'
      throw new Error(
        `${what}: the FLAC holds ${got}, expected ${opts.expectSec.toFixed(1)} s (± ${FLAC_MATCH_TOLERANCE_SEC} s)`
      )
    }
  })
}

/** Mix two tracks AND downsample to 16 kHz mono in one pass — the single stream we transcribe
 *  when a recording has no pre-mixed file saved. */
export async function mixToMono16kWav(
  micInput: string,
  systemInput: string,
  output: string,
  opts: EncodeOptions = {}
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? (await timeoutForInputs([micInput, systemInput]))
  await runFfmpeg(
    [
      '-i',
      micInput,
      '-i',
      systemInput,
      '-filter_complex',
      'amix=inputs=2:duration=longest:normalize=0',
      '-ar',
      '16000',
      '-ac',
      '1',
      output
    ],
    timeoutMs,
    '16 kHz mix'
  )
}

/** Mix two mono tracks into one file for easy human playback. */
export async function mixTracks(
  micInput: string,
  systemInput: string,
  output: string,
  codec: 'flac' | 'pcm_s16le',
  opts: EncodeOptions = {}
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? (await timeoutForInputs([micInput, systemInput]))
  await encodeViaTemp(output, (tmp) =>
    runFfmpeg(
      [
        '-i',
        micInput,
        '-i',
        systemInput,
        '-filter_complex',
        'amix=inputs=2:duration=longest:normalize=0',
        '-c:a',
        codec,
        '-f',
        codec === 'flac' ? 'flac' : 'wav',
        tmp
      ],
      timeoutMs,
      `mix into ${basename(output)}`
    )
  )
}
