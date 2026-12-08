import { app } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { rename, rm, statfs } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { createServer } from 'node:net'
import { request as httpRequest } from 'node:http'
import { IPC } from '@shared/ipc'
import type { MlState } from '@shared/types'
import {
  asrModelInfo,
  effectiveChunking,
  effectiveQuant,
  type AsrChunking,
  type AsrModelId,
  type AsrQuant,
  type DiarEngine
} from '@shared/asr-models'
import { versionAtLeast } from '@shared/version'
import { broadcast } from './broadcast'
import { getSettings } from './settings'
import { log } from './logger'
import { mt } from './i18n'
import { OutputTail, joinTail } from './tail'
import { constraintsDigest, judgeVenv, readStamp, writeStamp, type EnvSet, type EnvStamp, type VenvCheck } from './venv-stamp'
import { IdleStop } from './idle-stop'
import { resourcePath } from './resources'
import { pinnedUvProblem } from './uv-pin'
import { ensureNemoSpeech, runNemotronDiarization } from './nemo-speech'

const PYTORCH_INDEX = 'https://download.pytorch.org/whl/cu124'
/** torch 2.8 for pyannote.audio 4 (community-1): the CUDA 12.6 build still has Turing kernels. */
const PYTORCH_INDEX_COMMUNITY1 = 'https://download.pytorch.org/whl/cu126'

let state: MlState = { status: 'idle', message: '', asrResolvedDevice: null, progress: null }

/** One managed Python worker process. ALL of its lifecycle state lives here, and every async step
 *  checks `gen` (bumped on each stop), so a late 'exit' from a killed process — or a start that was
 *  overtaken by a stop — can never clobber the state of its replacement. (Before this, N requests
 *  failing at once each killed the freshly-respawned worker and an old process's exit handler nulled
 *  the new one's state: orphaned python processes, 4 workers at once, "did not become healthy".) */
interface WorkerSlot {
  name: 'ml' | 'onnx' // log prefix
  proc: ChildProcess | null
  baseUrl: string | null // set once the worker answered /health
  ready: Promise<string> | null
  gen: number
  /** Output (stdout + stderr) of the current or last worker process. Kept after it exits, so a
   *  failed request can still be explained. */
  tail: OutputTail | null
  /** Device the current worker's model really runs on ('cuda' | 'cpu' | 'unknown'), as the worker
   *  reported it. null until then, and once the worker stops. */
  device: string | null
  /** The current worker printed "model loaded": a request now runs at once instead of waiting for
   *  the model. false until then, and once the worker stops. */
  modelLoaded: boolean
}

function newSlot(name: WorkerSlot['name']): WorkerSlot {
  return {
    name,
    proc: null,
    baseUrl: null,
    ready: null,
    gen: 0,
    tail: null,
    device: null,
    modelLoaded: false
  }
}

// Diarization (pyannote) runs on the NeMo/torch worker.
const nemoSlot: WorkerSlot = newSlot('ml')
/** The pyannote engine of the current (starting or running) diarization worker. */
let diarSlotEngine: PyannoteEngine | null = null
type PyannoteEngine = Exclude<DiarEngine, 'nemotron'>

// ASR runs on the ONNX worker (Parakeet via onnx-asr, no torch/NeMo) in one of two devices,
// chosen by settings.asrDevice: 'cpu' (lightweight default) or 'gpu' (onnxruntime-gpu, ~7x faster).
type OnnxDevice = 'cpu' | 'gpu'
const onnxSlot: WorkerSlot = newSlot('onnx')

/** What the speech worker is started for: the device, the model, its weights and the chunking (all
 *  from the settings). Another one stops the running worker and starts it again. */
interface OnnxConfig {
  device: OnnxDevice
  /** The model needs the "next" environment (onnx-asr from git). */
  next: boolean
  model: AsrModelId
  quant: AsrQuant
  chunking: AsrChunking
}

function onnxConfig(): OnnxConfig {
  const s = getSettings()
  const device: OnnxDevice = s.asrDevice === 'gpu' ? 'gpu' : 'cpu'
  const info = asrModelInfo(s.asrModel)
  return {
    device,
    next: info.nextEnv,
    model: info.id,
    quant: effectiveQuant(device, s.asrQuant),
    chunking: effectiveChunking(info.id, s.asrChunking)
  }
}

function onnxKey(c: OnnxConfig): string {
  return `${c.device}/${c.model}/${c.quant}/${c.chunking}`
}

let onnxRunningKey: string | null = null // config of the current (starting or running) onnx worker

/** The diarization worker is stopped after this long without a request: pyannote on torch keeps its
 *  video memory while idle, and a job that needs it again loads it in well under a minute. */
const DIARIZATION_IDLE_MS = 5 * 60_000

/** How long the speech recognition worker may stay idle before it is stopped; null keeps it running
 *  (a dictation then starts at once). */
function asrIdleMs(): number | null {
  const min = getSettings().asrIdleUnloadMin
  return typeof min === 'number' && min > 0 ? min * 60_000 : null
}

/** The idle time of the speech worker changed in the settings: count it from now. */
export function asrIdleChanged(): void {
  if (onnxSlot.proc) onnxIdle.arm()
  else onnxIdle.cancel()
}

/** Stops a worker that had no request for its idle time (see IdleStop). */
function stopIdleSlot(slot: WorkerSlot, idleMs: number | null): void {
  if (!slot.proc) return
  log('info', `${slot.name} worker stopped after ${Math.round((idleMs ?? 0) / 60_000)} min without a request, its memory is free again`)
  stopSlot(slot)
}

const nemoIdle = new IdleStop(
  () => stopIdleSlot(nemoSlot, DIARIZATION_IDLE_MS),
  () => DIARIZATION_IDLE_MS
)
const onnxIdle = new IdleStop(() => stopIdleSlot(onnxSlot, asrIdleMs()), asrIdleMs)

function idleOf(slot: WorkerSlot): IdleStop {
  return slot === onnxSlot ? onnxIdle : nemoIdle
}

/** Speaker detection holds the GPU (holdAsrGpu): the speech worker starts only for a request. */
let asrHeld = false

/** A start of the speech worker refused while speaker detection holds the GPU. */
class AsrPaused extends Error {
  constructor() {
    super('the speech worker is paused while speakers are detected')
    this.name = 'AsrPaused'
  }
}

/** Thrown inside a start that a stop overtook — the caller transparently joins the fresh start. */
class Superseded extends Error {}

/** Processes we killed on purpose — their exit is expected and must not be logged as a crash. */
const intentionalKills = new WeakSet<ChildProcess>()

function setState(patch: Partial<MlState>): void {
  state = { ...state, ...patch }
  broadcast(IPC.mlStatusEvent, state)
}

export function getMlState(): MlState {
  return state
}

function mlSrcDir(): string {
  return app.isPackaged ? join(process.resourcesPath, 'ml') : join(app.getAppPath(), 'ml')
}

function workerScript(): string {
  return join(mlSrcDir(), 'worker.py')
}

function onnxWorkerScript(): string {
  return join(mlSrcDir(), 'onnx_worker.py')
}


function requirementsFile(): string {
  return join(mlSrcDir(), 'requirements.txt')
}

/** The constraints file that pins every package of an environment (shipped in resources/ml). */
function constraintsFile(set: EnvSet): string {
  return join(mlSrcDir(), `constraints-${set}.txt`)
}

/** The stamp an environment built from the current constraints file carries (see venv-stamp.ts). */
function expectedStamp(set: EnvSet): EnvStamp {
  return { set, digest: constraintsDigest(readFileSync(constraintsFile(set), 'utf8')), app: app.getVersion() }
}

/** venv python, in priority order:
 *  1) explicit override from settings
 *  2) in-tree dev venv (npm run dev)
 *  3) the conventional project venv under Documents (reuses a prepared env)
 *  4) the writable user-data venv (created by setup)
 *  2 and 3 are for development only: in an installed app a folder that happens to be there (the
 *  developer's own checkout, on the developer's PC) must not replace the environment unnoticed. */
function venvPythonCandidates(): string[] {
  const override = getSettings().mlPythonPath
  const dev = app.isPackaged
    ? []
    : [
        join(mlSrcDir(), '.venv', 'Scripts', 'python.exe'),
        join(app.getPath('documents'), 'AiProgramming', 'Transcriber', 'ml', '.venv', 'Scripts', 'python.exe')
      ]
  return [...(override ? [override] : []), ...dev, join(app.getPath('userData'), 'ml-venv', 'Scripts', 'python.exe')]
}

export function findVenvPython(): string | null {
  return venvPythonCandidates().find((p) => existsSync(p)) ?? null
}

function userVenvDir(): string {
  return join(app.getPath('userData'), 'ml-venv')
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const p = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => resolve(p))
    })
  })
}

/** Output lines kept by run(); the error message carries the last few of them. */
const RUN_TAIL_LINES = 15

/** Short name of a command for messages: "uv venv", "uv.exe pip". */
function commandLabel(cmd: string, args: string[]): string {
  const first = args[0]
  const sub = first && !first.startsWith('-') ? ` ${/[\\/]/.test(first) ? basename(first) : first}` : ''
  return `${basename(cmd)}${sub}`
}

/** Run a command (env setup: uv, the uv installer), passing each output line to
 *  `onLine`. A non-zero exit or a spawn error rejects with an Error that names the exit code and
 *  ends with the last output lines (capped, so it stays readable where the UI shows it); the fuller
 *  tail is written to main.log once, as a warning: some callers recover (the
 *  TTS venv upgrade), and those that can't log the failure as an error themselves. */
function run(
  cmd: string,
  args: string[],
  onLine: (line: string) => void,
  env?: NodeJS.ProcessEnv
): Promise<void> {
  return new Promise((resolve, reject) => {
    const label = commandLabel(cmd, args)
    const tail = new OutputTail({ maxLines: RUN_TAIL_LINES })
    let settled = false
    const fail = (what: string): void => {
      if (settled) return
      settled = true
      log('warn', `command failed: ${what}; last output:`, joinTail(tail.last()) || '(none)')
      const short = joinTail(tail.last(5), 500)
      reject(new Error(short ? `${what}: ${short}` : what))
    }
    let child: ChildProcess
    try {
      child = spawn(cmd, args, { windowsHide: true, ...(env ? { env } : {}) })
    } catch (e) {
      fail(`${label} could not start (${e instanceof Error ? e.message : String(e)})`)
      return
    }
    const feed =
      (stream: string) =>
      (chunk: string): void => {
        for (const l of tail.write(chunk, stream)) onLine(l)
      }
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', feed('out'))
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', feed('err'))
    child.on('error', (err) => fail(`${label} could not start (${err.message})`))
    child.on('close', (code) => {
      for (const l of tail.end()) onLine(l)
      if (code !== 0) return fail(`${label} exited with code ${code}`)
      if (!settled) {
        settled = true
        resolve()
      }
    })
  })
}

let uvCmd: string | null = null

function canRun(cmd: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const c = spawn(cmd, ['--version'], { windowsHide: true })
      c.on('error', () => resolve(false))
      c.on('close', (code) => resolve(code === 0))
    } catch {
      resolve(false)
    }
  })
}

let uvPromise: Promise<string> | null = null

/** Returns the `uv` command that builds the Python engines. An installed build uses the uv shipped
 *  with it (resources/uv.exe), checked against its pinned SHA-256 first: no installer script is
 *  downloaded and run. A development run uses the uv of the machine. One search at a time. */
function ensureUv(_silent = false): Promise<string> {
  if (uvCmd) return Promise.resolve(uvCmd)
  if (!uvPromise) {
    uvPromise = findUv()
    uvPromise.catch(() => {
      uvPromise = null
    })
  }
  return uvPromise
}

async function findUv(): Promise<string> {
  if (app.isPackaged) {
    const bundled = resourcePath('uv.exe')
    const problem = await pinnedUvProblem(bundled)
    if (problem) {
      log('error', `ml: ${problem}: ${bundled}`)
      throw new Error(problem)
    }
    return (uvCmd = bundled)
  }
  if (await canRun('uv')) return (uvCmd = 'uv')
  const local = join(app.getPath('home'), '.local', 'bin', 'uv.exe')
  if (existsSync(local)) return (uvCmd = local)
  throw new Error('uv not found: a development run needs uv installed (https://docs.astral.sh/uv/)')
}

function ttsVenvDir(): string {
  return join(app.getPath('userData'), 'tts-venv')
}

function canImport(py: string, moduleName: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const c = spawn(py, ['-c', `import ${moduleName}`], { windowsHide: true })
      c.on('error', () => resolve(false))
      c.on('close', (code) => resolve(code === 0))
    } catch {
      resolve(false)
    }
  })
}

/** Runs `code` in the interpreter: exit 0 is 'ok', exit 3 'broken' (the code found what it needs
 *  missing), anything else 'unknown' (Python did not start, an antivirus held a file, a timeout).
 *  'unknown' is tried once more after a moment, since it never leads to a rebuild (judgeVenv). */
async function checkPython(py: string, code: string): Promise<VenvCheck> {
  const once = (): Promise<VenvCheck> =>
    new Promise((resolve) => {
      try {
        const c = spawn(py, ['-c', code], { windowsHide: true })
        const timer = setTimeout(() => {
          c.kill()
          resolve('unknown')
        }, 60_000)
        c.on('error', () => {
          clearTimeout(timer)
          resolve('unknown')
        })
        c.on('close', (exit) => {
          clearTimeout(timer)
          resolve(exit === 0 ? 'ok' : exit === 3 ? 'broken' : 'unknown')
        })
      } catch {
        resolve('unknown')
      }
    })
  const first = await once()
  if (first !== 'unknown') return first
  await new Promise((r) => setTimeout(r, 1500))
  return once()
}

/** The speech recognition environment imports onnx_asr (exit 3 when it cannot: a module is gone). */
const ONNX_CHECK = ['import sys', 'try:', '    import onnx_asr', 'except ImportError:', '    sys.exit(3)'].join('\n')

/** The diarization environment has torch, pyannote.audio 3.x and a huggingface_hub below 1.0
 *  (pyannote 3 passes `use_auth_token`, which 1.0 removed). Read from the package metadata:
 *  importing torch would take seconds. */
const DIARIZATION_CHECK = [
  'import sys, importlib.metadata as m',
  'def v(d):',
  '    try:',
  '        return m.version(d)',
  '    except m.PackageNotFoundError:',
  '        return None',
  "t, p, h = v('torch'), v('pyannote.audio'), v('huggingface_hub')",
  "ok = t and p and p.startswith('3.') and h and int(h.split('.')[0]) < 1",
  'sys.exit(0 if ok else 3)'
].join('\n')

/** Environments whose build failed in this run: not built again until the app restarts (a fault
 *  outside the environment, such as a missing system library, would rebuild it at every request). */
const buildFailed = new Map<EnvSet, string>()

/** Runs a build of environment `set`, at most one failed build per run (buildFailed). */
async function buildOnce<T>(set: EnvSet, build: () => Promise<T>): Promise<T> {
  const failed = buildFailed.get(set)
  if (failed) throw new Error(failed)
  try {
    return await build()
  } catch (e) {
    buildFailed.set(set, e instanceof Error ? e.message : String(e))
    throw e
  }
}

/** An environment made by an older version (no stamp) that is broken is moved aside, as
 *  <name>.old-<time>, instead of being cleared: it was the user's working install, so nothing of it
 *  is deleted. */
async function setAsideLegacy(venv: string): Promise<void> {
  if (!existsSync(join(venv, 'Scripts', 'python.exe')) || readStamp(venv)) return
  const aside = `${venv}.old-${Date.now()}`
  await rename(venv, aside)
  log('warn', `ml: ${basename(venv)} from an older version is broken, moved aside as ${basename(aside)}`)
}

/** Installed version of a Python distribution in that interpreter, or null if it is missing or the
 *  interpreter can't run. */
function pkgVersion(py: string, dist: string): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      const code = `import importlib.metadata as m; print(m.version(${JSON.stringify(dist)}))`
      const c = spawn(py, ['-c', code], { windowsHide: true })
      let out = ''
      c.stdout?.on('data', (b: Buffer) => (out += b.toString()))
      c.on('error', () => resolve(null))
      c.on('close', (exit) => resolve(exit === 0 ? out.trim() || null : null))
    } catch {
      resolve(null)
    }
  })
}

/** edge-tts the app needs. 7.2.x is rejected by Microsoft with HTTP 403 since October 2026 (a new
 *  mandatory token); 7.4.2 is verified to synthesize again. Keep ml/requirements.txt in step. */
export const EDGE_TTS_VERSION = '7.4.2'

let ttsPyPromise: Promise<string> | null = null

/** A Python interpreter that has a recent enough `edge-tts`, for read-aloud. Reuses the full ML
 *  venv when its edge-tts is new enough (never modifies it); otherwise uses a tiny dedicated venv
 *  (no torch/NeMo), upgrading an existing one in place: checking only `import edge_tts` let old
 *  venvs keep the 7.2.8 that now gets HTTP 403. The in-flight promise is cached so the startup
 *  prewarm and a concurrent hotkey press can't both create/install the venv at once. */
export function ensureTtsPython(): Promise<string> {
  if (ttsPyPromise) return ttsPyPromise
  ttsPyPromise = (async () => {
    // Recent enough by its metadata AND actually importable (an interrupted install can leave the
    // metadata of edge-tts while one of its dependencies is missing).
    const fresh = async (py: string): Promise<boolean> => {
      const v = await pkgVersion(py, 'edge-tts')
      return v !== null && versionAtLeast(v, EDGE_TTS_VERSION) && (await canImport(py, 'edge_tts'))
    }
    const heavy = findVenvPython()
    if (heavy && (await fresh(heavy))) return heavy
    const venv = ttsVenvDir()
    const py = join(venv, 'Scripts', 'python.exe')
    if (existsSync(py) && (await fresh(py))) return py
    const spec = `edge-tts==${EDGE_TTS_VERSION}`
    const tail: string[] = []
    const keep = (l: string): void => {
      tail.push(l)
      if (tail.length > 8) tail.shift()
    }
    let upgraded = false
    try {
      // Inside the try, so a uv that can't be installed is logged too: the startup prewarm
      // swallows the error.
      const uv = await ensureUv(true) // silent: don't touch the heavy ML banner
      if (existsSync(py)) {
        const before = await pkgVersion(py, 'edge-tts')
        log('info', `tts: upgrading edge-tts ${before ?? '(missing)'} -> ${EDGE_TTS_VERSION}`)
        try {
          await run(uv, ['pip', 'install', '--python', py, spec], keep)
          upgraded = await fresh(py)
        } catch (e) {
          log('warn', 'tts: in-place upgrade failed, recreating tts-venv:', e instanceof Error ? e.message : String(e), tail.join(' | '))
        }
      }
      if (!upgraded) {
        // --clear also covers a folder left without python.exe (an interrupted recreate, or an
        // antivirus quarantine): plain `uv venv` refuses any existing non-empty folder.
        try {
          await run(uv, ['venv', '--clear', '--python', '3.12', venv], keep)
        } catch (e) {
          // A leftover uv does not recognise as a venv. The folder is ours alone: remove it, retry.
          log('warn', 'tts: uv venv --clear failed, removing tts-venv and retrying:', e instanceof Error ? e.message : String(e))
          await rm(venv, { recursive: true, force: true })
          await run(uv, ['venv', '--python', '3.12', venv], keep)
        }
        await run(uv, ['pip', 'install', '--python', py, spec], keep)
      }
    } catch (e) {
      log('error', 'tts: preparing edge-tts failed:', e instanceof Error ? e.message : String(e), tail.join(' | '))
      throw e
    }
    log('info', `tts: edge-tts ${EDGE_TTS_VERSION} ready in ${venv}`)
    return py
  })()
  // On failure, clear the cache so a later call can retry (e.g. transient network error).
  ttsPyPromise.catch(() => {
    ttsPyPromise = null
  })
  return ttsPyPromise
}

function onnxVenvDir(device: OnnxDevice, next = false): string {
  // Two separate venvs so the CPU default stays tiny: 'onnx-venv' (CPU onnxruntime, ~1 GB) and
  // 'onnx-gpu-venv' (onnxruntime-gpu + the nvidia CUDA/cuDNN wheels, ~1.8 GB). The "next" ones (onnx-asr
  // from git, for the experimental GigaAM-v4) live apart, so testing it never touches the others.
  if (next) return join(app.getPath('userData'), device === 'gpu' ? 'onnx-next-gpu-venv' : 'onnx-next-venv')
  return join(app.getPath('userData'), device === 'gpu' ? 'onnx-gpu-venv' : 'onnx-venv')
}

// CUDA 12 + cuDNN 9 wheels onnxruntime-gpu needs. The worker puts their bin dirs on the DLL search
// path at startup. Self-contained (no torch dependency) so a GPU user who never runs diarization
// still gets a working CUDA setup.
const ONNX_GPU_CUDA_PKGS = [
  'nvidia-cublas-cu12',
  'nvidia-cudnn-cu12',
  'nvidia-cuda-runtime-cu12',
  'nvidia-cufft-cu12',
  'nvidia-curand-cu12',
  'nvidia-cusparse-cu12',
  'nvidia-cuda-nvrtc-cu12'
]

const onnxPyPromise: Partial<Record<string, Promise<string>>> = {}

function onnxSet(device: OnnxDevice, next = false): EnvSet {
  if (next) return device === 'gpu' ? 'onnx-gpu-next' : 'onnx-cpu-next'
  return device === 'gpu' ? 'onnx-gpu' : 'onnx-cpu'
}

/** onnx-asr of the "next" environments comes from a source archive of its git commit, which has no
 *  git metadata to read its version from (setuptools-scm): the install names it. */
const NEXT_ENV_BUILD = { SETUPTOOLS_SCM_PRETEND_VERSION: '0.12.1.dev0' }

/** What to do with the speech recognition environment of a device (see judgeVenv). One without a
 *  stamp (made by an older version) that imports onnx_asr is kept as it is. */
function judgeOnnxVenv(device: OnnxDevice, next = false): Promise<'ready' | 'legacy' | 'rebuild'> {
  const venv = onnxVenvDir(device, next)
  const py = join(venv, 'Scripts', 'python.exe')
  return judgeVenv({
    hasPython: existsSync(py),
    stamp: readStamp(venv),
    expected: expectedStamp(onnxSet(device, next)),
    works: () => checkPython(py, ONNX_CHECK)
  })
}

/** A fresh, empty venv in `dir`. --clear replaces what is there (a venv cut short, one for other
 *  versions); a folder uv does not take as a venv is ours alone, so it is removed and made again. */
async function freshVenv(uv: string, dir: string, onLine: (line: string) => void): Promise<void> {
  try {
    await run(uv, ['venv', '--clear', '--python', '3.12', dir], onLine)
  } catch (e) {
    log('warn', `ml: uv venv --clear failed for ${basename(dir)}, removing it and retrying:`, e instanceof Error ? e.message : String(e))
    await rm(dir, { recursive: true, force: true })
    await run(uv, ['venv', '--python', '3.12', dir], onLine)
  }
}

/** A Python interpreter with `onnx-asr` (+ fastapi/uvicorn) for the ONNX ASR worker. For 'gpu' it
 *  also installs onnxruntime-gpu + the nvidia CUDA wheels. Every version comes from the device's
 *  constraints file; an environment that is missing, cut short or built for another file is rebuilt,
 *  and one made by an older version that works is kept (judgeOnnxVenv). Promise is cached per device
 *  (reset on failure) so concurrent calls share one build. */
function ensureOnnxPython(device: OnnxDevice, next = false): Promise<string> {
  const key = onnxSet(device, next)
  const cached = onnxPyPromise[key]
  if (cached) return cached
  const p = (async () => {
    const venv = onnxVenvDir(device, next)
    const py = join(venv, 'Scripts', 'python.exe')
    const verdict = await judgeOnnxVenv(device, next)
    if (verdict !== 'rebuild') return py
    return buildOnce(key, () => buildOnnxVenv(device, venv, py, next))
  })()
  onnxPyPromise[key] = p
  p.catch(() => {
    delete onnxPyPromise[key]
  })
  return p
}

async function buildOnnxVenv(device: OnnxDevice, venv: string, py: string, next: boolean): Promise<string> {
  {
    const set = onnxSet(device, next)
    const expected = expectedStamp(set)
    await setAsideLegacy(venv)
    log('info', `ml: building the ${set} environment (${existsSync(py) ? 'cut short or for other versions' : 'none yet'})`)
    const uv = await ensureUv()
    setState({ status: 'setup', message: mt('ml.creatingEnv'), progress: 0.1 })
    await freshVenv(uv, venv, () => {})
    setState({ message: mt('ml.installDeps'), progress: 0.4 })
    const pkgs =
      device === 'gpu'
        ? ['onnx-asr[gpu,hub]', ...ONNX_GPU_CUDA_PKGS, 'fastapi', 'uvicorn']
        : ['onnx-asr[cpu,hub]', 'fastapi', 'uvicorn']
    await run(
      uv,
      ['pip', 'install', '--python', py, '-c', constraintsFile(set), ...pkgs],
      (l) => setState({ message: l.slice(0, 120) }),
      next ? { ...process.env, ...NEXT_ENV_BUILD } : undefined
    )
    if ((await checkPython(py, ONNX_CHECK)) !== 'ok') throw new Error(`the ${set} environment was installed but cannot import onnx_asr`)
    writeStamp(venv, expected)
    log('info', `ml: ${set} environment ready (constraints ${expected.digest})`)
    setState({ message: mt('ml.envReady'), progress: 0.95 })
    return py
  }
}

/** Abort setup early with a clear message if the disk is too small for the ~8 GB ML stack. */
async function assertEnoughDisk(): Promise<void> {
  let freeGb = Infinity
  try {
    const st = await statfs(app.getPath('userData'))
    freeGb = (st.bavail * st.bsize) / 1e9
  } catch {
    /* statfs unavailable — skip the check rather than block setup */
  }
  if (freeGb < 6) throw new Error(mt('ml.lowDisk'))
}

/** The experimental community-1 environment: pyannote.audio 4 needs torch 2.8 and huggingface_hub
 *  1.x or newer, so it cannot share ml-venv with pyannote 3.1. */
const COMMUNITY1_CHECK = DIARIZATION_CHECK.replace(
  "ok = t and p and p.startswith('3.') and h and int(h.split('.')[0]) < 1",
  "ok = t and p and p.startswith('4.') and h"
)

function community1VenvDir(): string {
  return join(app.getPath('userData'), 'diar-community1-venv')
}

/** The Python of the community-1 environment, built (or rebuilt) when missing, cut short or for
 *  other versions. */
async function ensureCommunity1Python(): Promise<string> {
  const venv = community1VenvDir()
  const py = join(venv, 'Scripts', 'python.exe')
  const verdict = await judgeVenv({
    hasPython: existsSync(py),
    stamp: readStamp(venv),
    expected: expectedStamp('diarization-community1'),
    works: () => checkPython(py, COMMUNITY1_CHECK)
  })
  if (verdict !== 'rebuild') return py
  return buildOnce('diarization-community1', async () => {
    await assertEnoughDisk()
    const expected = expectedStamp('diarization-community1')
    log('info', 'ml: building the community-1 diarization environment')
    const uv = await ensureUv()
    setState({ status: 'setup', message: mt('ml.creatingEnv'), progress: 0.05 })
    await freshVenv(uv, venv, (l) => setState({ message: l }))
    const indexes = [
      '-c',
      constraintsFile('diarization-community1'),
      '--index-url',
      PYTORCH_INDEX_COMMUNITY1,
      '--extra-index-url',
      'https://pypi.org/simple',
      '--index-strategy',
      'unsafe-best-match'
    ]
    setState({ message: mt('ml.installTorch'), progress: 0.2 })
    await run(uv, ['pip', 'install', '--python', py, 'torch==2.8.0', 'torchaudio==2.8.0', ...indexes], (l) =>
      setState({ message: l.slice(0, 120) })
    )
    setState({ message: mt('ml.installDeps'), progress: 0.6 })
    await run(uv, ['pip', 'install', '--python', py, '-r', join(mlSrcDir(), 'requirements-community1.txt'), ...indexes], (l) =>
      setState({ message: l.slice(0, 120) })
    )
    if ((await checkPython(py, COMMUNITY1_CHECK)) !== 'ok') throw new Error('the community-1 environment was installed but misses torch or pyannote.audio 4')
    writeStamp(venv, expected)
    log('info', `ml: community-1 diarization environment ready (constraints ${expected.digest})`)
    setState({ message: mt('ml.envReady'), progress: 0.95 })
    return py
  })
}

/** The diarization environment the app builds (ml-venv in userData). */
function userVenvPython(): string {
  return join(userVenvDir(), 'Scripts', 'python.exe')
}

/** The Python of the diarization environment in userData, built (or rebuilt) when it is missing,
 *  cut short or for other versions. One made by an older version that works is kept. */
async function ensureDiarizationPython(): Promise<string> {
  const venv = userVenvDir()
  const py = userVenvPython()
  const verdict = await judgeVenv({
    hasPython: existsSync(py),
    stamp: readStamp(venv),
    expected: expectedStamp('diarization'),
    works: () => checkPython(py, DIARIZATION_CHECK)
  })
  if (verdict !== 'rebuild') return py
  return buildOnce('diarization', async () => {
    await setAsideLegacy(venv)
    return runSetup()
  })
}

async function runSetup(): Promise<string> {
  await assertEnoughDisk()
  const expected = expectedStamp('diarization')
  log('info', 'ml: building the diarization environment')
  const uv = await ensureUv()
  setState({ status: 'setup', message: mt('ml.creatingEnv'), progress: 0.05 })
  const venv = userVenvDir()
  const python = userVenvPython()
  // torch comes from the PyTorch index (the CUDA 12.4 build), the rest from PyPI; the constraints
  // file pins every version of both.
  const indexes = [
    '-c',
    constraintsFile('diarization'),
    '--index-url',
    PYTORCH_INDEX,
    '--extra-index-url',
    'https://pypi.org/simple',
    '--index-strategy',
    'unsafe-best-match'
  ]

  // 1) venv
  await freshVenv(uv, venv, (l) => setState({ message: l }))

  // 2) torch (CUDA)
  setState({ message: mt('ml.installTorch'), progress: 0.2 })
  await run(uv, ['pip', 'install', '--python', python, 'torch==2.6.0', 'torchaudio==2.6.0', ...indexes], (l) =>
    setState({ message: l.slice(0, 120) })
  )

  // 3) the rest (pyannote, fastapi, numpy<2, …)
  setState({ message: mt('ml.installDeps'), progress: 0.6 })
  await run(uv, ['pip', 'install', '--python', python, '-r', requirementsFile(), ...indexes], (l) =>
    setState({ message: l.slice(0, 120) })
  )
  if ((await checkPython(python, DIARIZATION_CHECK)) !== 'ok') throw new Error('the diarization environment was installed but misses torch or pyannote.audio 3')
  writeStamp(venv, expected)
  log('info', `ml: diarization environment ready (constraints ${expected.digest})`)

  setState({ message: mt('ml.envReady'), progress: 0.95 })
  return python
}

/** The part of a worker's /health reply the app reads. `device` is the device the model really
 *  runs on; the ONNX worker reports null for it while a GPU start is still loading the model. */
interface WorkerHealth {
  device?: string | null
  device_requested?: string
}

/** Poll /health until the worker answers. Returns its reply, or null if `shouldAbort` stopped it. */
async function waitForHealth(
  baseUrl: string,
  shouldAbort: () => boolean,
  timeoutMs = 120_000
): Promise<WorkerHealth | null> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    // Stop polling the moment the process is gone (crashed, or killed by a stop) instead of
    // hammering a dead port for the full timeout.
    if (shouldAbort()) return null
    try {
      const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(3000) })
      if (res.ok) return (await res.json()) as WorkerHealth
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
  throw new Error('ML worker did not become healthy in time')
}

/** Forget the slot's device (its worker stopped or is being replaced). For the ASR worker this
 *  also clears the device the UI shows. */
function clearSlotDevice(slot: WorkerSlot): void {
  slot.device = null
  slot.modelLoaded = false // same moments: a new, stopped or replaced worker has no model yet
  if (slot === onnxSlot && state.asrResolvedDevice !== null) setState({ asrResolvedDevice: null })
}

/** The current worker reported the device its model runs on. `requested` is what it was started
 *  with (ASR worker only). A GPU request that ended up elsewhere is logged as a warning with the
 *  worker's recent output, which carries onnxruntime's reason. */
function resolveSlotDevice(
  slot: WorkerSlot,
  device: string,
  requested: 'cuda' | 'cpu' | undefined
): void {
  if (slot.device === device) return
  slot.device = device
  if (slot === onnxSlot) {
    setState({ asrResolvedDevice: device === 'cuda' || device === 'cpu' ? device : null })
  }
  if (requested === 'cuda' && device !== 'cuda') {
    log(
      'warn',
      `${slot.name} worker: GPU was requested but the model runs on ${device}; recent output:`,
      joinTail(slot.tail?.last(15) ?? []) || '(none)'
    )
  } else {
    log('info', `${slot.name} worker runs on ${device}${requested ? ` (requested ${requested})` : ''}`)
  }
}

/** Kill the slot's worker (if any) and invalidate any start in flight. `intentional` = a deliberate
 *  stop (quit / device switch), whose exit is not logged as a crash. */
function stopSlot(slot: WorkerSlot, intentional = true): void {
  slot.gen++
  const p = slot.proc
  slot.proc = null
  slot.baseUrl = null
  slot.ready = null
  clearSlotDevice(slot)
  idleOf(slot).cancel()
  if (slot === onnxSlot) onnxRunningKey = null
  if (slot === nemoSlot) diarSlotEngine = null
  if (p && p.exitCode === null) {
    if (intentional) intentionalKills.add(p)
    p.kill()
  }
}

/** Crash recovery: restart only if the worker that just failed is still the current one. When
 *  several requests fail at once, the first one restarts the worker and the rest join that restart
 *  (instead of each killing the previous one's fresh worker). Not "intentional": the dying worker's
 *  exit code + output tail still go to main.log. */
function stopSlotIfCurrent(slot: WorkerSlot, baseUrl: string): void {
  if (slot.baseUrl === baseUrl) stopSlot(slot, false)
}

/** Output lines kept per worker, stdout and stderr together. */
const WORKER_TAIL_LINES = 40
/** Per-chunk progress of the ONNX worker: consecutive ones collapse into the latest in the tail. */
const PROGRESS_LINE = /^\[transcribe\] (chunk \d+\/\d+|window \d+ at \d+ s)$/
/** Worker stdout lines written to main.log as they arrive: startup, model load with the resolved
 *  device, the CUDA fallback, load failures. Per-chunk progress and everything else stays in the
 *  tail. (Neither worker prints recognized text.) */
const NOTABLE_LINE = /^\[(onnx-worker|diar)\]/
const MODEL_LOADED = /\bmodel loaded, device=([a-z]+)/

/** Spawn a worker into `slot` (for start generation `gen`) and wait until it answers /health.
 *  `requested` = the device the ASR worker is started for (undefined for the diarization worker). */
async function spawnInSlot(
  slot: WorkerSlot,
  gen: number,
  python: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  requested?: 'cuda' | 'cpu'
): Promise<string> {
  const port = await getFreePort()
  if (gen !== slot.gen) throw new Superseded()
  const baseUrl = `http://127.0.0.1:${port}`
  setState({ status: 'starting', message: mt('ml.startingEngine'), progress: null })

  const child = spawn(python, [...args, '--port', String(port)], { windowsHide: true, env })
  slot.proc = child
  clearSlotDevice(slot) // a new process: its device is unknown until it reports it
  // One tail for stdout + stderr, written to main.log when the worker fails or exits (console
  // output is lost in a packaged build).
  const tail = new OutputTail({ maxLines: WORKER_TAIL_LINES, collapse: PROGRESS_LINE })
  slot.tail = tail
  child.stdout?.setEncoding('utf8')
  child.stdout?.on('data', (chunk: string) => {
    for (const line of tail.write(chunk, 'out')) {
      console.log(`[${slot.name}]`, line)
      if (!NOTABLE_LINE.test(line)) continue
      log(/fail|unavailable|error/i.test(line) ? 'warn' : 'info', `${slot.name} worker: ${line}`)
      const m = MODEL_LOADED.exec(line)
      if (m && slot.proc === child) {
        slot.modelLoaded = true
        resolveSlotDevice(slot, m[1], requested)
      }
    }
  })
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', (chunk: string) => {
    for (const line of tail.write(chunk, 'err')) console.log(`[${slot.name}:err]`, line)
  })
  let exitCode: number | null | undefined // undefined = still running
  let spawnError: string | null = null // set when the process never started
  child.on('error', (err) => {
    // spawn failure (e.g. python.exe missing): 'exit' may never fire — treat it as an exit.
    if (exitCode === undefined) exitCode = null
    if (child.pid === undefined) spawnError = err.message
    log('error', `${slot.name} worker spawn error:`, err.message)
    if (slot.proc === child) {
      slot.proc = null
      slot.baseUrl = null
      slot.ready = null
      clearSlotDevice(slot)
    }
  })
  // A crash is logged with the worker's last output. 'close' fires once the output pipes are
  // drained, so the tail is complete then; the timer covers a 'close' that never comes.
  let exitLogged = false
  const logExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (exitLogged) return
    exitLogged = true
    tail.end()
    // Not for a deliberate stop, nor for a process that never started: Node still sends 'close'
    // then, with the spawn error's code (-4058 for a missing exe), and the 'error' handler has
    // already logged that error.
    if (intentionalKills.has(child) || child.pid === undefined) return
    log(
      'warn',
      `${slot.name} worker exited (code ${code}${signal ? `, ${signal}` : ''}); last output:`,
      joinTail(tail.last(10)) || '(none)'
    )
  }
  child.on('close', (code, signal) => logExit(code, signal))
  child.on('exit', (code, signal) => {
    exitCode = code
    setTimeout(() => logExit(code, signal), 3000).unref()
    // Only the CURRENT worker's exit may reset the slot — never a replaced one's.
    if (slot.proc !== child) return
    slot.proc = null
    slot.baseUrl = null
    slot.ready = null
    clearSlotDevice(slot)
    idleOf(slot).cancel() // a stop pending for the process that died must not hit the next one
    if (slot === onnxSlot) onnxRunningKey = null
    if (slot === nemoSlot) diarSlotEngine = null
    if (state.status === 'ready') setState({ status: 'idle', message: mt('ml.engineStopped') })
  })

  let health: WorkerHealth | null
  try {
    health = await waitForHealth(baseUrl, () => exitCode !== undefined || gen !== slot.gen)
  } catch (e) {
    // Never became healthy: don't leave it running, and release the slot only if it's still ours.
    log(
      'error',
      `${slot.name} worker did not answer /health in time; last output:`,
      joinTail(tail.last(10)) || '(none)'
    )
    if (exitCode === undefined) {
      intentionalKills.add(child)
      child.kill()
    }
    if (slot.proc === child) {
      slot.proc = null
      slot.baseUrl = null
      // Its 'exit' handler returns early now (slot.proc is no longer this child), so forget a
      // device it reported while loading here: the GPU-on-CPU banner must not outlive the worker.
      clearSlotDevice(slot)
    }
    throw e
  }
  if (gen !== slot.gen) throw new Superseded()
  if (exitCode !== undefined) {
    if (spawnError) throw new Error(`ML worker could not start: ${spawnError}`)
    const last = joinTail(tail.last(3), 500)
    throw new Error(`ML worker exited during startup (code ${exitCode})${last ? `: ${last}` : ''}`)
  }
  slot.baseUrl = baseUrl
  // /health names the device only once it is known: a GPU start reports null until the model has
  // loaded, and the worker's 'model loaded, device=' line sets it then. (Reading it from the first
  // reply showed "cuda" before CUDA had even been tried.)
  if (health?.device && slot.proc === child) resolveSlotDevice(slot, health.device, requested)
  setState({ status: 'ready', message: mt('ml.engineReady'), progress: null })
  log(
    'info',
    `${slot.name} worker ready`,
    baseUrl,
    `device=${slot.device ?? `pending${requested ? ` (requested ${requested})` : ''}`}`
  )
  return baseUrl
}

/** Shared start/join logic for a slot. `start(gen)` builds the env (if needed) and spawns. */
function ensureSlot(
  slot: WorkerSlot,
  start: (gen: number) => Promise<string>,
  rejoin: () => Promise<string>
): Promise<string> {
  // Never spawn while quitting (a start overtaken by the quit-time stop would otherwise rejoin and
  // launch a fresh, orphaned python process).
  if (shuttingDown) return Promise.reject(new Error('ML engine is shutting down'))
  if (slot.ready) return slot.ready
  const gen = slot.gen
  const self: { p: Promise<string> | null } = { p: null }
  const p: Promise<string> = (async () => {
    try {
      const url = await start(gen)
      // Started without a request (a prewarm): the idle countdown runs from now. Under a request it
      // starts when the request ends.
      idleOf(slot).arm()
      return url
    } catch (e) {
      // A stop overtook this start (crash recovery / device switch) — join the fresh start.
      if (e instanceof Superseded || gen !== slot.gen) return rejoin()
      if (slot.ready === self.p) slot.ready = null
      const message = e instanceof Error ? e.message : String(e)
      setState({ status: 'error', message, progress: null })
      log('error', `${slot.name} engine failed to start:`, message)
      throw e
    }
  })()
  self.p = p
  slot.ready = p
  return p
}

/** The pyannote engine the next diarization request is for (set by diarizeAudio; jobs run one at a
 *  time). */
let wantedDiarEngine: PyannoteEngine = 'pyannote-3.1'

/** Ensure the NeMo/torch (diarization) worker is set up and running for the wanted pyannote engine;
 *  returns its base URL. A worker running for the other engine is stopped first. */
export function ensureReady(): Promise<string> {
  const engine = wantedDiarEngine
  if (nemoSlot.ready && diarSlotEngine && diarSlotEngine !== engine) stopSlot(nemoSlot)
  if (nemoSlot.ready) return nemoSlot.ready
  diarSlotEngine = engine
  return ensureSlot(
    nemoSlot,
    async (gen) => {
      let python: string
      if (engine === 'community-1') {
        python = await ensureCommunity1Python()
      } else {
        // An environment set up by hand (the override, a dev venv) is used as it is; the app's own
        // is checked against its constraints file first.
        const found = findVenvPython()
        python = !found || found === userVenvPython() ? await ensureDiarizationPython() : found
      }
      if (gen !== nemoSlot.gen) throw new Superseded()
      return spawnInSlot(nemoSlot, gen, python, [workerScript(), '--warmup'], {
        ...process.env,
        PYTHONIOENCODING: 'utf-8',
        KMP_DUPLICATE_LIB_OK: 'TRUE',
        ...(engine === 'community-1' ? { PYANNOTE_MODEL: 'pyannote/speaker-diarization-community-1' } : {})
      })
    },
    ensureReady
  )
}

/** Ensure the ONNX ASR worker is set up and running for the device in settings (cpu/gpu); returns
 *  its base URL. If a worker is already running for the other device, it is stopped and respawned. */
export function ensureOnnxReady(): Promise<string> {
  const config = onnxConfig()
  const key = onnxKey(config)
  const { device } = config
  if (onnxSlot.ready && onnxRunningKey && onnxRunningKey !== key) stopSlot(onnxSlot)
  if (onnxSlot.ready) return onnxSlot.ready
  // Video memory is lent to speaker detection: only a request starts the worker now (postStream
  // counts it before it gets here), not a prewarm or a start that a stop overtook.
  if (asrHeld && !onnxIdle.busy) return Promise.reject(new AsrPaused())
  onnxRunningKey = key
  return ensureSlot(
    onnxSlot,
    async (gen) => {
      const python = await ensureOnnxPython(device, config.next)
      if (gen !== onnxSlot.gen) throw new Superseded()
      return spawnInSlot(
        onnxSlot,
        gen,
        python,
        [onnxWorkerScript(), '--device', device, '--warmup'],
        {
          ...process.env,
          PYTHONIOENCODING: 'utf-8',
          // The worker's model, weights and chunking (ml/asr_models.py).
          CADENCE_ASR_MODEL: config.model,
          CADENCE_ASR_QUANT: config.quant,
          CADENCE_ASR_CHUNKING: config.chunking
        },
        device === 'gpu' ? 'cuda' : 'cpu'
      )
    },
    ensureOnnxReady
  )
}

/** True when the speech recognition worker is up and its model is loaded, so a dictation is
 *  recognized at once. false during a cold start (the worker starting or loading its model). */
export function isAsrModelLoaded(): boolean {
  return onnxSlot.modelLoaded && onnxSlot.baseUrl !== null
}

/** Start the speech recognition worker ahead of use (the dictation prewarm at launch), for the
 *  device in settings. Only when its Python environment can be used as it is (judgeOnnxVenv): a
 *  missing, broken or outdated one is left to the first real use, or the prewarm would rebuild it,
 *  a multi-GB download, unasked at launch. Resolves false when it was skipped. */
export async function prewarmOnnx(): Promise<boolean> {
  const { device, next } = onnxConfig()
  if (asrHeld || (await judgeOnnxVenv(device, next)) === 'rebuild') return false
  try {
    await ensureOnnxReady()
  } catch (e) {
    if (e instanceof AsrPaused) return false
    throw e
  }
  return true
}

/** Start the speech recognition worker for a dictation that begins (the recognition request comes
 *  when the key is released): the idle countdown starts again, so the worker is not stopped for
 *  idleness while the user speaks. */
export function warmAsr(): Promise<string> {
  onnxIdle.arm()
  return ensureOnnxReady()
}

/** A dropped connection (vs. an HTTP error or a timeout) — i.e. the worker process died. */
function isWorkerDown(e: unknown): boolean {
  if (!(e instanceof Error)) return false
  if (e.name === 'TimeoutError' || e.name === 'AbortError') return false // genuine timeout, not a crash
  const code =
    (e as { code?: string }).code ?? (e as { cause?: { code?: string } }).cause?.code ?? ''
  if (/^UND_ERR_.*TIMEOUT$/.test(code)) return false // a client-side timeout is not a crash
  return /ECONNREFUSED|ECONNRESET|EPIPE|socket hang up|aborted|other side closed/i.test(
    `${e.message} ${code}`
  )
}

interface WorkerEngine {
  slot: WorkerSlot
  ensure: () => Promise<string>
  idle: IdleStop
}
const nemoEngine: WorkerEngine = { slot: nemoSlot, ensure: ensureReady, idle: nemoIdle }
const onnxEngine: WorkerEngine = { slot: onnxSlot, ensure: ensureOnnxReady, idle: onnxIdle }

/** The worker went silent: no stream data for the whole idle window. */
function idleTimeoutError(path: string, idleMs: number): Error {
  const e = new Error(
    `ML worker stopped responding on ${path} (no progress for ${Math.round(idleMs / 60_000)} min)`
  )
  e.name = 'TimeoutError' // not a crash → isWorkerDown() won't retry it
  return e
}

/**
 * POST to a worker that streams NDJSON progress while it works:
 *   {"type":"progress","value":0..1}  (repeated)
 *   {"type":"result","data":<T>}      (final)
 *   {"type":"error","message":"..."}  (on failure)
 *   {"type":"ping"}                   (heartbeat while the worker is busy but has no % to report)
 * so the UI can show a real percentage. The timeout is an IDLE timeout (no data for `idleMs`), not a
 * total cap — a 7-hour recording legitimately takes long, but a wedged worker is caught. If the worker
 * process dies mid-stream it is restarted and the request retried once.
 *
 * Uses node:http, NOT fetch: Node's fetch (undici) silently enforces 300 s headers/body timeouts and
 * reports them as "fetch failed"/"terminated" — indistinguishable from a crash. Any silent phase over
 * 5 min (model download, pyannote clustering, a worker busy with another request) then killed a
 * HEALTHY worker and re-ran the job — the restart storm behind "transcriptions hang" (2026-11-08 log:
 * every "stream lost" landed exactly ~5:03 after the worker came up).
 */
async function postStream<T>(
  engine: WorkerEngine,
  path: string,
  body: unknown,
  onProgress?: (value: number) => void,
  idleMs = 10 * 60_000,
  canRetry = true
): Promise<T> {
  // Counted as a request from before the worker starts until the end: an idle stop never hits it.
  engine.idle.begin()
  try {
    return await postStreamOnce<T>(engine, path, body, onProgress, idleMs, canRetry)
  } finally {
    engine.idle.end()
  }
}

async function postStreamOnce<T>(
  engine: WorkerEngine,
  path: string,
  body: unknown,
  onProgress: ((value: number) => void) | undefined,
  idleMs: number,
  canRetry: boolean
): Promise<T> {
  const baseUrl = await engine.ensure()
  // This worker's output, logged with any failure of this request (it may be replaced meanwhile).
  const tail = engine.slot.tail
  const recentOutput = (): string => joinTail(tail?.last(12) ?? []) || '(none)'
  let idled = false
  try {
    return await new Promise<T>((resolve, reject) => {
      let settled = false
      let timer: NodeJS.Timeout | undefined
      const finish = (err: Error | null, value?: T): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (err) {
          req.destroy()
          reject(err)
        } else resolve(value as T)
      }
      const arm = (): void => {
        clearTimeout(timer)
        timer = setTimeout(() => {
          idled = true
          finish(idleTimeoutError(path, idleMs))
        }, idleMs)
      }

      const payload = JSON.stringify(body)
      // agent:false → a fresh connection with no keep-alive pool and no socket timeouts.
      const req = httpRequest(
        `${baseUrl}${path}`,
        {
          method: 'POST',
          agent: false,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload)
          }
        },
        (res) => {
          res.setEncoding('utf8')
          if (res.statusCode !== 200) {
            let detail = ''
            res.on('data', (c: string) => (detail += c))
            res.on('end', () =>
              finish(new Error(`worker ${path} failed: ${res.statusCode} ${detail.slice(0, 500)}`))
            )
            res.on('error', (e) => finish(e))
            return
          }
          let buf = ''
          let result: T | undefined
          let gotResult = false
          const handleLine = (line: string): void => {
            const s = line.trim()
            if (!s) return
            let msg: { type?: string; value?: number; data?: T; message?: string }
            try {
              msg = JSON.parse(s)
            } catch {
              // Not JSON.parse's own message: it quotes the line, which may hold recognized text.
              throw new Error(`worker ${path} sent a malformed line (${s.length} chars)`)
            }
            if (msg.type === 'progress' && typeof msg.value === 'number') onProgress?.(msg.value)
            else if (msg.type === 'result') {
              result = msg.data
              gotResult = true
            } else if (msg.type === 'error') throw new Error(msg.message || `worker ${path} error`)
            // 'ping' and unknown types: just liveness (the timer was re-armed on receipt)
          }
          res.on('data', (chunk: string) => {
            if (settled) return
            arm()
            buf += chunk
            try {
              let nl: number
              while ((nl = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, nl)
                buf = buf.slice(nl + 1)
                handleLine(line)
              }
            } catch (e) {
              finish(e instanceof Error ? e : new Error(String(e)))
            }
          })
          res.on('end', () => {
            try {
              handleLine(buf) // trailing line with no newline
            } catch (e) {
              finish(e instanceof Error ? e : new Error(String(e)))
              return
            }
            if (!gotResult) finish(new Error(`worker ${path} stream ended without a result`))
            else finish(null, result)
          })
          // Connection dropped mid-response (worker died): 'aborted'/ECONNRESET.
          res.on('error', (e) => finish(e))
          res.on('close', () => {
            if (!res.complete) {
              const e = new Error(`worker ${path} connection aborted`) as Error & { code?: string }
              e.code = 'ECONNRESET'
              finish(e)
            }
          })
        }
      )
      req.on('error', (e) => finish(e))
      arm()
      req.end(payload)
    })
  } catch (e) {
    const name = engine.slot.name
    const detail = e instanceof Error ? e.message : String(e)
    if (idled) {
      // Wedged worker: restart it so the NEXT job gets a fresh process, and fail this one clearly.
      log('warn', `${name} worker idle on ${path} for ${idleMs} ms, restarting it; recent output:`, recentOutput())
      stopSlotIfCurrent(engine.slot, baseUrl)
      throw e
    }
    // The worker can die mid-request (e.g. out of memory). Recover transparently: restart it (once,
    // shared by every request that hit the same crash) and retry this request on the fresh process.
    // Never while quitting — the "crash" is our own shutdown.
    const endedNoResult = e instanceof Error && /ended without a result/.test(e.message)
    if (canRetry && !shuttingDown && (isWorkerDown(e) || endedNoResult)) {
      log(
        'warn',
        `${name} worker stream lost on ${path} (${detail}), restarting the worker and retrying once; recent output:`,
        recentOutput()
      )
      stopSlotIfCurrent(engine.slot, baseUrl)
      return postStream<T>(engine, path, body, onProgress, idleMs, false)
    }
    // HTTP error, an {"type":"error"} line, a lost stream after the retry. (Quitting kills the
    // worker under its requests: not a failure worth logging.)
    if (!shuttingDown) log('error', `${name} worker ${path} failed: ${detail}; recent output:`, recentOutput())
    throw e
  }
}

export interface TranscribeResult {
  text: string
  words: { start: number; end: number; word: string }[]
  segments: { start: number; end: number; text: string }[]
  // Only when some chunks failed but not all (a partial transcript): how many, and where (seconds).
  failed_chunks?: number
  total_chunks?: number
  failed_ranges?: [number, number][]
}

/** The last `n` output lines of a worker ('onnx' = speech recognition, 'ml' = diarization), joined
 *  for one log line; '' if it never ran. The workers never print recognized text. */
export function workerTail(name: WorkerSlot['name'], n = 10): string {
  const slot = name === 'onnx' ? onnxSlot : nemoSlot
  return joinTail(slot.tail?.last(n) ?? [])
}

export interface DiarizeResult {
  segments: { start: number; end: number; speaker: string }[]
}

export function transcribeAudio(
  audioPath: string,
  onProgress?: (value: number) => void,
  opts: { purpose?: 'dictation' } = {}
): Promise<TranscribeResult> {
  // Always the ONNX worker — CPU or GPU per settings.asrDevice (ensureOnnxReady picks the venv).
  // It streams per-chunk progress, so the UI shows a real %. NeMo/torch is diarization-only now.
  // A dictation that fits one call is recognized whole, without silence detection.
  return postStream<TranscribeResult>(
    onnxEngine,
    '/transcribe',
    { audio_path: audioPath, ...(opts.purpose ? { purpose: opts.purpose } : {}) },
    onProgress
  )
}

/** Lends the video memory of the speech recognition worker on the GPU (about 3.5 GB) to speaker
 *  detection: a worker that is running or starting without a request is stopped, and none starts
 *  without a request until releaseAsrGpu. Null when nothing was held (CPU, or a dictation running). */
function holdAsrGpu(): { wasRunning: boolean } | null {
  if (getSettings().asrDevice !== 'gpu' || onnxIdle.busy) return null
  asrHeld = true
  const wasRunning = onnxSlot.ready !== null
  if (wasRunning) {
    log('info', 'onnx worker stopped during speaker detection, to free video memory')
    stopSlot(onnxSlot)
  }
  return { wasRunning }
}

function releaseAsrGpu(hold: { wasRunning: boolean } | null): void {
  if (!hold) return
  asrHeld = false
  if (hold.wasRunning) restoreAsr()
}

/** Starts the speech recognition worker again after diarization, when dictation is on (a dictation
 *  then starts at once, as before). Otherwise the next request starts it. */
function restoreAsr(): void {
  if (shuttingDown || onnxSlot.ready || !getSettings().dictationEnabled) return
  void prewarmOnnx().catch((e) =>
    log('warn', 'onnx worker did not start again after speaker detection:', e instanceof Error ? e.message : String(e))
  )
}

export async function diarizeAudio(
  audioPath: string,
  hfToken: string,
  opts: { numSpeakers?: number; minSpeakers?: number; maxSpeakers?: number } = {},
  onProgress?: (value: number) => void,
  engine: DiarEngine = 'pyannote-3.1'
): Promise<DiarizeResult> {
  const hold = holdAsrGpu()
  try {
    if (engine === 'nemotron') return await diarizeNemotron(audioPath, onProgress)
    wantedDiarEngine = engine
    return await diarizeOnce(audioPath, hfToken, opts, onProgress)
  } finally {
    releaseAsrGpu(hold)
  }
}

/** Nemotron 3 Diarization through NVIDIA's prebuilt nemo-speech (NeMo-Speech.cpp, see nemo-speech.ts):
 *  downloaded once (pinned release, SHA-256 checked), one process per request, no Python. The GPU
 *  build when the speech engine uses the GPU, else the CPU build. */
async function diarizeNemotron(audioPath: string, onProgress?: (value: number) => void): Promise<DiarizeResult> {
  const flavor = getSettings().asrDevice === 'gpu' ? 'cuda' : 'cpu'
  const exe = await ensureNemoSpeech(app.getPath('userData'), flavor, (message, progress) =>
    setState({ status: 'setup', message, progress })
  )
  setState({ status: 'ready', message: mt('ml.engineReady'), progress: null })
  const segments = await runNemotronDiarization(exe, audioPath, {
    flavor,
    modelDir: join(app.getPath('userData'), 'nemo-speech-models'),
    onProgress
  })
  return { segments }
}

function diarizeOnce(
  audioPath: string,
  hfToken: string,
  opts: { numSpeakers?: number; minSpeakers?: number; maxSpeakers?: number },
  onProgress?: (value: number) => void
): Promise<DiarizeResult> {
  // Diarization (pyannote) runs on the dedicated torch worker — the ONNX engine has none.
  // num_speakers forces an exact count (set when the user picks one); Auto leaves it unset.
  // Streams per-step progress (segmentation/embeddings) as NDJSON, like the ASR path.
  return postStream<DiarizeResult>(
    nemoEngine,
    '/diarize',
    {
      audio_path: audioPath,
      hf_token: hfToken,
      num_speakers: opts.numSpeakers,
      min_speakers: opts.minSpeakers,
      max_speakers: opts.maxSpeakers
    },
    onProgress,
    // pyannote's clustering step reports no progress and can run long on multi-hour audio.
    30 * 60_000
  )
}

/** Stop the speech recognition worker (its model or chunking changed); it restarts on the next
 *  request with the new settings. */
export function stopAsrWorker(): void {
  stopSlot(onnxSlot)
}

/** Stop the diarization worker (the engine changed); the next request starts the chosen one. */
export function stopDiarizationWorker(): void {
  stopSlot(nemoSlot)
}

/** Stop both ML workers (e.g. the ASR device changed); they restart on the next request. */
export function stopWorker(): void {
  stopSlot(nemoSlot)
  stopSlot(onnxSlot)
}

let shuttingDown = false

/** True once the app started quitting (jobs failing now are being shut down, not broken). */
export function isShuttingDown(): boolean {
  return shuttingDown
}

/** App quit: stop both workers for good — no request may respawn them afterwards. */
export function shutdownWorkers(): void {
  shuttingDown = true
  stopWorker()
}
