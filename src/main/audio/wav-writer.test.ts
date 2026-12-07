import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const logged = vi.hoisted(() => [] as string[])
vi.mock('../logger', () => ({
  log: (...args: unknown[]) => logged.push(args.map(String).join(' '))
}))

import { WavWriter } from './wav-writer'
import { parseWavHeader } from './audio-files'

let dir = ''
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cadence-wav-writer-'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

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
