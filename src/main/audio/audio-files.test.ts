import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  WAV_HEADER_BYTES,
  WAV_MAX_FIELD,
  buildWavHeader,
  flacMatches,
  measureWav,
  parseFlacStreamInfo,
  parseWavHeader,
  patchWavHeader,
  probeDurationSec,
  readWavMeasure,
  syncFile,
  wavHeaderDestroyed,
  wavSizeFields
} from './audio-files'

const MONO_48K = { sampleRate: 48_000, channels: 1, bitsPerSample: 16 }
const GiB = 2 ** 30

/** A header like the recorder's, with given raw size fields (0 = never written by a cut-off run). */
function headerWithSizes(riff: number, data: number, rate = 48_000): Buffer {
  const h = buildWavHeader({ ...MONO_48K, sampleRate: rate }, 0)
  h.writeUInt32LE(riff, 4)
  h.writeUInt32LE(data, 40)
  return h
}

/** A FLAC file start: "fLaC" + a STREAMINFO block with the given values. */
function flacHead(sampleRate: number, channels: number, bits: number, totalSamples: number): Buffer {
  const b = Buffer.alloc(8 + 34)
  b.write('fLaC', 0, 'ascii')
  b[4] = 0x80 // last metadata block, type 0 = STREAMINFO
  b.writeUIntBE(34, 5, 3)
  const s = 8
  b[s + 10] = (sampleRate >> 12) & 0xff
  b[s + 11] = (sampleRate >> 4) & 0xff
  b[s + 12] = ((sampleRate & 0x0f) << 4) | (((channels - 1) & 0x07) << 1) | (((bits - 1) >> 4) & 0x01)
  b[s + 13] = (((bits - 1) & 0x0f) << 4) | Math.floor(totalSamples / 2 ** 32)
  b.writeUInt32BE(totalSamples % 2 ** 32, s + 14)
  return b
}

describe('wavSizeFields', () => {
  it('describes the data after the 44-byte header', () => {
    expect(wavSizeFields(0)).toEqual({ riffSize: 36, dataSize: 0, overflow: false })
    expect(wavSizeFields(96_000)).toEqual({ riffSize: 96_036, dataSize: 96_000, overflow: false })
  })

  it('fills the 32-bit fields exactly up to the limit', () => {
    expect(wavSizeFields(WAV_MAX_FIELD - 36)).toEqual({
      riffSize: WAV_MAX_FIELD,
      dataSize: WAV_MAX_FIELD - 36,
      overflow: false
    })
  })

  it('past 4 GiB writes 0xFFFFFFFF into both fields instead of throwing', () => {
    const over = { riffSize: WAV_MAX_FIELD, dataSize: WAV_MAX_FIELD, overflow: true }
    expect(wavSizeFields(WAV_MAX_FIELD - 35)).toEqual(over)
    expect(wavSizeFields(4 * GiB)).toEqual(over)
    // 13 h of 48 kHz mono 16-bit: 4.49 GB
    expect(wavSizeFields(13 * 3600 * 96_000)).toEqual(over)
    expect(wavSizeFields(64 * GiB)).toEqual(over)
  })

  it('treats nonsense as no data', () => {
    expect(wavSizeFields(-5).dataSize).toBe(0)
    expect(wavSizeFields(Number.NaN).dataSize).toBe(0)
    expect(wavSizeFields(10.7).dataSize).toBe(10)
  })

  it('counts chunks before the data for the RIFF size', () => {
    expect(wavSizeFields(1000, 70)).toEqual({ riffSize: 1062, dataSize: 1000, overflow: false })
  })
})

describe('buildWavHeader', () => {
  it('writes a canonical PCM header', () => {
    const h = buildWavHeader(MONO_48K, 96_000)
    expect(h.length).toBe(WAV_HEADER_BYTES)
    expect(h.toString('ascii', 0, 4)).toBe('RIFF')
    expect(h.toString('ascii', 8, 16)).toBe('WAVEfmt ')
    expect(h.readUInt16LE(20)).toBe(1)
    expect(h.readUInt16LE(22)).toBe(1)
    expect(h.readUInt32LE(24)).toBe(48_000)
    expect(h.readUInt32LE(28)).toBe(96_000) // byte rate
    expect(h.readUInt16LE(32)).toBe(2) // block align
    expect(h.readUInt16LE(34)).toBe(16)
    expect(h.toString('ascii', 36, 40)).toBe('data')
    expect(h.readUInt32LE(4)).toBe(96_036)
    expect(h.readUInt32LE(40)).toBe(96_000)
  })

  it('does not throw for a recording longer than 12.4 h', () => {
    const h = buildWavHeader(MONO_48K, 5 * GiB)
    expect(h.readUInt32LE(4)).toBe(WAV_MAX_FIELD)
    expect(h.readUInt32LE(40)).toBe(WAV_MAX_FIELD)
  })
})

describe('parseWavHeader', () => {
  it('reads the recorder header, also with sizes never written', () => {
    for (const [riff, data] of [
      [96_036, 96_000],
      [0, 0],
      [WAV_MAX_FIELD, WAV_MAX_FIELD]
    ]) {
      const info = parseWavHeader(headerWithSizes(riff, data))
      expect(info).toMatchObject({ ...MONO_48K, dataOffset: 44, declaredRiffSize: riff, declaredDataBytes: data })
    }
  })

  it('finds the data chunk after other chunks', () => {
    const base = buildWavHeader(MONO_48K, 0)
    const list = Buffer.alloc(8 + 14)
    list.write('LIST', 0, 'ascii')
    list.writeUInt32LE(14, 4)
    const head = Buffer.concat([base.subarray(0, 36), list, base.subarray(36)])
    expect(parseWavHeader(head)?.dataOffset).toBe(44 + 22)
  })

  it('rejects a zeroed, truncated or non-PCM header', () => {
    expect(parseWavHeader(Buffer.alloc(44))).toBeNull()
    expect(parseWavHeader(buildWavHeader(MONO_48K, 0).subarray(0, 30))).toBeNull()
    const float = buildWavHeader(MONO_48K, 0)
    float.writeUInt16LE(3, 20) // IEEE float
    expect(parseWavHeader(float)).toBeNull()
    const badRate = buildWavHeader(MONO_48K, 0)
    badRate.writeUInt32LE(0, 24)
    expect(parseWavHeader(badRate)).toBeNull()
  })
})

describe('measureWav', () => {
  it('takes the length from the file size when the header sizes are 0 (cut-off recording)', () => {
    const m = measureWav(headerWithSizes(0, 0), 44 + 3 * 96_000, 16_000)
    expect(m).toMatchObject({ headerOk: true, sizesOk: false, dataBytes: 3 * 96_000, sampleRate: 48_000 })
    expect(m.durationSec).toBe(3)
  })

  it('knows when the sizes are already right', () => {
    const m = measureWav(headerWithSizes(36 + 96_000, 96_000), 44 + 96_000, 48_000)
    expect(m.sizesOk).toBe(true)
  })

  it('drops a trailing partial sample', () => {
    const m = measureWav(headerWithSizes(0, 0), 44 + 96_001, 48_000)
    expect(m.dataBytes).toBe(96_000)
  })

  it('falls back to 16-bit mono at the given rate for a broken header', () => {
    const m = measureWav(Buffer.alloc(44), 44 + 2 * 32_000, 16_000)
    expect(m).toMatchObject({ headerOk: false, sizesOk: false, sampleRate: 16_000, channels: 1, dataOffset: 44 })
    expect(m.durationSec).toBe(2)
    // (fileSize - 44) / (2 * sampleRate), and a sane rate when none is known
    expect(measureWav(Buffer.alloc(44), 44 + 96_000, 0).durationSec).toBe(1)
  })

  it('measures files past 4 GiB from their size, whatever the header says', () => {
    const size = 44 + 5 * GiB
    for (const head of [headerWithSizes(WAV_MAX_FIELD, WAV_MAX_FIELD), headerWithSizes(0, 0)]) {
      const m = measureWav(head, size, 48_000)
      expect(m.dataBytes).toBe(5 * GiB)
      expect(m.durationSec).toBeCloseTo((5 * GiB) / 96_000, 6)
    }
    // A header already holding the overflow marker is "right" past 4 GiB.
    expect(measureWav(headerWithSizes(WAV_MAX_FIELD, WAV_MAX_FIELD), size, 48_000).sizesOk).toBe(true)
  })

  it('handles a file shorter than its header', () => {
    expect(measureWav(Buffer.alloc(0), 0, 48_000)).toMatchObject({ dataBytes: 0, durationSec: 0, headerOk: false })
  })
})

describe('wavHeaderDestroyed / unsupported headers', () => {
  it('treats only what a crash leaves as a header to rebuild', () => {
    expect(wavHeaderDestroyed(Buffer.alloc(44), 44 + 96_000)).toBe(true) // zeros: never reached the disk
    expect(wavHeaderDestroyed(Buffer.alloc(0), 0)).toBe(true)
    expect(wavHeaderDestroyed(buildWavHeader(MONO_48K, 0).subarray(0, 20), 20)).toBe(true) // cut short
    expect(wavHeaderDestroyed(Buffer.from('not a wave file at all, just some bytes....'), 5000)).toBe(true)
    expect(wavHeaderDestroyed(headerWithSizes(0, 0), 44 + 96_000)).toBe(false)
  })

  it('marks a readable RIFF/WAVE header that is not the recorder format as unsupported', () => {
    const float = buildWavHeader(MONO_48K, 96_000)
    float.writeUInt16LE(3, 20) // IEEE float
    expect(measureWav(float, 44 + 96_000, 48_000)).toMatchObject({ headerOk: false, unsupported: true })
    // The data chunk lies beyond the bytes read (a large LIST chunk comes first).
    const list = Buffer.alloc(8)
    list.write('LIST', 0, 'ascii')
    list.writeUInt32LE(10_000, 4)
    const head = Buffer.concat([buildWavHeader(MONO_48K, 0).subarray(0, 36), list, Buffer.alloc(4096 - 44)])
    expect(measureWav(head, 20_000, 48_000)).toMatchObject({ headerOk: false, unsupported: true })
    // What a crash leaves is not unsupported: it is rebuilt.
    expect(measureWav(Buffer.alloc(44), 44 + 96_000, 48_000).unsupported).toBe(false)
    expect(measureWav(headerWithSizes(0, 0), 44 + 96_000, 48_000).unsupported).toBe(false)
  })
})

describe('parseFlacStreamInfo / flacMatches', () => {
  it('reads rate, channels, bit depth and length', () => {
    expect(parseFlacStreamInfo(flacHead(48_000, 1, 16, 144_000))).toEqual({
      sampleRate: 48_000,
      channels: 1,
      bitsPerSample: 16,
      totalSamples: 144_000,
      durationSec: 3
    })
    const long = parseFlacStreamInfo(flacHead(44_100, 2, 24, 5_000_000_000))
    expect(long).toMatchObject({ sampleRate: 44_100, channels: 2, bitsPerSample: 24, totalSamples: 5_000_000_000 })
  })

  it('rejects other files', () => {
    expect(parseFlacStreamInfo(Buffer.from('RIFF....WAVEfmt '))).toBeNull()
    expect(parseFlacStreamInfo(flacHead(48_000, 1, 16, 1).subarray(0, 30))).toBeNull()
    expect(parseFlacStreamInfo(flacHead(0, 1, 16, 1))).toBeNull()
  })

  it('accepts a FLAC within a second of its WAV', () => {
    const info = parseFlacStreamInfo(flacHead(48_000, 1, 16, 144_000))
    expect(flacMatches(info, 3)).toBe(true)
    expect(flacMatches(info, 3.9)).toBe(true)
    expect(flacMatches(info, 4.5)).toBe(false)
    expect(flacMatches(null, 3)).toBe(false)
  })
})

describe('file helpers', () => {
  let dir = ''
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'cadence-audio-files-'))
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('patches the sizes of a cut-off WAV and leaves the samples alone', async () => {
    const file = join(dir, 'cut.wav')
    const pcm = Buffer.alloc(2 * 48_000, 7)
    writeFileSync(file, Buffer.concat([headerWithSizes(0, 0), pcm]))
    const before = await readWavMeasure(file, 48_000)
    expect(before.sizesOk).toBe(false)
    await patchWavHeader(file, before)
    const after = await readWavMeasure(file, 48_000)
    expect(after).toMatchObject({ sizesOk: true, headerOk: true, durationSec: 1 })
    expect(readFileSync(file).subarray(44).equals(pcm)).toBe(true)
    expect(await probeDurationSec(file)).toBe(1)
  })

  it('rebuilds a broken header at the fallback rate', async () => {
    const file = join(dir, 'broken.wav')
    writeFileSync(file, Buffer.concat([Buffer.alloc(44), Buffer.alloc(4 * 16_000, 1)]))
    expect(await probeDurationSec(file)).toBeNull()
    const m = await readWavMeasure(file, 16_000)
    await patchWavHeader(file, m)
    const fixed = parseWavHeader(readFileSync(file).subarray(0, 44))
    expect(fixed).toMatchObject({ sampleRate: 16_000, channels: 1, bitsPerSample: 16, declaredDataBytes: 4 * 16_000 })
    expect(await probeDurationSec(file)).toBe(2)
  })

  it('never rewrites a header the recorder did not write', async () => {
    const file = join(dir, 'float.wav')
    const head = buildWavHeader(MONO_48K, 96_000)
    head.writeUInt16LE(3, 20) // IEEE float
    const bytes = Buffer.concat([head, Buffer.alloc(96_000, 5)])
    writeFileSync(file, bytes)
    const m = await readWavMeasure(file, 48_000)
    expect(m.unsupported).toBe(true)
    await expect(patchWavHeader(file, m)).rejects.toThrow(/left as it is/)
    expect(readFileSync(file).equals(bytes)).toBe(true)
  })

  it('syncFile flushes a file and leaves it as it is', async () => {
    const file = join(dir, 'sync.bin')
    writeFileSync(file, 'abc')
    await syncFile(file)
    expect(readFileSync(file, 'utf8')).toBe('abc')
    await expect(syncFile(join(dir, 'missing.bin'))).rejects.toThrow()
  })
})
