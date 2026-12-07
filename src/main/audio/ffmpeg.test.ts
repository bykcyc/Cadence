import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Real ffmpeg (ffmpeg-static from node_modules), no Electron.
vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => process.cwd() } }))
vi.mock('../logger', () => ({ log: () => {} }))

import { ffmpegTimeoutMs, isEncodeTemp, mixTracks, repairTimeoutMs, transcodeToFlac } from './ffmpeg'
import { buildWavHeader, readFlacInfo } from './audio-files'

let dir = ''
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cadence-ffmpeg-'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** A mono 16-bit WAV with a tone; `zeroSizes` = header as left by a recording that was cut off. */
function writeWav(file: string, seconds: number, rate = 48_000, zeroSizes = false): void {
  const n = Math.round(seconds * rate)
  const pcm = Buffer.alloc(n * 2)
  for (let i = 0; i < n; i++) pcm.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 8000), i * 2)
  const header = buildWavHeader({ sampleRate: rate, channels: 1, bitsPerSample: 16 }, zeroSizes ? 0 : pcm.length)
  if (zeroSizes) {
    header.writeUInt32LE(0, 4)
    header.writeUInt32LE(0, 40)
  }
  writeFileSync(file, Buffer.concat([header, pcm]))
}

describe('ffmpegTimeoutMs / repairTimeoutMs', () => {
  it('finalize: a twentieth of the audio length, at least 2 minutes', () => {
    expect(ffmpegTimeoutMs(0)).toBe(120_000)
    expect(ffmpegTimeoutMs(60)).toBe(120_000)
    expect(ffmpegTimeoutMs(3600)).toBe(180_000)
    // the 5.6 h meeting of 11-03: 16.8 min, where a quarter of the length was 84 min
    expect(ffmpegTimeoutMs(20_160)).toBe(1_008_000)
    expect(ffmpegTimeoutMs(12 * 3600)).toBe(2_160_000)
    expect(ffmpegTimeoutMs(Number.NaN)).toBe(120_000)
  })

  it('startup repair (Start waits for it): a fiftieth of the audio length, at least 1 minute', () => {
    expect(repairTimeoutMs(0)).toBe(60_000)
    expect(repairTimeoutMs(3600)).toBe(72_000)
    expect(repairTimeoutMs(3 * 3600)).toBe(216_000)
    expect(repairTimeoutMs(-1)).toBe(60_000)
    expect(repairTimeoutMs(Number.NaN)).toBe(60_000)
  })
})

describe('isEncodeTemp', () => {
  it('matches only the temp names of the recorder encodes', () => {
    expect(isEncodeTemp('mic.flac.tmp')).toBe(true)
    expect(isEncodeTemp('System.FLAC.tmp')).toBe(true)
    expect(isEncodeTemp('mixed.wav.tmp')).toBe(true)
    expect(isEncodeTemp('mic.flac')).toBe(false)
    expect(isEncodeTemp('meeting.json.tmp-1-2')).toBe(false)
    expect(isEncodeTemp('notes.md.tmp')).toBe(false)
  })
})

describe('encodes (real ffmpeg)', () => {
  it('transcodes a WAV whose header sizes are 0 to a FLAC with all of its audio', async () => {
    const wav = join(dir, 'cut.wav')
    writeWav(wav, 2, 48_000, true)
    const flac = join(dir, 'cut.flac')
    await transcodeToFlac(wav, flac, { expectSec: 2 })
    expect((await readFlacInfo(flac))?.durationSec).toBe(2)
    expect(existsSync(`${flac}.tmp`)).toBe(false)
  }, 30_000)

  it('keeps no file under the final name when the FLAC is shorter than expected', async () => {
    const wav = join(dir, 'short.wav')
    writeWav(wav, 1)
    const flac = join(dir, 'short.flac')
    await expect(transcodeToFlac(wav, flac, { expectSec: 5 })).rejects.toThrow(/expected 5\.0 s/)
    expect(existsSync(flac)).toBe(false)
    expect(existsSync(`${flac}.tmp`)).toBe(false)
  }, 30_000)

  it('kills ffmpeg at the time limit and leaves nothing behind', async () => {
    const wav = join(dir, 'slow.wav')
    writeWav(wav, 30)
    const flac = join(dir, 'slow.flac')
    await expect(transcodeToFlac(wav, flac, { timeoutMs: 1 })).rejects.toThrow(/timed out/)
    expect(readdirSync(dir).filter((n) => n.startsWith('slow.flac'))).toEqual([])
  }, 30_000)

  it('mixes two tracks into a FLAC via a temp name', async () => {
    const mic = join(dir, 'm.wav')
    const sys = join(dir, 's.wav')
    writeWav(mic, 2)
    writeWav(sys, 1, 48_000, true)
    const out = join(dir, 'mixed.flac')
    await mixTracks(mic, sys, out, 'flac')
    expect((await readFlacInfo(out))?.durationSec).toBe(2)
    expect(existsSync(`${out}.tmp`)).toBe(false)
  }, 30_000)
})
