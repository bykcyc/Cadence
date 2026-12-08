import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  ASR_MODEL_IDS,
  asrEngineName,
  asrModelInfo,
  diarEngineName,
  effectiveChunking,
  effectiveQuant
} from './asr-models'

describe('speech model settings', () => {
  it('keeps the engine name of the defaults as before', () => {
    expect(asrEngineName({ asrModel: 'parakeet-v3', asrChunking: 'fixed', asrQuant: 'fp32', asrDevice: 'gpu' })).toBe('parakeet-v3')
    expect(asrEngineName({})).toBe('parakeet-v3')
  })

  it('names the experimental model, int8 on the CPU and silence chunking', () => {
    expect(asrEngineName({ asrModel: 'parakeet-v3', asrChunking: 'vad', asrDevice: 'gpu' })).toBe('parakeet-v3 vad')
    expect(asrEngineName({ asrModel: 'gigaam-v3-e2e', asrChunking: 'fixed', asrQuant: 'int8', asrDevice: 'cpu' })).toBe('gigaam-v3-e2e int8')
    expect(asrEngineName({ asrModel: 'parakeet-ultra', asrQuant: 'int8', asrDevice: 'gpu' })).toBe('parakeet-ultra')
  })

  it('GigaAM always cuts in pauses; int8 only on the CPU', () => {
    expect(effectiveChunking('gigaam-v4-e2e', 'fixed')).toBe('vad')
    expect(effectiveChunking('parakeet-v3', 'fixed')).toBe('fixed')
    expect(effectiveChunking('parakeet-v3', 'nonsense')).toBe('fixed')
    expect(effectiveQuant('gpu', 'int8')).toBe('fp32')
    expect(effectiveQuant('cpu', 'int8')).toBe('int8')
  })

  it('an unknown model id falls back to Parakeet v3', () => {
    expect(asrModelInfo('whisper').id).toBe('parakeet-v3')
    expect(asrModelInfo('gigaam-v4-e2e').nextEnv).toBe(true)
  })

  it('lists the same models as the Python worker (ml/asr_models.py)', () => {
    const py = readFileSync(resolve(__dirname, '../../ml/asr_models.py'), 'utf8')
    const ids = [...py.matchAll(/^\s+AsrModel\(\s*"([^"]+)"/gm)].map((m) => m[1])
    expect(ids.sort()).toEqual([...ASR_MODEL_IDS].sort())
  })

  it('names the speaker engines', () => {
    expect(diarEngineName('pyannote-3.1')).toBe('pyannote')
    expect(diarEngineName('community-1')).toBe('pyannote community-1')
    expect(diarEngineName('nemotron')).toBe('nemotron-3-diarization')
  })
})
