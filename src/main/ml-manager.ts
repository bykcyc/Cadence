import { app } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { rm, statfs } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { createServer } from 'node:net'
import { request as httpRequest } from 'node:http'
import { IPC } from '@shared/ipc'
import type { MlState } from '@shared/types'
import { versionAtLeast } from '@shared/version'
import { broadcast } from './broadcast'
import { getSettings } from './settings'
import { log } from './logger'
import { mt } from './i18n'
import { OutputTail, joinTail } from './tail'

const PYTORCH_INDEX = 'https://download.pytorch.org/whl/cu124'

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

// ASR runs on the ONNX worker (Parakeet via onnx-asr, no torch/NeMo) in one of two devices,
// chosen by settings.asrDevice: 'cpu' (lightweight default) or 'gpu' (onnxruntime-gpu, ~7x faster).
type OnnxDevice = 'cpu' | 'gpu'
const onnxSlot: WorkerSlot = newSlot('onnx')
let onnxDevice: OnnxDevice | null = null // device of the current (starting or running) onnx worker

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

function denoiseScript(): string {
  return join(mlSrcDir(), 'denoise.py')
}

function requirementsFile(): string {
  return join(mlSrcDir(), 'requirements.txt')
}

/** venv python, in priority order:
 *  1) explicit override from settings
 *  2) in-tree dev venv (npm run dev)
 *  3) the conventional project venv under Documents (reuses a prepared env)
 *  4) the writable user-data venv (created by setup) */
function venvPythonCandidates(): string[] {
  const override = getSettings().mlPythonPath
  const documentsVenv = join(
    app.getPath('documents'),
    'AiProgramming',
    'Transcriber',
    'ml',
    '.venv',
    'Scripts',
    'python.exe'
  )
  return [
    ...(override ? [override] : []),
    join(mlSrcDir(), '.venv', 'Scripts', 'python.exe'),
    documentsVenv,
    join(app.getPath('userData'), 'ml-venv', 'Scripts', 'python.exe')
  ]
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

/** Short name of a command for messages: "uv venv", "uv.exe pip", "python.exe denoise.py". */
function commandLabel(cmd: string, args: string[]): string {
  const first = args[0]
  const sub = first && !first.startsWith('-') ? ` ${/[\\/]/.test(first) ? basename(first) : first}` : ''
  return `${basename(cmd)}${sub}`
}

/** Run a command (env setup: uv, the uv installer; the denoise step), passing each output line to
 *  `onLine`. A non-zero exit or a spawn error rejects with an Error that names the exit code and
 *  ends with the last output lines (capped, so it stays readable where the UI shows it); the fuller
 *  tail is written to main.log once, as a warning: some callers recover (the denoise fallback, the
 *  TTS venv upgrade), and those that can't log the failure as an error themselves. */
function run(cmd: string, args: string[], onLine: (line: string) => void): Promise<void> {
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
      child = spawn(cmd, args, { windowsHide: true })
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

/** Returns a usable `uv` command, installing it via the official standalone installer
 *  (no admin needed) if it isn't already on PATH. Lets the app set up the ML env on a
 *  fresh machine that doesn't have uv. */
async function ensureUv(silent = false): Promise<string> {
  if (uvCmd) return uvCmd
  if (await canRun('uv')) return (uvCmd = 'uv')
  const local = join(app.getPath('home'), '.local', 'bin', 'uv.exe')
  if (existsSync(local)) return (uvCmd = local)
  // `silent` = called from the lightweight TTS path; don't touch the heavy ML engine banner.
  if (!silent) setState({ status: 'setup', message: mt('ml.installUv'), progress: 0.02 })
  await run(
    'powershell',
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      'irm https://astral.sh/uv/install.ps1 | iex'
    ],
    (l) => {
      if (!silent) setState({ message: l.slice(0, 120) })
    }
  )
  if (existsSync(local)) return (uvCmd = local)
  if (await canRun('uv')) return (uvCmd = 'uv')
  throw new Error('uv installation failed')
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

function denoiseVenvDir(): string {
  return join(app.getPath('userData'), 'denoise-venv')
}

let denoisePyPromise: Promise<string> | null = null

/** A Python interpreter with `dpdfnet` (DPDFNet speech enhancement — ONNX on CPU, no torch). A
 *  tiny dedicated venv, created on first use; the in-flight promise guards against a concurrent
 *  create/install race. The model itself is fetched from Hugging Face on the first enhance. */
export function ensureDenoisePython(): Promise<string> {
  if (denoisePyPromise) return denoisePyPromise
  denoisePyPromise = (async () => {
    const venv = denoiseVenvDir()
    const py = join(venv, 'Scripts', 'python.exe')
    if (existsSync(py) && (await canImport(py, 'dpdfnet'))) return py
    const uv = await ensureUv(true) // silent: don't touch the heavy ML banner
    await run(uv, ['venv', '--python', '3.12', venv], () => {})
    await run(uv, ['pip', 'install', '--python', py, 'dpdfnet', 'soundfile'], () => {})
    return py
  })()
  denoisePyPromise.catch(() => {
    denoisePyPromise = null
  })
  return denoisePyPromise
}

/** Speech enhancement (DPDFNet, ONNX/CPU) as a one-shot file→file step run before ASR. Input is a
 *  16 kHz mono WAV; writes the cleaned 16 kHz mono WAV to `outputWav`. Throws if it fails (callers
 *  fall back to the raw audio so recognition still runs). */
export async function denoiseAudio(inputWav: string, outputWav: string): Promise<void> {
  const py = await ensureDenoisePython()
  await run(py, [denoiseScript(), inputWav, outputWav], () => {})
}

function onnxVenvDir(device: OnnxDevice): string {
  // Two separate venvs so the CPU default stays tiny: 'onnx-venv' (CPU onnxruntime, ~1 GB) and
  // 'onnx-gpu-venv' (onnxruntime-gpu + the nvidia CUDA/cuDNN wheels, ~1.8 GB).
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

const onnxPyPromise: Partial<Record<OnnxDevice, Promise<string>>> = {}

/** A Python interpreter with `onnx-asr` (+ fastapi/uvicorn) for the ONNX ASR worker. For 'gpu' it
 *  also installs onnxruntime-gpu + the nvidia CUDA wheels. Creates a dedicated venv per device on
 *  first use. Promise is cached per device (reset on failure) so concurrent calls share one build. */
function ensureOnnxPython(device: OnnxDevice): Promise<string> {
  const cached = onnxPyPromise[device]
  if (cached) return cached
  const p = (async () => {
    const venv = onnxVenvDir(device)
    const py = join(venv, 'Scripts', 'python.exe')
    if (existsSync(py) && (await canImport(py, 'onnx_asr'))) return py
    const uv = await ensureUv()
    setState({ status: 'setup', message: mt('ml.creatingEnv'), progress: 0.1 })
    await run(uv, ['venv', '--python', '3.12', venv], () => {})
    setState({ message: mt('ml.installDeps'), progress: 0.4 })
    const pkgs =
      device === 'gpu'
        ? ['onnx-asr[gpu,hub]', ...ONNX_GPU_CUDA_PKGS, 'fastapi', 'uvicorn']
        : ['onnx-asr[cpu,hub]', 'fastapi', 'uvicorn']
    await run(uv, ['pip', 'install', '--python', py, ...pkgs], (l) =>
      setState({ message: l.slice(0, 120) })
    )
    setState({ message: mt('ml.envReady'), progress: 0.95 })
    return py
  })()
  onnxPyPromise[device] = p
  p.catch(() => {
    delete onnxPyPromise[device]
  })
  return p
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

async function runSetup(): Promise<string> {
  await assertEnoughDisk()
  const uv = await ensureUv()
  setState({ status: 'setup', message: mt('ml.creatingEnv'), progress: 0.05 })
  const venv = userVenvDir()
  const python = join(venv, 'Scripts', 'python.exe')

  // 1) venv
  await run(uv, ['venv', '--python', '3.12', venv], (l) => setState({ message: l }))

  // 2) torch (CUDA)
  setState({ message: mt('ml.installTorch'), progress: 0.2 })
  await run(
    uv,
    ['pip', 'install', '--python', python, 'torch==2.6.0', 'torchaudio==2.6.0', '--index-url', PYTORCH_INDEX],
    (l) => setState({ message: l.slice(0, 120) })
  )

  // 3) the rest (NeMo, pyannote, fastapi, numpy<2, …)
  setState({ message: mt('ml.installDeps'), progress: 0.6 })
  await run(uv, ['pip', 'install', '--python', python, '-r', requirementsFile()], (l) =>
    setState({ message: l.slice(0, 120) })
  )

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
  if (slot === onnxSlot) onnxDevice = null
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
const PROGRESS_LINE = /^\[transcribe\] chunk \d+\/\d+$/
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
    if (slot === onnxSlot) onnxDevice = null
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
      return await start(gen)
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

/** Ensure the NeMo/torch (diarization) worker is set up and running; returns its base URL. */
export function ensureReady(): Promise<string> {
  return ensureSlot(
    nemoSlot,
    async (gen) => {
      let python = findVenvPython()
      if (!python) python = await runSetup()
      if (gen !== nemoSlot.gen) throw new Superseded()
      return spawnInSlot(nemoSlot, gen, python, [workerScript(), '--warmup'], {
        ...process.env,
        PYTHONIOENCODING: 'utf-8',
        KMP_DUPLICATE_LIB_OK: 'TRUE'
      })
    },
    ensureReady
  )
}

/** Ensure the ONNX ASR worker is set up and running for the device in settings (cpu/gpu); returns
 *  its base URL. If a worker is already running for the other device, it is stopped and respawned. */
export function ensureOnnxReady(): Promise<string> {
  const device: OnnxDevice = getSettings().asrDevice === 'gpu' ? 'gpu' : 'cpu'
  if (onnxSlot.ready && onnxDevice && onnxDevice !== device) stopSlot(onnxSlot)
  if (onnxSlot.ready) return onnxSlot.ready
  onnxDevice = device
  return ensureSlot(
    onnxSlot,
    async (gen) => {
      const python = await ensureOnnxPython(device)
      if (gen !== onnxSlot.gen) throw new Superseded()
      return spawnInSlot(
        onnxSlot,
        gen,
        python,
        [onnxWorkerScript(), '--device', device, '--warmup'],
        { ...process.env, PYTHONIOENCODING: 'utf-8' },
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
 *  device in settings. Only when its Python environment is installed and imports onnx_asr: a
 *  missing or broken one (an interrupted install, a quarantined file) is left to the first real use,
 *  or ensureOnnxPython would reinstall it, a multi-GB download, at every launch. Resolves false when
 *  it was skipped. */
export async function prewarmOnnx(): Promise<boolean> {
  const device: OnnxDevice = getSettings().asrDevice === 'gpu' ? 'gpu' : 'cpu'
  const py = join(onnxVenvDir(device), 'Scripts', 'python.exe')
  if (!existsSync(py) || !(await canImport(py, 'onnx_asr'))) return false
  await ensureOnnxReady()
  return true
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
}
const nemoEngine: WorkerEngine = { slot: nemoSlot, ensure: ensureReady }
const onnxEngine: WorkerEngine = { slot: onnxSlot, ensure: ensureOnnxReady }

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
  onProgress?: (value: number) => void
): Promise<TranscribeResult> {
  // Always the ONNX worker — CPU or GPU per settings.asrDevice (ensureOnnxReady picks the venv).
  // It streams per-chunk progress, so the UI shows a real %. NeMo/torch is diarization-only now.
  return postStream<TranscribeResult>(onnxEngine, '/transcribe', { audio_path: audioPath }, onProgress)
}

export function diarizeAudio(
  audioPath: string,
  hfToken: string,
  opts: { numSpeakers?: number; minSpeakers?: number; maxSpeakers?: number } = {},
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
