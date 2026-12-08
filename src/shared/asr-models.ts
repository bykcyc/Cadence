/**
 * Speech models and speaker-detection engines the app can use (keep the models in step with
 * ml/asr_models.py). Parakeet v3 and pyannote 3.1 are the defaults; the rest are experimental, opt-in
 * candidates until the evaluation on the user's own meetings (scripts/eval) picks a winner.
 */

export type AsrModelId = 'parakeet-v3' | 'gigaam-v3-e2e' | 'gigaam-v4-e2e' | 'parakeet-ultra'

/** How long audio is cut before recognition: 'fixed' = blindly every 120 s (the old path), 'vad' =
 *  only in pauses found by Silero VAD. GigaAM always uses 'vad' (it takes at most 30 s). */
export type AsrChunking = 'fixed' | 'vad'

/** Weights of the speech model on the CPU. int8 is never used on the GPU (it lost words there). */
export type AsrQuant = 'fp32' | 'int8'

export type DiarEngine = 'pyannote-3.1' | 'community-1' | 'nemotron'

export interface AsrModelInfo {
  id: AsrModelId
  /** i18n key of its name in Settings. */
  labelKey: string
  /** Runs in the "next" environment (onnx-asr from git), for testing only. */
  nextEnv: boolean
  /** Always cut in pauses. */
  needsVad: boolean
  /** Not tested on the user's meetings yet: shown as experimental. */
  experimental: boolean
  /** Name in the transcript's "engine" field. */
  engineName: string
}

export const ASR_MODELS: readonly AsrModelInfo[] = [
  { id: 'parakeet-v3', labelKey: 'asrModel.parakeet', nextEnv: false, needsVad: false, experimental: false, engineName: 'parakeet-v3' },
  { id: 'gigaam-v3-e2e', labelKey: 'asrModel.gigaam', nextEnv: false, needsVad: true, experimental: true, engineName: 'gigaam-v3-e2e' },
  { id: 'gigaam-v4-e2e', labelKey: 'asrModel.gigaamV4', nextEnv: true, needsVad: true, experimental: true, engineName: 'gigaam-v4-e2e' },
  { id: 'parakeet-ultra', labelKey: 'asrModel.parakeetUltra', nextEnv: false, needsVad: false, experimental: true, engineName: 'parakeet-ultra' }
]

export const ASR_MODEL_IDS: readonly AsrModelId[] = ASR_MODELS.map((m) => m.id)
export const DEFAULT_ASR_MODEL: AsrModelId = 'parakeet-v3'
export const ASR_CHUNKINGS: readonly AsrChunking[] = ['fixed', 'vad']
export const ASR_QUANTS: readonly AsrQuant[] = ['fp32', 'int8']
export const DIAR_ENGINES: readonly DiarEngine[] = ['pyannote-3.1', 'community-1', 'nemotron']
export const DEFAULT_DIAR_ENGINE: DiarEngine = 'pyannote-3.1'

export function asrModelInfo(id: unknown): AsrModelInfo {
  return ASR_MODELS.find((m) => m.id === id) ?? ASR_MODELS[0]
}

/** The chunking a model really gets. */
export function effectiveChunking(model: unknown, chunking: unknown): AsrChunking {
  return asrModelInfo(model).needsVad || chunking === 'vad' ? 'vad' : 'fixed'
}

/** The quantization a model really gets on a device. */
export function effectiveQuant(device: unknown, quant: unknown): AsrQuant {
  return device !== 'gpu' && quant === 'int8' ? 'int8' : 'fp32'
}

/** The speech engine part of a transcript's "engine" field: "parakeet-v3" for the defaults (as
 *  before), with the model, the quantization and the chunking when they differ. */
export function asrEngineName(s: { asrModel?: unknown; asrChunking?: unknown; asrQuant?: unknown; asrDevice?: unknown }): string {
  const info = asrModelInfo(s.asrModel)
  const parts = [info.engineName]
  if (effectiveQuant(s.asrDevice, s.asrQuant) === 'int8') parts.push('int8')
  if (!info.needsVad && effectiveChunking(s.asrModel, s.asrChunking) === 'vad') parts.push('vad')
  return parts.join(' ')
}

/** The speaker part of a transcript's "engine" field. */
export function diarEngineName(engine: DiarEngine): string {
  if (engine === 'community-1') return 'pyannote community-1'
  if (engine === 'nemotron') return 'nemotron-3-diarization'
  return 'pyannote'
}
