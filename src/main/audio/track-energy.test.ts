import { describe, it, expect, afterAll } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ffmpegStatic from 'ffmpeg-static'
import { filePowers } from './track-energy'

const root = mkdtempSync(join(tmpdir(), 'cadence-track-energy-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

/** A 16-bit mono WAV: `loud` s of a square wave at amplitude 0.5, then `quiet` s of silence. */
function wav(path: string, rate: number, loud: number, quiet: number): void {
  const n = Math.round(rate * (loud + quiet))
  const data = Buffer.alloc(n * 2)
  for (let i = 0; i < Math.round(rate * loud); i++) data.writeInt16LE(Math.floor(i / 20) % 2 ? 16384 : -16384, i * 2)
  const h = Buffer.alloc(44)
  h.write('RIFF', 0)
  h.writeUInt32LE(36 + data.length, 4)
  h.write('WAVE', 8)
  h.write('fmt ', 12)
  h.writeUInt32LE(16, 16)
  h.writeUInt16LE(1, 20)
  h.writeUInt16LE(1, 22)
  h.writeUInt32LE(rate, 24)
  h.writeUInt32LE(rate * 2, 28)
  h.writeUInt16LE(2, 32)
  h.writeUInt16LE(16, 34)
  h.write('data', 36)
  h.writeUInt32LE(data.length, 40)
  writeFileSync(path, Buffer.concat([h, data]))
}

describe('filePowers', () => {
  it('gives the power of each 0.1 s frame of a file', async () => {
    const file = join(root, 'mic.wav')
    wav(file, 48000, 1, 1)
    const p = await filePowers(ffmpegStatic as unknown as string, file, 60_000)
    expect(p.length).toBeGreaterThanOrEqual(19)
    expect(p.length).toBeLessThanOrEqual(21)
    for (let f = 1; f < 9; f++) expect(p[f]).toBeGreaterThan(0.15) // about 0.25 (resampled square)
    for (let f = 12; f < p.length; f++) expect(p[f]).toBeLessThan(1e-6)
  })

  it('rejects for a file ffmpeg cannot read', async () => {
    const file = join(root, 'broken.flac')
    writeFileSync(file, 'not audio')
    await expect(filePowers(ffmpegStatic as unknown as string, file, 60_000)).rejects.toThrow(/ffmpeg exited/)
  })
})
