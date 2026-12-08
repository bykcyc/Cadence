import { describe, it, expect } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  NEMO_SPEECH_ASSETS,
  assetUrl,
  checkDownload,
  findExe,
  installedExe,
  installDir,
  parseRttm,
  pickNemotronModel,
  progressOf
} from './nemo-speech'

describe('parseRttm', () => {
  it('reads SPEAKER lines and skips the rest', () => {
    const text = [
      ';; comment',
      'SPEAKER meeting 1 12.50 3.25 <NA> <NA> speaker_1 <NA> <NA>',
      'SPEAKER meeting 1 0.00 4.00 <NA> <NA> speaker_0 <NA> <NA>',
      'SPKR-INFO meeting 1 <NA> <NA> <NA> unknown speaker_0 <NA> <NA>',
      'SPEAKER meeting 1 bad 1.0 <NA> <NA> speaker_2 <NA> <NA>',
      'SPEAKER meeting 1 20 0 <NA> <NA> speaker_2 <NA> <NA>',
      ''
    ].join('\r\n')
    expect(parseRttm(text)).toEqual([
      { start: 0, end: 4, speaker: 'speaker_0' },
      { start: 12.5, end: 15.75, speaker: 'speaker_1' }
    ])
  })
})

describe('pickNemotronModel', () => {
  it('finds the model in a list of objects by its repo id', () => {
    const json = {
      diarization: [
        { name: 'sortformer-v2', repo: 'nvidia/diar_streaming_sortformer_4spk-v2', aliases: ['sortformer'] },
        { name: 'nemotron-3-diarization', repo: 'nvidia/Nemotron-3-Diarization-GGUF', aliases: ['nemotron-diar'] }
      ]
    }
    expect(pickNemotronModel(json)).toBe('nvidia/Nemotron-3-Diarization-GGUF')
  })

  it('falls back to an alias, and is null without the model', () => {
    expect(pickNemotronModel([{ aliases: ['nemotron-3-diarization', 'n3d'] }])).toBe('nemotron-3-diarization')
    expect(pickNemotronModel({ models: [{ repo: 'nvidia/parakeet' }] })).toBeNull()
    expect(pickNemotronModel('nope')).toBeNull()
  })
})

describe('download checks', () => {
  it('pins both Windows builds of the release with a SHA-256', () => {
    for (const a of Object.values(NEMO_SPEECH_ASSETS)) {
      expect(a.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(assetUrl(a)).toMatch(/^https:\/\/github\.com\/NVIDIA\/NeMo-Speech\.cpp\/releases\/download\/v0\.3\.1\//)
    }
  })

  it('refuses a wrong size or hash', () => {
    const a = NEMO_SPEECH_ASSETS.cpu
    expect(checkDownload(a, a.size, a.sha256.toUpperCase())).toBeNull()
    expect(checkDownload(a, a.size - 1, a.sha256)).toMatch(/bytes/)
    expect(checkDownload(a, a.size, '0'.repeat(64))).toMatch(/SHA-256/)
  })
})

describe('install folder', () => {
  it('finds the exe in a top folder, and trusts only a stamped install', () => {
    const root = mkdtempSync(join(tmpdir(), 'nemo-'))
    try {
      const dir = installDir(root, 'cpu')
      mkdirSync(join(dir, 'nemo-speech-0.3.1', 'bin'), { recursive: true })
      writeFileSync(join(dir, 'nemo-speech-0.3.1', 'bin', 'nemo-speech.exe'), '')
      expect(findExe(dir)).toMatch(/nemo-speech\.exe$/)
      expect(installedExe(root, 'cpu')).toBeNull()
      writeFileSync(join(dir, 'cadence-nemo-speech.json'), JSON.stringify({ sha256: NEMO_SPEECH_ASSETS.cpu.sha256 }))
      expect(installedExe(root, 'cpu')).toMatch(/nemo-speech\.exe$/)
      writeFileSync(join(dir, 'cadence-nemo-speech.json'), JSON.stringify({ sha256: 'other' }))
      expect(installedExe(root, 'cpu')).toBeNull()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('progressOf', () => {
  it('reads a percentage', () => {
    expect(progressOf('diarize [=====>   ] 42%')).toBeCloseTo(0.42)
    expect(progressOf('100 %')).toBe(1)
    expect(progressOf('loaded in 300 ms')).toBeNull()
    expect(progressOf('250%')).toBeNull()
  })
})
