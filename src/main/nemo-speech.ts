/**
 * Nemotron 3 Diarization (experimental, opt-in) through NVIDIA's NeMo-Speech.cpp: the prebuilt
 * `nemo-speech` command-line program, run once per request.
 *
 * Why this launch path and not the ONNX export of mobius: nemo-speech is NVIDIA's own runtime, ships
 * prebuilt for Windows (CUDA and CPU builds), runs the model's streaming pass with its speaker cache
 * (made for long recordings; the full-attention pass is limited to about 6.6 minutes), downloads the
 * GGUF model itself with a pinned size and SHA-256, and needs no Python and no torch. mobius is an
 * exporter only: the ONNX graph it makes has no documented tensors, chunk sizes or post-processing,
 * so the speaker cache and the streaming loop would have to be ported and verified by us.
 * Risks, to check in the test pass: the exe is unsigned (Smart App Control may block it), Windows and
 * Turing cards (RTX 20xx) are outside NVIDIA's tested list, and the CUDA build is a 500 MB download.
 *
 * The release is pinned with the SHA-256 GitHub publishes for each asset; the archive is checked
 * before it is unpacked, and nothing runs from a download that does not match.
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { DiarSeg } from './transcript'
import { log } from './logger'

export const NEMO_SPEECH_VERSION = '0.3.1'

export type NemoFlavor = 'cuda' | 'cpu'

export interface PinnedAsset {
  name: string
  size: number
  sha256: string
}

/** Assets of release v0.3.1 (2026-12-02), sizes and SHA-256 as GitHub lists them. */
export const NEMO_SPEECH_ASSETS: Record<NemoFlavor, PinnedAsset> = {
  cuda: {
    name: 'nemo-speech-0.3.1-windows-x86_64-cuda.zip',
    size: 508634333,
    sha256: 'bb10ec6dc4bbc0b385a3a8c104ec85e64453a66b55ed1b7634fb978ea3844279'
  },
  cpu: {
    name: 'nemo-speech-0.3.1-windows-x86_64-cpu.zip',
    size: 8704456,
    sha256: '18b422adc6866fcc0778c6505a5ea0bd5d4e10e4916cde6b8687b63ac25ae3c8'
  }
}

export function assetUrl(a: PinnedAsset): string {
  return `https://github.com/NVIDIA/NeMo-Speech.cpp/releases/download/v${NEMO_SPEECH_VERSION}/${a.name}`
}

/** The model passed to `--diar-model` when `nemo-speech model list` does not name one: the Hugging
 *  Face repo of the model (the CLI takes indexed repo ids). CADENCE_NEMOTRON_MODEL overrides it. */
export const NEMOTRON_MODEL_FALLBACK = 'nvidia/Nemotron-3-Diarization'

const STAMP = 'cadence-nemo-speech.json'

export function installDir(userData: string, flavor: NemoFlavor): string {
  return join(userData, `nemo-speech-${NEMO_SPEECH_VERSION}-${flavor}`)
}

/** nemo-speech.exe somewhere under `dir` (the archive may hold a top folder), or null. */
export function findExe(dir: string, depth = 3): string | null {
  if (!existsSync(dir)) return null
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isFile() && e.name.toLowerCase() === 'nemo-speech.exe') return join(dir, e.name)
  }
  if (depth <= 0) return null
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      const hit = findExe(join(dir, e.name), depth - 1)
      if (hit) return hit
    }
  }
  return null
}

/** The installed nemo-speech.exe when the install is complete and from the pinned archive. */
export function installedExe(userData: string, flavor: NemoFlavor): string | null {
  const dir = installDir(userData, flavor)
  try {
    const stamp = JSON.parse(readFileSync(join(dir, STAMP), 'utf8')) as { sha256?: string }
    if (stamp.sha256 !== NEMO_SPEECH_ASSETS[flavor].sha256) return null
  } catch {
    return null
  }
  return findExe(dir)
}

let installing: Promise<string> | null = null

/**
 * nemo-speech.exe of the pinned release, downloaded, checked and unpacked on the first use (into
 * userData, next to the Python environments). One install at a time; a failed one can be retried.
 */
export function ensureNemoSpeech(
  userData: string,
  flavor: NemoFlavor,
  onState: (message: string, progress: number | null) => void
): Promise<string> {
  const ready = installedExe(userData, flavor)
  if (ready) return Promise.resolve(ready)
  if (!installing) {
    installing = install(userData, flavor, onState).finally(() => {
      installing = null
    })
  }
  return installing
}

async function install(
  userData: string,
  flavor: NemoFlavor,
  onState: (message: string, progress: number | null) => void
): Promise<string> {
  const asset = NEMO_SPEECH_ASSETS[flavor]
  const dir = installDir(userData, flavor)
  const zip = join(userData, `${asset.name}.part`)
  log('info', `nemotron: downloading ${asset.name} (${Math.round(asset.size / 1e6)} MB)`)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  try {
    const res = await fetch(assetUrl(asset), { redirect: 'follow' })
    if (!res.ok || !res.body) throw new Error(`download of ${asset.name} failed: HTTP ${res.status}`)
    const hash = createHash('sha256')
    let got = 0
    let lastShown = -1
    const body = Readable.fromWeb(res.body as import('node:stream/web').ReadableStream)
    body.on('data', (chunk: Buffer) => {
      hash.update(chunk)
      got += chunk.length
      const pct = Math.floor((got / asset.size) * 100)
      if (pct !== lastShown) {
        lastShown = pct
        onState(`Nemotron: ${pct}%`, Math.min(0.9, got / asset.size))
      }
    })
    await pipeline(body, createWriteStream(zip))
    const sha = hash.digest('hex')
    const problem = checkDownload(asset, got, sha)
    if (problem) throw new Error(problem)
    onState('Nemotron: unpacking', 0.95)
    await unzip(zip, dir)
    const exe = findExe(dir)
    if (!exe) throw new Error(`${asset.name} has no nemo-speech.exe`)
    writeFileSync(join(dir, STAMP), JSON.stringify({ version: NEMO_SPEECH_VERSION, sha256: asset.sha256 }) + '\n')
    log('info', `nemotron: nemo-speech ${NEMO_SPEECH_VERSION} (${flavor}) ready`)
    return exe
  } catch (e) {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
    throw e
  } finally {
    await rm(zip, { force: true }).catch(() => {})
  }
}

/** Why a downloaded archive must not be used, or null when it is the pinned one. */
export function checkDownload(asset: PinnedAsset, size: number, sha256: string): string | null {
  if (size !== asset.size) return `${asset.name}: got ${size} bytes, expected ${asset.size}`
  if (sha256.toLowerCase() !== asset.sha256) return `${asset.name}: SHA-256 does not match the pinned release`
  return null
}

/** Unpacks a zip with the tar.exe of Windows 10 and newer (bsdtar reads zip). */
function unzip(zip: string, dir: string): Promise<void> {
  const tar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
  return new Promise((resolve, reject) => {
    const c = spawn(tar, ['-xf', zip, '-C', dir], { windowsHide: true })
    let err = ''
    c.stderr?.on('data', (b: Buffer) => (err += b.toString()))
    c.on('error', reject)
    c.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`tar exited with ${code}: ${err.slice(0, 300)}`))))
  })
}

/**
 * Turns of an RTTM file: `SPEAKER <file> <channel> <start> <duration> <NA> <NA> <speaker> ...`.
 * Other line types, comments and malformed lines are skipped.
 */
export function parseRttm(text: string): DiarSeg[] {
  const out: DiarSeg[] = []
  for (const raw of text.split(/\r?\n/)) {
    const f = raw.trim().split(/\s+/)
    if (f[0] !== 'SPEAKER' || f.length < 8) continue
    const start = Number(f[3])
    const dur = Number(f[4])
    if (!Number.isFinite(start) || !Number.isFinite(dur) || dur <= 0) continue
    out.push({ start, end: start + dur, speaker: f[7] })
  }
  return out.sort((a, b) => a.start - b.start)
}

/** The model id for Nemotron 3 Diarization from `nemo-speech --json model list`, whatever its shape:
 *  the first object that mentions it, by its repo id, id, name or first alias. Null when absent. */
export function pickNemotronModel(json: unknown): string | null {
  const re = /nemotron[-_ ]?3[-_ ]?diar/i
  const visit = (v: unknown): string | null => {
    if (Array.isArray(v)) {
      for (const x of v) {
        const hit = visit(x)
        if (hit) return hit
      }
      return null
    }
    if (!v || typeof v !== 'object') return null
    const o = v as Record<string, unknown>
    const strings = Object.values(o).flatMap((x) => (typeof x === 'string' ? [x] : Array.isArray(x) ? x.filter((y): y is string => typeof y === 'string') : []))
    if (strings.some((s) => re.test(s))) {
      for (const k of ['repo', 'repo_id', 'id', 'name']) {
        const s = o[k]
        if (typeof s === 'string' && s) return s
      }
      const aliases = o.aliases
      if (Array.isArray(aliases) && typeof aliases[0] === 'string') return aliases[0]
      return strings.find((s) => re.test(s)) ?? null
    }
    for (const x of Object.values(o)) {
      const hit = visit(x)
      if (hit) return hit
    }
    return null
  }
  return visit(json)
}

/** A share 0..1 from a progress line of nemo-speech ("... 42% ..."), or null. */
export function progressOf(line: string): number | null {
  const m = /(\d{1,3}(?:\.\d+)?)\s?%/.exec(line)
  if (!m) return null
  const v = Number(m[1]) / 100
  return v >= 0 && v <= 1 ? v : null
}

/** Without any output for this long, a run is taken as hung and stopped. */
const IDLE_MS = 30 * 60_000

function runExe(
  exe: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  onLine?: (line: string) => void
): Promise<{ stdout: string; tail: string[] }> {
  return new Promise((resolve, reject) => {
    const c = spawn(exe, args, { windowsHide: true, env })
    let stdout = ''
    const tail: string[] = []
    let timer: NodeJS.Timeout
    const arm = (): void => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        c.kill()
        reject(new Error(`nemo-speech gave no output for ${IDLE_MS / 60_000} min`))
      }, IDLE_MS)
    }
    arm()
    c.stdout?.setEncoding('utf8')
    c.stdout?.on('data', (s: string) => {
      arm()
      stdout += s
    })
    c.stderr?.setEncoding('utf8')
    c.stderr?.on('data', (s: string) => {
      arm()
      for (const line of s.split(/[\r\n]+/)) {
        if (!line.trim()) continue
        tail.push(line)
        if (tail.length > 15) tail.shift()
        onLine?.(line)
      }
    })
    c.on('error', (e) => {
      clearTimeout(timer)
      // An unsigned program blocked by Smart App Control or an antivirus fails to start here.
      reject(new Error(`nemo-speech could not start (${e.message}); Windows Smart App Control or an antivirus may block it`))
    })
    c.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve({ stdout, tail })
      else reject(new Error(`nemo-speech exited with code ${code}: ${tail.slice(-3).join(' | ').slice(0, 400)}`))
    })
  })
}

let modelId: string | null = null

/** Diarizes a 16 kHz mono WAV with Nemotron 3 Diarization; the turns as nemo-speech wrote them. */
export async function runNemotronDiarization(
  exe: string,
  wav: string,
  opts: { flavor: NemoFlavor; modelDir: string; onProgress?: (v: number) => void }
): Promise<DiarSeg[]> {
  const env = { ...process.env, NEMO_SPEECH_MODEL_DIR: opts.modelDir }
  if (!modelId) {
    modelId = process.env.CADENCE_NEMOTRON_MODEL ?? null
    if (!modelId) {
      try {
        const { stdout } = await runExe(exe, ['--json', 'model', 'list'], env)
        modelId = pickNemotronModel(JSON.parse(stdout))
      } catch (e) {
        log('warn', 'nemotron: model list failed:', e instanceof Error ? e.message : String(e))
      }
      modelId ??= NEMOTRON_MODEL_FALLBACK
    }
    log('info', `nemotron: diarization model ${modelId}`)
  }
  const out = `${wav}.rttm`
  try {
    const args = [
      'diarize',
      wav,
      '--diar-model',
      modelId,
      '--format',
      'rttm',
      '--output',
      out,
      '--device',
      opts.flavor === 'cuda' ? 'cuda:0' : 'cpu'
    ]
    const started = Date.now()
    await runExe(exe, args, env, (line) => {
      const p = progressOf(line)
      if (p !== null) opts.onProgress?.(p)
    })
    const turns = parseRttm(await readFile(out, 'utf8'))
    log('info', `nemotron: ${turns.length} turns in ${Math.round((Date.now() - started) / 1000)} s`)
    return turns
  } finally {
    await rm(out, { force: true }).catch(() => {})
  }
}

