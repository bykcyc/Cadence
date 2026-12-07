import { createWriteStream, openSync, fstatSync, writeSync, closeSync, type WriteStream } from 'node:fs'
import { open } from 'node:fs/promises'
import { basename } from 'node:path'
import { log } from '../logger'
import { WAV_HEADER_BYTES, blockAlignOf, buildWavHeader, wavSizeFields, type PcmFormat } from './audio-files'

/** How long closing the file may take before the track counts as failed (a stuck network drive). */
const CLOSE_TIMEOUT_MS = 30_000

/**
 * Streaming 16-bit PCM WAV writer.
 * Writes a 44-byte header with placeholder sizes, appends PCM as it arrives,
 * then patches the two size fields on finalize. Crash-safe enough that a partial
 * file can still be repaired later from its data length (see jobs/recover.ts).
 */
export class WavWriter {
  private stream: WriteStream | null = null
  private dataBytes = 0
  private finalized = false
  private closing: Promise<void> | null = null
  /** First failure of this track (a write error such as a full disk, or a failed close). */
  private error: Error | null = null
  /** That failure was the file's stream failing (a write, also one that came out only at the close,
   *  or the opening of the file), not the close itself: the file ends where it stopped. */
  private streamFailed = false
  private overflowLogged = false
  /** Told once, at the first failure while the track is still being written (not once its close has
   *  begun): the recorder tells the user that the track saves nothing more. */
  onFail: ((error: Error) => void) | null = null

  constructor(
    public readonly filePath: string,
    private readonly sampleRate: number,
    private readonly channels = 1,
    private readonly bitDepth = 16
  ) {}

  private get format(): PcmFormat {
    return { sampleRate: this.sampleRate, channels: this.channels, bitsPerSample: this.bitDepth }
  }

  start(): void {
    const stream = createWriteStream(this.filePath)
    // Without a listener a write error (disk full, drive gone) is an uncaught exception, and the
    // recording would carry on as if the track were fine. Also after Stop: see writeError.
    stream.on('error', (e) => this.fail(e, 'write'))
    this.stream = stream
    stream.write(buildWavHeader(this.format, 0))
  }

  /** Marks the track as failed, once, with a line in main.log. Later chunks are dropped. 'write': the
   *  file's stream failed, whenever that came out (see writeError); 'close': the close itself did. */
  private fail(e: unknown, kind: 'write' | 'close'): void {
    if (this.error) return
    this.error = e instanceof Error ? e : new Error(String(e))
    this.streamFailed = kind === 'write'
    log(
      'error',
      `recorder: writing ${basename(this.filePath)} failed after ${this.durationSec.toFixed(1)} s of audio, the track stops there:`,
      this.error.message
    )
    if (this.finalized) return // at the close: the finalize logs and handles it
    try {
      this.onFail?.(this.error)
    } catch {
      // a listener's problem must not turn a logged write error into an uncaught one
    }
  }

  write(chunk: Buffer): void {
    if (!this.stream || this.finalized || this.error) return
    this.dataBytes += chunk.length
    this.stream.write(chunk)
  }

  get bytesWritten(): number {
    return this.dataBytes
  }

  /** True when this track's file could not be written or closed cleanly. */
  get failed(): boolean {
    return this.error !== null
  }

  /** The write failure that stopped this track's file (a full disk, a drive that went away), or null:
   *  its file ends there (at durationSec, once finalized). Also one that came out only after Stop:
   *  chunks still queued then that could not be flushed, or the 'error' of an earlier write, which the
   *  stream emits only once it has closed its file. A failure of the close itself is not one (the
   *  header could not be patched, or the close took over CLOSE_TIMEOUT_MS): the file then holds
   *  what the stream wrote. */
  get writeError(): Error | null {
    return this.streamFailed ? this.error : null
  }

  /** Duration in seconds from bytes written (after finalize: from what is on disk). */
  get durationSec(): number {
    return this.dataBytes / (this.sampleRate * blockAlignOf(this.format))
  }

  /**
   * Closes the file and writes the real sizes into its header. Never rejects: a failure is logged
   * and marks the track as failed (its WAV keeps what reached the disk, and the startup repair can
   * fix its header). Every call waits for the same close.
   */
  finalize(): Promise<void> {
    this.closing ??= this.close()
    return this.closing
  }

  private async close(): Promise<void> {
    this.finalized = true
    const stream = this.stream
    if (!stream) return
    const ended = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), CLOSE_TIMEOUT_MS)
      // Also called (with an error) when the stream has failed: it never waits forever on that.
      // That is a write failure, as while recording: the last chunks could not be flushed, or an
      // earlier write failed and its 'error' comes only once the stream has closed its file, maybe
      // after this close. Taken here, before the file is measured, with the stream's own error (the
      // one passed after an earlier failure only says that the stream was destroyed).
      stream.end((err?: Error | null) => {
        clearTimeout(timer)
        if (err) this.fail(stream.errored ?? err, 'write')
        resolve(true)
      })
    })
    if (!ended) {
      this.fail(new Error(`closing the file took over ${CLOSE_TIMEOUT_MS / 1000} s`), 'close')
      return
    }
    try {
      const fh = await open(this.filePath, 'r+')
      try {
        // The real length on disk: a failed stream wrote less than it was given.
        const size = (await fh.stat()).size
        const align = blockAlignOf(this.format)
        const onDisk = Math.max(0, size - WAV_HEADER_BYTES)
        this.dataBytes = onDisk - (onDisk % align)
        const { riffSize, dataSize, overflow } = wavSizeFields(this.dataBytes)
        if (overflow) this.logOverflow()
        const riff = Buffer.alloc(4)
        riff.writeUInt32LE(riffSize, 0)
        await fh.write(riff, 0, 4, 4)
        const data = Buffer.alloc(4)
        data.writeUInt32LE(dataSize, 0)
        await fh.write(data, 0, 4, 40)
      } finally {
        await fh.close()
      }
    } catch (e) {
      this.fail(e, 'close')
    }
  }

  /**
   * Writes the sizes of what has reached the disk so far into the header, synchronously, without
   * closing anything: for Windows ending the session, when the process may be killed before any
   * asynchronous write completes. Best-effort; the startup repair recomputes the sizes anyway.
   */
  patchHeaderSync(): void {
    if (this.finalized || !this.stream) return
    try {
      const fd = openSync(this.filePath, 'r+')
      try {
        const align = blockAlignOf(this.format)
        const onDisk = Math.max(0, fstatSync(fd).size - WAV_HEADER_BYTES)
        const { riffSize, dataSize, overflow } = wavSizeFields(onDisk - (onDisk % align))
        if (overflow) this.logOverflow()
        const b = Buffer.alloc(8)
        b.writeUInt32LE(riffSize, 0)
        b.writeUInt32LE(dataSize, 4)
        writeSync(fd, b, 0, 4, 4)
        writeSync(fd, b, 4, 4, 40)
      } finally {
        closeSync(fd)
      }
    } catch (e) {
      log('warn', `recorder: could not update the header of ${basename(this.filePath)}:`, e instanceof Error ? e.message : String(e))
    }
  }

  private logOverflow(): void {
    if (this.overflowLogged) return
    this.overflowLogged = true
    log(
      'warn',
      `recorder: ${basename(this.filePath)} holds ${(this.dataBytes / 2 ** 30).toFixed(2)} GiB of audio, more than a WAV header can describe: its sizes are written as 0xFFFFFFFF (read to the end of the file)`
    )
  }
}
