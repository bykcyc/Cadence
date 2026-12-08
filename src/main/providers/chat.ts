import { getSettings } from '../settings'
import type { NotesProvider } from '@shared/types'
import { currentApiKey, currentModel } from '@shared/notes'
import { mt } from '../i18n'
import { log } from '../logger'
import {
  captionKey,
  describeRequestError,
  httpErrorText,
  logSafeBody,
  providerLabel,
  replyFailure,
  requestErrorText,
  type ErrorText
} from './llm-errors'
import { contentText } from './reply'

/** The chat completions address of each LLM provider (notes, titles, dictation polish). */
export const CHAT_ENDPOINTS: Record<NotesProvider, string> = {
  deepseek: 'https://api.deepseek.com/chat/completions',
  openrouter: 'https://openrouter.ai/api/v1/chat/completions',
  mistral: 'https://api.mistral.ai/v1/chat/completions'
}

/** The error for a mapped failure: the full message (notification, Notes, main.log) plus `caption`,
 *  its short form for the dictation overlay ("DeepSeek: no balance"). */
function llmError(provider: NotesProvider, text: ErrorText): Error & { caption: string } {
  return Object.assign(new Error(mt(text.key, text.vars).trim()), {
    caption: mt(captionKey(text.key), { provider: providerLabel(provider) })
  })
}

/** A request that got no usable reply (timeout, lost network): a clean message for the user, the
 *  technical detail for main.log. Other errors keep their own message. */
function requestFailure(provider: NotesProvider, e: unknown): Error {
  log('warn', `${provider} request failed: ${describeRequestError(e)}`)
  const text = requestErrorText(provider, e)
  if (text) return llmError(provider, text)
  return e instanceof Error ? e : new Error(String(e))
}

/** Single-prompt chat completion via the configured provider (OpenAI-compatible).
 *  Passing `system` keeps the instructions in a separate, stable message so the provider
 *  can cache that prefix across calls (DeepSeek does this automatically) — faster repeats. */
export async function chatComplete(
  prompt: string,
  opts: { temperature?: number; system?: string; maxTokens?: number } = {}
): Promise<string> {
  const s = getSettings()
  const apiKey = currentApiKey(s)
  if (!apiKey) throw new Error(mt('llm.errNoApiKey'))
  if (!currentModel(s).trim()) throw new Error(mt('llm.errNoModel'))
  // Diagnostic: exactly which key tail / model this request uses (last-4 only; same as providers log).
  log('info', `chat: provider=${s.notesProvider} model=${currentModel(s)} keyTail=…${apiKey.slice(-4)} keyLen=${apiKey.length}`)
  const messages = opts.system
    ? [
        { role: 'system', content: opts.system },
        { role: 'user', content: prompt }
      ]
    : [{ role: 'user', content: prompt }]
  let res: Response
  try {
    res = await fetch(CHAT_ENDPOINTS[s.notesProvider], {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'X-Title': 'Cadence'
      },
      body: JSON.stringify({
        model: currentModel(s),
        messages,
        temperature: opts.temperature ?? 0.3,
        ...(opts.maxTokens ? { max_tokens: opts.maxTokens } : {}),
        stream: false
      }),
      signal: AbortSignal.timeout(180_000)
    })
  } catch (e) {
    throw requestFailure(s.notesProvider, e)
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    // Keep the raw provider response in the log (it names the rejected key / exact reason; a
    // moderation excerpt of the user's text is left out), but show the user a clean, actionable
    // message — a bare "deepseek API 401: {json}" in the overlay just reads as "something's broken".
    // 402 = no balance, 403 = a refusal (content filter, spending limit), 429 = rate limit, 5xx = the provider.
    log('warn', `${s.notesProvider} API ${res.status}: ${logSafeBody(detail)}`)
    throw llmError(s.notesProvider, httpErrorText(s.notesProvider, res.status, detail))
  }
  let data: { choices?: { message?: { content?: unknown } }[] } | null
  try {
    data = (await res.json()) as typeof data
  } catch (e) {
    if (e instanceof SyntaxError) {
      // Never log the parser's message: it quotes the reply, which can hold the user's text.
      log('warn', `${s.notesProvider} sent a reply that is not valid JSON`)
      throw new Error(mt('llm.errEmpty'))
    }
    throw requestFailure(s.notesProvider, e) // the connection dropped while reading the reply
  }
  // A failure can also come inside a 200 reply (an error object, or a finish_reason such as
  // content_filter). The text next to it is cut off: the raw transcript is used instead.
  const failed = replyFailure(s.notesProvider, data)
  if (failed) {
    log('warn', `${s.notesProvider} reply failed: ${failed.detail}`)
    throw llmError(s.notesProvider, failed.text)
  }
  // A string, or a list of chunks (Mistral's reasoning models put their thinking in front).
  const content = contentText(data?.choices?.[0]?.message?.content).trim()
  if (!content) throw new Error(mt('llm.errEmpty'))
  return content
}
