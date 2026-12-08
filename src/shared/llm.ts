// The LLM provider in use, without side effects (main and the window both use it): where its chat
// requests go, what it still needs before a request, and a rough token count for the context check
// of a server the user runs (Ollama, LM Studio, llama.cpp, vLLM, or any OpenAI-compatible service).
import type { AppSettings, NotesProvider, PublicSettings } from './types'

/** The providers with a fixed address. 'custom' is the user's own OpenAI-compatible server. */
export type CloudProvider = Exclude<NotesProvider, 'custom'>

/** The context of a custom server when none is set: what Ollama and LM Studio use unless it is
 *  raised (Ollama cuts a longer prompt silently, from its beginning). */
export const DEFAULT_CUSTOM_CONTEXT = 4096
/** The smallest and largest context the settings accept, in tokens. */
export const MIN_CUSTOM_CONTEXT = 1024
export const MAX_CUSTOM_CONTEXT = 2_000_000

/** The chat completions address of a custom server from what the user typed: "/chat/completions" is
 *  added to the base address (the way OpenAI's own clients do it), and "/v1" in front of it when the
 *  address has no path at all ("http://localhost:11434" is Ollama's root, its API is under /v1). An
 *  address that already ends with "/chat/completions" is kept. Null when it is not an http(s) URL. */
export function customChatEndpoint(base: string | null | undefined): string | null {
  const raw = (base ?? '').trim()
  if (!raw) return null
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  url.hash = ''
  let path = url.pathname.replace(/\/+$/, '')
  if (!/\/chat\/completions$/i.test(path)) path = `${path || '/v1'}/chat/completions`
  url.pathname = path
  return url.toString()
}

/** The models list of a custom server (GET /v1/models), next to its chat address. */
export function customModelsEndpoint(base: string | null | undefined): string | null {
  const chat = customChatEndpoint(base)
  if (!chat) return null
  const url = new URL(chat)
  url.pathname = url.pathname.replace(/\/chat\/completions$/i, '/models')
  return url.toString()
}

/** How a custom server is named in messages and logs: its host and port ("localhost:11434"), without
 *  the path, the query or any user name and password in the address. */
export function customServerLabel(base: string | null | undefined): string {
  const chat = customChatEndpoint(base)
  return chat ? new URL(chat).host : 'OpenAI-compatible server'
}

/** Whether the provider needs an API key: a custom server works without one (Ollama, LM Studio). */
export function keyRequired(provider: NotesProvider): boolean {
  return provider !== 'custom'
}

/** The context size of the custom server, within the accepted range. */
export function customContext(s: Pick<AppSettings, 'customLlmContext'>): number {
  const n = Number(s.customLlmContext)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_CUSTOM_CONTEXT
  return Math.min(MAX_CUSTOM_CONTEXT, Math.max(MIN_CUSTOM_CONTEXT, Math.round(n)))
}

/** The i18n key of what the provider still needs before a request, checked in this order: the
 *  server address (custom), the API key (not for custom), the model. Null when it is ready. */
export function llmSetupProblem(
  s: Pick<AppSettings, 'notesProvider' | 'customLlmUrl'>,
  apiKey: string | null,
  model: string
): string | null {
  if (s.notesProvider === 'custom' && !customChatEndpoint(s.customLlmUrl)) return 'llm.errNoBaseUrl'
  if (keyRequired(s.notesProvider) && !apiKey) return 'llm.errNoApiKey'
  if (!model.trim()) return 'llm.errNoModel'
  return null
}

/** For the window: the provider can be used as far as its key goes (it has one, or needs none). */
export function keyReady(s: Pick<PublicSettings, 'notesProvider' | 'notesApiKeyTails'>): boolean {
  return !keyRequired(s.notesProvider) || s.notesApiKeyTails?.[s.notesProvider] !== undefined
}

// Letters of scripts whose words split into more tokens than Latin ones (Cyrillic, Greek, Arabic,
// Hebrew, Armenian, Georgian, Indic), and CJK, where a character is about one token.
const DENSE = /[Ͱ-ϿЀ-ԯ԰-֏֐-ۿऀ-෿Ⴀ-ჿ]/
const CJK = /[぀-ヿ㐀-鿿가-힯豈-﫿]/

/**
 * A rough, rather high estimate of the tokens of a text for today's open models (Qwen, Llama,
 * Gemma, GigaChat): about 4 characters a token for Latin text and code, 2.5 for Cyrillic and other
 * such scripts, 1 for CJK. It decides only whether to warn that a text is longer than the server's
 * context, so it errs on the high side: a real tokenizer usually counts 10-30% fewer.
 */
export function estimateTokens(text: string): number {
  let latin = 0
  let dense = 0
  let cjk = 0
  for (const ch of text) {
    if (ch.charCodeAt(0) < 0x80) latin++
    else if (CJK.test(ch)) cjk++
    else if (DENSE.test(ch)) dense++
    else latin++
  }
  return Math.ceil(latin / 4 + dense / 2.5 + cjk)
}

// Room for the chat template (role markers, special tokens) around the messages.
const TEMPLATE_TOKENS = 32

/** The token estimate of a request: its messages plus the room its reply needs. */
export function requestTokens(parts: string[], replyTokens: number): number {
  return parts.reduce((n, p) => n + estimateTokens(p), TEMPLATE_TOKENS) + Math.max(0, Math.round(replyTokens))
}

/** For a custom server: the estimate and the context when the request does not fit, else null.
 *  Cloud models have contexts far beyond any meeting, so they are not checked. */
export function contextOverflow(
  s: Pick<AppSettings, 'notesProvider' | 'customLlmContext'>,
  tokens: number
): { tokens: number; context: number } | null {
  if (s.notesProvider !== 'custom') return null
  const context = customContext(s)
  return tokens > context ? { tokens, context } : null
}
