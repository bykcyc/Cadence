import { describe, it, expect, afterAll } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { STAMP_FILE, constraintsDigest, judgeVenv, readStamp, writeStamp, type EnvStamp, type VenvCheck } from './venv-stamp'

const root = mkdtempSync(join(tmpdir(), 'cadence-venv-stamp-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

let n = 0
function newVenv(): string {
  const dir = join(root, `v${++n}`)
  mkdirSync(dir)
  return dir
}

const expected: EnvStamp = { set: 'onnx-gpu', digest: constraintsDigest('onnx-asr==0.12.0\n'), app: '0.2.23' }

describe('constraintsDigest', () => {
  it('is the same for CRLF and LF, and differs for other pins', () => {
    expect(constraintsDigest('a==1\r\nb==2\r\n')).toBe(constraintsDigest('a==1\nb==2\n'))
    expect(constraintsDigest('a==1\n')).not.toBe(constraintsDigest('a==2\n'))
    expect(constraintsDigest('a==1\n')).toMatch(/^[0-9a-f]{16}$/)
  })
})

describe('stamps', () => {
  it('writes and reads a stamp, and reads nothing from a missing or broken one', () => {
    const dir = newVenv()
    expect(readStamp(dir)).toBeNull()
    writeStamp(dir, expected)
    expect(readStamp(dir)).toEqual(expected)
    writeFileSync(join(dir, STAMP_FILE), '{"set": "onnx-gpu", "dig')
    expect(readStamp(dir)).toBeNull()
    writeFileSync(join(dir, STAMP_FILE), JSON.stringify({ set: 'onnx-gpu' }))
    expect(readStamp(dir)).toBeNull()
    expect(JSON.parse(readFileSync(join(dir, STAMP_FILE), 'utf8'))).toEqual({ set: 'onnx-gpu' })
  })
})

describe('judgeVenv', () => {
  const never = async (): Promise<VenvCheck> => {
    throw new Error('works() must not run here')
  }
  const yes = async (): Promise<VenvCheck> => 'ok'
  const no = async (): Promise<VenvCheck> => 'broken'
  const unknown = async (): Promise<VenvCheck> => 'unknown'

  it('uses an environment built from the current constraints that works', async () => {
    expect(await judgeVenv({ hasPython: true, stamp: { ...expected, app: 'older' }, expected, works: yes })).toBe('ready')
    // Broken since (an antivirus quarantined a file): rebuilt.
    expect(await judgeVenv({ hasPython: true, stamp: expected, expected, works: no })).toBe('rebuild')
  })

  it('keeps a working environment made before stamps, and never rebuilds it', async () => {
    expect(await judgeVenv({ hasPython: true, stamp: null, expected, works: yes })).toBe('legacy')
  })

  it('never rebuilds on a check that could not tell (Python did not run)', async () => {
    expect(await judgeVenv({ hasPython: true, stamp: null, expected, works: unknown })).toBe('legacy')
    expect(await judgeVenv({ hasPython: true, stamp: expected, expected, works: unknown })).toBe('ready')
  })

  it('rebuilds one that is missing, broken, cut short or built for other versions', async () => {
    expect(await judgeVenv({ hasPython: false, stamp: expected, expected, works: never })).toBe('rebuild')
    expect(await judgeVenv({ hasPython: true, stamp: null, expected, works: no })).toBe('rebuild')
    expect(await judgeVenv({ hasPython: true, stamp: { ...expected, digest: 'other' }, expected, works: never })).toBe(
      'rebuild'
    )
    expect(await judgeVenv({ hasPython: true, stamp: { ...expected, set: 'onnx-cpu' }, expected, works: never })).toBe(
      'rebuild'
    )
  })
})

describe('shipped constraints files', () => {
  it('pin every package exactly, with the versions the plan fixes', () => {
    const read = (set: string): string[] =>
      readFileSync(join(__dirname, '..', '..', 'ml', `constraints-${set}.txt`), 'utf8')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#'))
    for (const set of ['onnx-gpu', 'onnx-cpu', 'diarization']) {
      const lines = read(set)
      expect(lines.length, set).toBeGreaterThan(10)
      for (const l of lines) expect(l, `${set}: ${l}`).toMatch(/^[A-Za-z0-9._-]+==[A-Za-z0-9.+]+$/)
    }
    expect(read('onnx-gpu')).toEqual(expect.arrayContaining(['onnx-asr==0.12.0', 'onnxruntime-gpu==1.23.2']))
    expect(read('onnx-cpu')).toEqual(expect.arrayContaining(['onnx-asr==0.12.0', 'onnxruntime==1.23.2']))
    const diar = read('diarization')
    expect(diar).toEqual(expect.arrayContaining(['pyannote-audio==3.4.0', 'torch==2.6.0+cu124', 'torchaudio==2.6.0+cu124']))
    expect(diar.find((l) => l.startsWith('numpy=='))).toMatch(/^numpy==1\./)
    expect(diar.find((l) => l.startsWith('huggingface-hub=='))).toMatch(/^huggingface-hub==0\./)
    expect(diar.some((l) => /^nemo/i.test(l) || l.startsWith('python-multipart'))).toBe(false)
  })
})
