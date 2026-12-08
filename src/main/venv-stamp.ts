import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Version stamps of the Python environments the app builds (speech recognition on CPU or GPU, the
 * diarization one). Each is installed from a constraints file shipped in resources/ml, which pins
 * every package; after a full install the app writes a stamp that names the set and the file's
 * digest. A stamp that is missing or names another file means the environment was cut short or
 * built for other versions, and the app rebuilds it (`uv venv --clear`).
 *
 * Environments made before stamps existed have none. One that still works is kept as it is and
 * never rebuilt (that would be a download of gigabytes for nothing); only a broken one is.
 */

export const STAMP_FILE = 'cadence-env.json'

/** onnx-cpu / onnx-gpu: speech recognition; the "-next" ones have onnx-asr from git for the
 *  experimental GigaAM-v4. diarization: pyannote 3.1 (default); diarization-community1: the
 *  experimental pyannote community-1 (pyannote.audio 4). */
export type EnvSet =
  | 'onnx-cpu'
  | 'onnx-gpu'
  | 'onnx-cpu-next'
  | 'onnx-gpu-next'
  | 'diarization'
  | 'diarization-community1'

export interface EnvStamp {
  set: EnvSet
  /** sha256 (hex, first 16 characters) of the constraints file, line endings made LF. */
  digest: string
  /** The app version that built it (for the log only). */
  app?: string
}

/** The digest of a constraints file's text: the same file gives the same digest on every system. */
export function constraintsDigest(text: string): string {
  return createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex').slice(0, 16)
}

/** The stamp of the environment in `venv`, or null when there is none or it cannot be read. */
export function readStamp(venv: string): EnvStamp | null {
  try {
    const data: unknown = JSON.parse(readFileSync(join(venv, STAMP_FILE), 'utf8'))
    if (!data || typeof data !== 'object') return null
    const { set, digest, app } = data as Record<string, unknown>
    if (typeof set !== 'string' || typeof digest !== 'string') return null
    return { set: set as EnvSet, digest, ...(typeof app === 'string' ? { app } : {}) }
  } catch {
    return null
  }
}

/** Written last, once the install is complete and checked. */
export function writeStamp(venv: string, stamp: EnvStamp): void {
  writeFileSync(join(venv, STAMP_FILE), JSON.stringify(stamp, null, 2) + '\n', 'utf8')
}

/**
 * What to do with an environment before it is used:
 * - 'ready': built from the current constraints file, and it works; use it.
 * - 'legacy': made by an older version (no stamp) and it works; use it, never touch it.
 * - 'rebuild': missing, cut short, broken (a module it needs is gone, a file quarantined since), or
 *   built for other versions; rebuild it from scratch.
 * `works` (it runs Python) is asked only when the answer matters: not for a missing interpreter or a
 * stamp of other versions. It answers 'ok', 'broken' (Python ran and said a module or package is
 * missing) or 'unknown' (Python did not run or failed in another way: an antivirus scan, a locked
 * file). 'unknown' never rebuilds: the environment is used as it is, and a real fault shows when the
 * worker starts.
 */
export type VenvVerdict = 'ready' | 'legacy' | 'rebuild'

/** What a check of an environment found (see judgeVenv). */
export type VenvCheck = 'ok' | 'broken' | 'unknown'

export async function judgeVenv(opts: {
  hasPython: boolean
  stamp: EnvStamp | null
  expected: EnvStamp
  works: () => Promise<VenvCheck>
}): Promise<VenvVerdict> {
  const { hasPython, stamp, expected } = opts
  if (!hasPython) return 'rebuild'
  if (stamp && (stamp.set !== expected.set || stamp.digest !== expected.digest)) return 'rebuild'
  if ((await opts.works()) === 'broken') return 'rebuild'
  return stamp ? 'ready' : 'legacy'
}
