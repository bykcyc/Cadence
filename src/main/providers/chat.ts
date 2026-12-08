import { getSettings } from '../settings'
import type { AppSettings, NotesProvider } from '@shared/types'
import { currentApiKey, currentModel } from '@shared/notes'
import {
  contextOverflow,
  customChatEndpoint,
  customServerLabel,
  requestTokens,
  llmSetupProblem,
  type CloudProvider
} from '@shared/llm'
import { mt } from '../i18n'
import { log } from '../logger'
import {
  captionKey,
  describeRequestError,
  httpErrorText,
  isCutOff,
  logSafeBody,
  providerLabel,
  replyFailure,
  requestErrorText,
  truncatedText,
  type ErrorText
} from './llm-errors'
import { contentText, stripThinking } from './reply'

/** The chat completions address of each cloud LLM provider (notes, titles, dictation polish). The
 *  custom provider's address comes from the settings (chatEndpoint). */
export const CHAT_ENDPOINTS: Record<CloudProvider, string> = {
  deepseek: 'https://api.deepseek.com/chat/completions',
  openrouter: 'https://openrouter.ai/api/v1/chat/completions',
  mistral: 'https://api.mistral.ai/v1/chat/completions'
}

/** Time limits of one request. A server on the user's own computer can be slow (a model on the CPU,
 *  a long prompt to read first), so it gets far more. Node's fetch also gives up when no reply header
 *  or no new piece of the reply comes for 5 minutes, whatever these are. */
export const CHAT_TIMEOUT_MS = 180_000
export const CHAT_TIMEOUT_CUSTOM_MS = 900_000
export const NOTES_TIMEOUT_MS = 600_000
export const NOTES_TIMEOUT_CUSTOM_MS = 1_800_000

/** Where a request goes and with what: the provider in the settings, checked. */
export interface LlmTarget {
  provider: NotesProvider
  /** How messages and main.log name it: "DeepSeek", or the host of a custom server
   *  ("localhost:11434"). The llm-errors functions take it in place of a provider id. */
  label: string
  endpoint: string
  /** Null for a custom server without a key: no Authorization header is sent. */
  apiKey: string | null
  model: string
  custom: boolean
}

/** The chat completions address of the provider in the settings; null for a custom server without a
 *  usable address. */
export function chatEndpoint(s: Pick<AppSettings, 'notesProvider' | 'customLlmUrl'>): string | null {
  if (s.notesProvider === 'custom') return customChatEndpoint(s.customLlmUrl)
  return CHAT_ENDPOINTS[s.notesProvider] ?? null
}

/** The provider in the settings, ready for a request. Throws the message of what is missing: the
 *  server address (custom), the API key (every cloud provider) or the model. */
export function llmTarget(s: AppSettings): LlmTarget {
  const apiKey = currentApiKey(s)
  const model = currentModel(s).trim()
  const problem = llmSetupProblem(s, apiKey, model)
  if (problem) throw new Error(mt(problem))
  const custom = s.notesProvider === 'custom'
  return {
    provider: s.notesProvider,
    label: custom ? customServerLabel(s.customLlmUrl) : s.notesProvider,
    endpoint: chatEndpoint(s) as string,
    apiKey,
    model,
    custom
  }
}

/** The headers of a chat request: the key only when there is one. */
export function chatHeaders(target: LlmTarget): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    ...(target.apiKey ? { Authorization: `Bearer ${target.apiKey}` } : {}),
    'X-Title': 'Cadence'
  }
}

/** A custom server's context check before a request: throws when the messages plus the room for the
 *  reply are longer than the context set in Settings (the server would cut the text silently, Ollama
 *  from its beginning). */
export function checkContext(s: AppSettings, parts: string[], replyTokens: number): void {
  const over = contextOverflow(s, requestTokens(parts, replyTokens))
  if (!over) return
  log('warn', `chat: request of about ${over.tokens} tokens is longer than the server context of ${over.context}`)
  throw Object.assign(new Error(mt('llm.errContext', { tokens: over.tokens, context: over.context })), {
    caption: mt('llm.capContext')
  })
}

/** The error for a mapped failure: the full message (notification, Notes, main.log) plus `caption`,
 *  its short form for the dictation overlay ("DeepSeek: no balance"). `label` is a provider id or
 *  a custom server's host. */
export function llmError(label: string, text: ErrorText): Error & { caption: string } {
  return Object.assign(new Error(mt(text.key, text.vars).trim()), {
    caption: mt(captionKey(text.key), { provider: providerLabel(label) })
  })
}

/** A request that got no usable reply (timeout, lost network): a clean message for the user, the
 *  technical detail for main.log. Other errors keep their own message. */
function requestFailure(label: string, e: unknown): Error {
  log('warn', `${label} request failed: ${describeRequestError(e)}`)
  const text = requestErrorText(label, e)
  if (text) return llmError(label, text)
  return e instanceof Error ? e : new Error(String(e))
}

/** Fields that turn a model's thinking off, as the common local servers read them: Ollama
 *  (reasoning_effort "none"), and llama.cpp, vLLM and SGLang (chat_template_kwargs, for Qwen 3 and
 *  similar templates). A server that does not know one ignores it; one that refuses the request
 *  for it (400) is asked again without them. */
export const NO_REASONING = {
  reasoning_effort: 'none',
  chat_template_kwargs: { enable_thinking: false }
} as const

/** The fields that turn a model's thinking off at each provider, for the notes' second try after the
 *  model thought without end (jobs/notes.ts). DeepSeek: thinking.type "disabled" (it wins over
 *  reasoning_effort); OpenRouter: reasoning.effort "none"; Mistral: reasoning_effort "none" (models
 *  that always think, such as Mistral Large 4, refuse it with a 400); a custom server: NO_REASONING. */
export function noReasoningFields(provider: NotesProvider): Record<string, unknown> {
  switch (provider) {
    case 'deepseek':
      return { thinking: { type: 'disabled' } }
    case 'openrouter':
      return { reasoning: { effort: 'none' } }
    case 'mistral':
      return { reasoning_effort: 'none' }
    default:
      return { ...NO_REASONING }
  }
}

export interface ChatOptions {
  temperature?: number
  system?: string
  maxTokens?: number
  /** Ask the model not to think first (titles, dictation polish). Sent to custom servers only: the
   *  cloud providers' models in use answer directly or keep their thinking apart. */
  noReasoning?: boolean
  /** Room for the reply in the context check of a custom server, in tokens. Default: as long as
   *  the prompt (polish and translate give back about the text they get). */
  replyTokens?: number
}

/** Single-prompt chat completion via the configured provider (OpenAI-compatible).
 *  Passing `system` keeps the instructions in a separate, stable message so the provider
 *  can cache that prefix across calls (DeepSeek does this automatically) — faster repeats.
 *  A reply cut off at the model's output limit is an error, never a shorter text. */
export async function chatComplete(prompt: string, opts: ChatOptions = {}): Promise<string> {
  const s = getSettings()
  const target = llmTarget(s)
  const { label } = target
  if (target.custom) {
    checkContext(s, opts.system ? [opts.system, prompt] : [prompt], opts.replyTokens ?? requestTokens([prompt], 0))
  }
  // Diagnostic: exactly which key tail / model this request uses (last-4 only; same as providers log).
  const key = target.apiKey
  log('info', `chat: provider=${s.notesProvider}${target.custom ? ` server=${label}` : ''} model=${target.model} keyTail=${key ? `…${key.slice(-4)}` : 'none'} keyLen=${key?.length ?? 0}`)
  const messages = opts.system
    ? [
        { role: 'system', content: opts.system },
        { role: 'user', content: prompt }
      ]
    : [{ role: 'user', content: prompt }]
  const noReasoning = opts.noReasoning === true && target.custom
  const send = (withNoReasoning: boolean): Promise<Response> =>
    fetch(target.endpoint, {
      method: 'POST',
      headers: chatHeaders(target),
      body: JSON.stringify({
        model: target.model,
        messages,
        temperature: opts.temperature ?? 0.3,
        ...(opts.maxTokens ? { max_tokens: opts.maxTokens } : {}),
        ...(withNoReasoning ? NO_REASONING : {}),
        stream: false
      }),
      signal: AbortSignal.timeout(target.custom ? CHAT_TIMEOUT_CUSTOM_MS : CHAT_TIMEOUT_MS)
    })
  let res: Response
  try {
    res = await send(noReasoning)
    if (noReasoning && res.status === 400) {
      // A server that checks every field strictly may refuse the thinking switch: once more without.
      const detail = await res.text().catch(() => '')
      log('warn', `${label} refused the request with the thinking switch (400: ${logSafeBody(detail, 200)}): sending it without`)
      res = await send(false)
    }
  } catch (e) {
    throw requestFailure(label, e)
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    // Keep the raw provider response in the log (it names the rejected key / exact reason; a
    // moderation excerpt of the user's text is left out), but show the user a clean, actionable
    // message — a bare "deepseek API 401: {json}" in the overlay just reads as "something's broken".
    // 402 = no balance, 403 = a refusal (content filter, spending limit), 429 = rate limit, 5xx = the provider.
    log('warn', `${label} API ${res.status}: ${logSafeBody(detail)}`)
    throw llmError(label, httpErrorText(label, res.status, detail))
  }
  let data: { choices?: { message?: { content?: unknown }; finish_reason?: unknown }[] } | null
  try {
    data = (await res.json()) as typeof data
  } catch (e) {
    if (e instanceof SyntaxError) {
      // Never log the parser's message: it quotes the reply, which can hold the user's text.
      log('warn', `${label} sent a reply that is not valid JSON`)
      throw new Error(mt('llm.errEmpty'))
    }
    throw requestFailure(label, e) // the connection dropped while reading the reply
  }
  // A failure can also come inside a 200 reply (an error object, or a finish_reason such as
  // content_filter). The text next to it is cut off: the raw transcript is used instead.
  const failed = replyFailure(label, data)
  if (failed) {
    log('warn', `${label} reply failed: ${failed.detail}`)
    throw llmError(label, failed.text)
  }
  // The model stopped at its output limit: the text is real but its end is missing. A polished
  // dictation without its last sentence, or half a title, must not pass as the answer.
  const finish = data?.choices?.[0]?.finish_reason
  if (isCutOff(finish)) {
    log('warn', `${label} reply cut off: finish_reason=${String(finish)}`)
    throw llmError(label, truncatedText(label))
  }
  // A string, or a list of chunks (Mistral's reasoning models put their thinking in front). A local
  // model that thinks anyway may put its thinking in the text, in <think> tags: left out.
  const content = stripThinking(contentText(data?.choices?.[0]?.message?.content)).trim()
  if (!content) throw new Error(mt('llm.errEmpty'))
  return content
}
