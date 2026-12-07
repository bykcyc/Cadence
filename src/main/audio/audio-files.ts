// WAV and FLAC headers for the recorder and the startup repair: the header math and parsing are
// pure (unit-tested), plus a few small file helpers. No Electron here, so tests can use it as is.
import { open } from 'node:fs/promises'

/** Size of the canonical header the recorder writes (RIFF, fmt and data chunk headers). */
export const WAV_HEADER_BYTES = 44
/** The largest size a 32-bit WAV size field can hold. */
export const WAV_MAX_FIELD = 0xffffffff
/** How far (in seconds) a FLAC's length may differ from its WAV's and still count as a full copy. */
export const FLAC_MATCH_TOLERANCE_SEC = 1

export interface PcmFormat {
  sampleRate: number
  channels: number
  bitsPerSample: number
}

export function blockAlignOf(f: PcmFormat): number {
  return f.channels * (f.bitsPerSample / 8)
}

export function byteRateOf(f: PcmFormat): number {
  return f.sampleRate * blockAlignOf(f)
}

export interface WavSizeFields {
  riffSize: number
  dataSize: number
  /** The audio is too long for 32-bit sizes (over 4 GiB, about 12.4 h at 48 kHz mono 16-bit). */
  overflow: boolean
}

/**
 * The two size fields of a WAV header for `dataBytes` of samples that start at `dataOffset`.
 * Past 4 GiB the fields cannot hold the size: both are then 0xFFFFFFFF, which ffmpeg reads as
 * "up to the end of the file". Never throws (Buffer.writeUInt32LE throws on such a size).
 */
export function wavSizeFields(dataBytes: number, dataOffset = WAV_HEADER_BYTES): WavSizeFields {
  const data = Number.isFinite(dataBytes) && dataBytes > 0 ? Math.floor(dataBytes) : 0
  const riff = dataOffset - 8 + data
  if (riff > WAV_MAX_FIELD) return { riffSize: WAV_MAX_FIELD, dataSize: WAV_MAX_FIELD, overflow: true }
  return { riffSize: riff, dataSize: data, overflow: false }
}

/** The 44-byte header of a PCM WAV holding `dataBytes` of samples. */
export function buildWavHeader(f: PcmFormat, dataBytes: number): Buffer {
  const { riffSize, dataSize } = wavSizeFields(dataBytes)
  const h = Buffer.alloc(WAV_HEADER_BYTES)
  h.write('RIFF', 0, 'ascii')
  h.writeUInt32LE(riffSize, 4)
  h.write('WAVE', 8, 'ascii')
  h.write('fmt ', 12, 'ascii')
  h.writeUInt32LE(16, 16) // PCM fmt chunk size
  h.writeUInt16LE(1, 20) // audio format = PCM
  h.writeUInt16LE(f.channels, 22)
  h.writeUInt32LE(f.sampleRate, 24)
  h.writeUInt32LE(byteRateOf(f), 28)
  h.writeUInt16LE(blockAlignOf(f), 32)
  h.writeUInt16LE(f.bitsPerSample, 34)
  h.write('data', 36, 'ascii')
  h.writeUInt32LE(dataSize, 40)
  return h
}

export interface WavHeaderInfo extends PcmFormat {
  /** Where the samples start (44 in the files the recorder writes). */
  dataOffset: number
  /** The RIFF size field as found. */
  declaredRiffSize: number
  /** The data size field as found: 0 (or 0xFFFFFFFF) when the sizes were never written. */
  declaredDataBytes: number
}

/** The PCM format and data offset from the start of a WAV file, or null when that is not a readable
 *  PCM WAV header (e.g. zeroed by a crash). `head` must reach the data chunk header. */
export function parseWavHeader(head: Buffer): WavHeaderInfo | null {
  if (head.length < 12) return null
  if (head.toString('ascii', 0, 4) !== 'RIFF' || head.toString('ascii', 8, 12) !== 'WAVE') return null
  let fmt: PcmFormat | null = null
  let pos = 12
  while (pos + 8 <= head.length) {
    const id = head.toString('ascii', pos, pos + 4)
    const size = head.readUInt32LE(pos + 4)
    const body = pos + 8
    if (id === 'fmt ') {
      if (size < 16 || body + 16 > head.length) return null
      const tag = head.readUInt16LE(body)
      const channels = head.readUInt16LE(body + 2)
      const sampleRate = head.readUInt32LE(body + 4)
      const bitsPerSample = head.readUInt16LE(body + 14)
      const pcm = tag === 1 || tag === 0xfffe
      if (!pcm || channels < 1 || channels > 8) return null
      if (sampleRate < 1000 || sampleRate > 768_000) return null
      if (![8, 16, 24, 32].includes(bitsPerSample)) return null
      fmt = { sampleRate, channels, bitsPerSample }
    } else if (id === 'data') {
      if (!fmt) return null
      return {
        ...fmt,
        dataOffset: body,
        declaredRiffSize: head.readUInt32LE(4),
        declaredDataBytes: size
      }
    }
    pos = body + size + (size % 2) // chunks are padded to an even size
  }
  return null
}

export interface WavMeasure extends PcmFormat {
  dataOffset: number
  /** Whole sample frames of audio on disk, in bytes. */
  dataBytes: number
  durationSec: number
  /** The header was readable. False: 16-bit mono at the fallback rate after 44 bytes was assumed. */
  headerOk: boolean
  /** The header's size fields already describe `dataBytes`: nothing to patch. */
  sizesOk: boolean
  /** A RIFF/WAVE header that parseWavHeader cannot read (another sample format, or chunks beyond the
   *  bytes read). A crash does not leave that, so the file is not the recorder's: never rewritten. */
  unsupported: boolean
}

/**
 * True when the start of a WAV file is what a crash can leave of the recorder's header: less than
 * a header, or no RIFF/WAVE magic (zeros: the header never reached the disk). Only such a header is
 * rebuilt; any other header that cannot be read belongs to a file the recorder did not write.
 */
export function wavHeaderDestroyed(head: Buffer, fileSize: number): boolean {
  if (fileSize < WAV_HEADER_BYTES || head.length < 12) return true
  return head.toString('ascii', 0, 4) !== 'RIFF' || head.toString('ascii', 8, 12) !== 'WAVE'
}

/**
 * What a WAV file holds, from its first bytes and its size on disk. A header whose sizes were never
 * written (a crash during the recording leaves 0) is fine: the length comes from the file size. A
 * destroyed header falls back to what the recorder writes: 16-bit mono at `fallbackRate` after 44
 * bytes. A readable RIFF/WAVE header in a format this code does not handle is marked `unsupported`.
 */
export function measureWav(head: Buffer, fileSize: number, fallbackRate: number): WavMeasure {
  const parsed = parseWavHeader(head)
  const rate = Number.isFinite(fallbackRate) && fallbackRate >= 1000 ? Math.round(fallbackRate) : 48_000
  const fmt: PcmFormat & { dataOffset: number } = parsed ?? {
    sampleRate: rate,
    channels: 1,
    bitsPerSample: 16,
    dataOffset: WAV_HEADER_BYTES
  }
  const align = blockAlignOf(fmt)
  const raw = Math.max(0, fileSize - fmt.dataOffset)
  const dataBytes = raw - (raw % align)
  const want = wavSizeFields(dataBytes, fmt.dataOffset)
  const sizesOk =
    parsed !== null &&
    parsed.declaredDataBytes === want.dataSize &&
    parsed.declaredRiffSize === want.riffSize
  return {
    sampleRate: fmt.sampleRate,
    channels: fmt.channels,
    bitsPerSample: fmt.bitsPerSample,
    dataOffset: fmt.dataOffset,
    dataBytes,
    durationSec: dataBytes / byteRateOf(fmt),
    headerOk: parsed !== null,
    sizesOk,
    unsupported: parsed === null && !wavHeaderDestroyed(head, fileSize)
  }
}

export interface FlacInfo extends PcmFormat {
  /** 0 when the encoder did not know it (a file whose writing was cut short). */
  totalSamples: number
  durationSec: number
}

/** The FLAC STREAMINFO block at the start of a file, or null when the file does not start with one. */
export function parseFlacStreamInfo(head: Buffer): FlacInfo | null {
  if (head.length < 42 || head.toString('ascii', 0, 4) !== 'fLaC') return null
  if ((head[4] & 0x7f) !== 0) return null // the first metadata block must be STREAMINFO
  if (head.readUIntBE(5, 3) < 34) return null
  const s = 8
  const sampleRate = (head[s + 10] << 12) | (head[s + 11] << 4) | (head[s + 12] >> 4)
  if (sampleRate === 0) return null
  const channels = ((head[s + 12] >> 1) & 0x07) + 1
  const bitsPerSample = (((head[s + 12] & 0x01) << 4) | (head[s + 13] >> 4)) + 1
  const totalSamples = (head[s + 13] & 0x0f) * 2 ** 32 + head.readUInt32BE(s + 14)
  return { sampleRate, channels, bitsPerSample, totalSamples, durationSec: totalSamples / sampleRate }
}

/** True when a FLAC holds as much audio as the WAV it was made from (within a second). */
export function flacMatches(info: FlacInfo | null, wavDurationSec: number): boolean {
  return info !== null && Math.abs(info.durationSec - wavDurationSec) <= FLAC_MATCH_TOLERANCE_SEC
}

/** The first `bytes` of a file and its size. */
export async function readHead(path: string, bytes = 4096): Promise<{ head: Buffer; size: number }> {
  const fh = await open(path, 'r')
  try {
    const { size } = await fh.stat()
    const buf = Buffer.alloc(Math.min(bytes, size))
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
    return { head: buf.subarray(0, bytesRead), size }
  } finally {
    await fh.close()
  }
}

export async function readWavMeasure(path: string, fallbackRate: number): Promise<WavMeasure> {
  const { head, size } = await readHead(path)
  return measureWav(head, size, fallbackRate)
}

export async function readFlacInfo(path: string): Promise<FlacInfo | null> {
  const { head } = await readHead(path, 64)
  return parseFlacStreamInfo(head)
}

/** Seconds of audio in a WAV or FLAC file; null when that cannot be read from its header. */
export async function probeDurationSec(path: string): Promise<number | null> {
  const { head, size } = await readHead(path)
  if (head.toString('ascii', 0, 4) === 'RIFF') {
    const m = measureWav(head, size, 48_000)
    return m.headerOk ? m.durationSec : null
  }
  const flac = parseFlacStreamInfo(head)
  return flac && flac.totalSamples > 0 ? flac.durationSec : null
}

/**
 * Flushes a file's contents from the OS cache to the disk. NTFS journals renames and deletes but not
 * file contents: without this, a power cut soon after could keep a rename or a delete that came later
 * and lose the contents written before it.
 */
export async function syncFile(path: string): Promise<void> {
  const fh = await open(path, 'r+') // Windows flushes only through a handle that can write
  try {
    await fh.sync()
  } finally {
    await fh.close()
  }
}

/** Write the header that `m` describes: the two size fields, or the whole header when it was broken. */
export async function patchWavHeader(path: string, m: WavMeasure): Promise<void> {
  if (m.unsupported) throw new Error('not a WAV header the recorder writes, left as it is')
  const fh = await open(path, 'r+')
  try {
    if (!m.headerOk) {
      await fh.write(buildWavHeader(m, m.dataBytes), 0, WAV_HEADER_BYTES, 0)
    } else {
      const { riffSize, dataSize } = wavSizeFields(m.dataBytes, m.dataOffset)
      const riff = Buffer.alloc(4)
      riff.writeUInt32LE(riffSize, 0)
      await fh.write(riff, 0, 4, 4)
      const data = Buffer.alloc(4)
      data.writeUInt32LE(dataSize, 0)
      await fh.write(data, 0, 4, m.dataOffset - 4)
    }
  } finally {
    await fh.close()
  }
}
