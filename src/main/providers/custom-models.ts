// The model list of the user's own OpenAI-compatible server, for the model picker: GET /v1/models
// ({"data":[{"id":"qwen3:8b"}, ...]}), which Ollama, LM Studio, llama.cpp and vLLM all answer.
import type { LlmModelInfo } from '@shared/types'
import { cleanSecret } from '@shared/notes'
import { customModelsEndpoint, customServerLabel } from '@shared/llm'
import { getSettings } from '../settings'
import { log } from '../logger'
import { describeRequestError } from './llm-errors'

/** The models of a /v1/models reply, sorted by id. A context length is kept when the server names
 *  one (LM Studio: max_context_length; vLLM: max_model_len; some proxies: context_length). */
export function parseModelList(data: unknown): LlmModelInfo[] {
  const list = data && typeof data === 'object' ? (data as { data?: unknown }).data : null
  if (!Array.isArray(list)) return []
  const seen = new Set<string>()
  const models: LlmModelInfo[] = []
  for (const m of list) {
    const item = m && typeof m === 'object' ? (m as Record<string, unknown>) : null
    const id = typeof item?.id === 'string' ? item.id.trim() : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    const ctx = [item?.context_length, item?.max_context_length, item?.max_model_len].find(
      (v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0
    )
    models.push({ id, name: id, contextLength: ctx ?? null, promptPrice: null, completionPrice: null })
  }
  return models.sort((a, b) => a.id.localeCompare(b.id))
}

/** The models of the custom server in the settings, or the reason there are none. */
export async function customModels(): Promise<{ models?: LlmModelInfo[]; error?: string }> {
  const s = getSettings()
  const url = customModelsEndpoint(s.customLlmUrl)
  if (!url) return { error: 'no server address' }
  const key = cleanSecret(s.notesApiKeys?.custom)
  try {
    const res = await fetch(url, {
      headers: key ? { Authorization: `Bearer ${key}` } : {},
      signal: AbortSignal.timeout(20_000)
    })
    if (!res.ok) return { error: `HTTP ${res.status}` }
    const models = parseModelList(await res.json())
    return models.length ? { models } : { error: 'the server lists no models' }
  } catch (e) {
    log('warn', `models: ${customServerLabel(s.customLlmUrl)}: ${describeRequestError(e)}`)
    return { error: e instanceof Error ? e.message : String(e) }
  }
}
