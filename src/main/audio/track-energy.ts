import { spawn } from 'node:child_process'
import { FRAME_SEC } from '../track-speakers'

const RATE = 16000

/**
 * The power of each FRAME_SEC frame of an audio file (mean square of samples in -1..1, mono), for
 * the two-track speaker split (track-speakers.ts). ffmpeg decodes it to 16 kHz 32-bit float and the
 * samples are summed as they stream: an hour is 230 MB of samples, never held at once. Rejects when
 * ffmpeg fails or runs past `timeoutMs`.
 */
export function filePowers(ffmpeg: string, file: string, timeoutMs: number): Promise<Float64Array> {
  return new Promise((resolve, reject) => {
    const frame = Math.round(RATE * FRAME_SEC)
    const powers: number[] = []
    let sum = 0
    let count = 0
    let rest: Buffer = Buffer.alloc(0)
    let stderr = ''
    let settled = false
    const done = (err: Error | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) reject(err)
      else {
        if (count > 0) powers.push(sum / count)
        resolve(Float64Array.from(powers))
      }
    }
    const child = spawn(
      ffmpeg,
      ['-v', 'error', '-nostdin', '-i', file, '-ac', '1', '-ar', String(RATE), '-f', 'f32le', '-'],
      { windowsHide: true }
    )
    const timer = setTimeout(() => {
      child.kill()
      done(new Error(`ffmpeg took longer than ${Math.round(timeoutMs / 1000)} s reading the track`))
    }, timeoutMs)
    child.stdout.on('data', (chunk: Buffer) => {
      const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk
      const whole = buf.length - (buf.length % 4)
      for (let i = 0; i < whole; i += 4) {
        const v = buf.readFloatLE(i)
        sum += v * v
        if (++count === frame) {
          powers.push(sum / count)
          sum = 0
          count = 0
        }
      }
      rest = buf.subarray(whole)
    })
    child.stderr.on('data', (c: Buffer) => {
      if (stderr.length < 2000) stderr += c.toString()
    })
    child.on('error', (e) => done(e))
    child.on('close', (code) => {
      if (code === 0) done(null)
      else done(new Error(`ffmpeg exited with code ${code}: ${stderr.trim().slice(0, 300)}`))
    })
  })
}
