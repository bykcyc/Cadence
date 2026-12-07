import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const logged = vi.hoisted(() => [] as string[])
vi.mock('../logger', () => ({
  log: (...args: unknown[]) => logged.push(args.map(String).join(' '))
}))
/** The fs that the stream of a WavWriter started now goes through (see faultyFs); null: the real one. */
const streams = vi.hoisted(() => ({ fs: null as import('./faulty-fs').WriteStreamOptions['fs'] }))
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>()
  return {
    ...real,
    createWriteStream: (path: import('node:fs').PathLike, options?: import('./faulty-fs').WriteStreamOptions) =>
      real.createWriteStream(path, streams.fs ? { ...options, fs: streams.fs } : options)
  }
})

import { WavWriter } from './wav-writer'
import { parseWavHeader } from './audio-files'
import { ENOSPC_MESSAGE, faultyFs } from './faulty-fs'

let dir = ''
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cadence-wav-writer-'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))
afterEach(() => {
  streams.fs = null
  vi.useRealTimers()
})

const tick = (ms = 50): Promise<void> => new Promise((r) => setTimeout(r, ms))

describe('WavWriter', () => {
  it('writes the real sizes into the header on finalize', async () => {
    const file = join(dir, 'ok.wav')
    const w = new WavWriter(file, 48_000)
    w.start()
    w.write(Buffer.alloc(48_000, 1))
    w.write(Buffer.alloc(48_000, 2))
    await w.finalize()
    const bytes = readFileSync(file)
    expect(bytes.length).toBe(44 + 96_000)
    expect(parseWavHeader(bytes)).toMatchObject({ sampleRate: 48_000, declaredDataBytes: 96_000, declaredRiffSize: 96_036 })
    expect(w.durationSec).toBe(1)
    expect(w.failed).toBe(false)
    expect(w.writeError).toBeNull()
  })

  it('finalize can be called again (and concurrently): all calls wait for the same close', async () => {
    const w = new WavWriter(join(dir, 'twice.wav'), 16_000)
    w.start()
    w.write(Buffer.alloc(32_000))
    const a = w.finalize()
    const b = w.finalize()
    expect(a).toBe(b)
    await Promise.all([a, b, w.finalize()])
    expect(w.durationSec).toBe(1)
    w.write(Buffer.alloc(100)) // after finalize: ignored
    expect(w.bytesWritten).toBe(32_000)
  })

  it('a write error marks the track failed instead of crashing, and finalize still resolves', async () => {
    logged.length = 0
    const w = new WavWriter(join(dir, 'no-such-folder', 'mic.wav'), 48_000)
    const told: string[] = []
    w.onFail = (e) => told.push(e.message)
    w.start()
    await tick()
    expect(w.failed).toBe(true)
    w.write(Buffer.alloc(1000))
    await expect(w.finalize()).resolves.toBeUndefined()
    expect(logged.some((l) => l.includes('mic.wav failed'))).toBe(true)
    // The recorder is told once, so it can tell the user that the track saves nothing more.
    expect(told).toHaveLength(1)
    // ...and the track health says where the file ends, and why.
    expect(w.writeError?.message).toBe(told[0])
    expect(w.durationSec).toBe(0)
  })

  it('a failure only at the close is not a write error: the track was written to the end', async () => {
    const file = join(dir, 'gone-at-close.wav')
    const w = new WavWriter(file, 48_000)
    const told: string[] = []
    w.onFail = (e) => told.push(e.message)
    w.start()
    w.write(Buffer.alloc(9_600, 5))
    await tick()
    rmSync(file) // the header can no longer be patched at the close
    await w.finalize()
    expect(w.failed).toBe(true)
    expect(w.writeError).toBeNull()
    expect(told).toEqual([])
  })

  it('a write that fails while recording ends the file where it reached the disk', async () => {
    const faulty = faultyFs({ failFrom: 2 }) // the header and the first second get through
    streams.fs = faulty.fs
    const w = new WavWriter(join(dir, 'disk-full.wav'), 48_000)
    const told: string[] = []
    w.onFail = (e) => told.push(e.message)
    w.start()
    w.write(Buffer.alloc(96_000, 1))
    await tick()
    w.write(Buffer.alloc(96_000, 2))
    await tick()
    expect(told).toEqual([ENOSPC_MESSAGE])
    w.write(Buffer.alloc(96_000, 3)) // dropped
    await w.finalize()
    expect(w.writeError?.message).toBe(ENOSPC_MESSAGE)
    expect(w.durationSec).toBe(1)
  })

  it('a write that fails while the close flushes the last chunks is a write error: the file ends there', async () => {
    // A slow drive: the second second is still being written at Stop, the third queued behind it.
    const faulty = faultyFs({ failFrom: 2, holdWrites: true })
    streams.fs = faulty.fs
    const file = join(dir, 'flush-fails.wav')
    const w = new WavWriter(file, 48_000)
    const told: string[] = []
    w.onFail = (e) => told.push(e.message)
    w.start()
    w.write(Buffer.alloc(96_000, 1))
    w.write(Buffer.alloc(96_000, 2))
    w.write(Buffer.alloc(96_000, 3))
    expect(w.durationSec).toBe(3)
    await faulty.whenHeld // the header and the first second are on disk, the second is being written
    const closing = w.finalize()
    faulty.release() // the drive answers at last: no space left
    await closing
    expect(w.failed).toBe(true)
    expect(w.writeError?.message).toBe(ENOSPC_MESSAGE)
    // The track health ends the track where its file ends: what reached the disk.
    expect(w.durationSec).toBe(1)
    expect(parseWavHeader(readFileSync(file))?.declaredDataBytes).toBe(96_000)
    // After Stop the user is not warned as during a recording: the finalize handles it.
    expect(told).toEqual([])
  })

  it("a write that failed just before Stop is a write error, also when its 'error' comes after the close", async () => {
    // The second second fails at once, but the stream emits the 'error' only once it has closed
    // its file, which waits here until the finalize is over.
    const faulty = faultyFs({ failFrom: 2, holdClose: true })
    streams.fs = faulty.fs
    const w = new WavWriter(join(dir, 'late-error.wav'), 48_000)
    const told: string[] = []
    w.onFail = (e) => told.push(e.message)
    w.start()
    w.write(Buffer.alloc(96_000, 1))
    await tick()
    w.write(Buffer.alloc(96_000, 2))
    await tick()
    expect(w.failed).toBe(false) // its 'error' is not out yet
    await w.finalize()
    expect(w.writeError?.message).toBe(ENOSPC_MESSAGE)
    expect(w.durationSec).toBe(1)
    faulty.release() // now the stream closes its file and emits the 'error'
    await tick()
    expect(w.writeError?.message).toBe(ENOSPC_MESSAGE)
    expect(told).toEqual([])
  })

  it('a close that timed out stays a close failure, also when the stuck write fails after it', async () => {
    const faulty = faultyFs({ failFrom: 1, holdWrites: true }) // the first chunk hangs
    streams.fs = faulty.fs
    const w = new WavWriter(join(dir, 'stuck.wav'), 48_000)
    w.start()
    await tick()
    w.write(Buffer.alloc(96_000, 1))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const closing = w.finalize()
    await vi.advanceTimersByTimeAsync(30_000)
    vi.useRealTimers()
    await closing
    expect(w.failed).toBe(true)
    expect(w.writeError).toBeNull()
    faulty.release() // the stuck write fails after all
    await tick()
    expect(w.writeError).toBeNull()
  })

  it('patchHeaderSync writes the sizes reached so far without closing the file', async () => {
    const file = join(dir, 'session-end.wav')
    const w = new WavWriter(file, 48_000)
    w.start()
    w.write(Buffer.alloc(9_600, 3))
    await tick() // let the stream reach the disk
    w.patchHeaderSync()
    expect(parseWavHeader(readFileSync(file))?.declaredDataBytes).toBe(9_600)
    w.write(Buffer.alloc(9_600, 4))
    await w.finalize()
    expect(parseWavHeader(readFileSync(file))?.declaredDataBytes).toBe(19_200)
  })
})
