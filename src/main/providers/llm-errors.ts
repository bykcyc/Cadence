// Pure mapping of LLM provider failures to short, translatable messages (no Electron imports, so it
// is unit-tested). The raw provider reply still goes to main.log; the user gets one clean line, for
// example DeepSeek's 402 'Insufficient Balance', instead of a JSON dump or nothing at all.

/** An i18n key plus its variables; the caller translates it with mt(). */
export interface ErrorText {
  key: string
  vars: Record<string, string | number>
}

const LABELS: Record<string, string> = {
  deepseek: 'DeepSeek',
  openrouter: 'OpenRouter',
  mistral: 'Mistral'
}

/** Display name of a provider id ('deepseek' -> 'DeepSeek'); an unknown id is shown as it is. */
export function providerLabel(id: string): string {
  return LABELS[id] ?? id
}

/** The error object of a provider reply: OpenAI-style {"error":{...}} or {"error":"..."}, or a
 *  top-level {"message":"..."} (Mistral); null when the reply has none. */
function errorObject(data: unknown): Record<string, unknown> | null {
  if (!data || typeof data !== 'object') return null
  const reply = data as { error?: unknown; message?: unknown }
  const err = reply.error
  if (typeof err === 'string') return err ? { message: err } : null
  if (err && typeof err === 'object') return err as Record<string, unknown>
  if (typeof reply.message === 'string') return reply as Record<string, unknown>
  return null
}

function parseBody(body: string): unknown {
  try {
    return JSON.parse(body)
  } catch {
    return null // not JSON: no error object
  }
}

const REASON_MAX = 160

/** The provider's own reason from an OpenAI-style error body ({"error":{"message":"..."}}), on one
 *  line and at most 160 characters; '' when the body has none. */
export function providerReason(body: string): string {
  const data = parseBody(body)
  const err = errorObject(data)
  let msg = typeof err?.message === 'string' ? err.message : ''
  if (!msg && data && typeof data === 'object') {
    const top = (data as { message?: unknown }).message // an error object without its own message
    if (typeof top === 'string') msg = top
  }
  msg = msg.replace(/\s+/g, ' ').trim()
  return msg.length > REASON_MAX ? `${msg.slice(0, REASON_MAX - 3)}...` : msg
}

/** The words of an error object that say what went wrong: its message, type and codes, the
 *  provider's own code included (OpenRouter puts it in metadata). */
function errorWords(err: Record<string, unknown>): string {
  const meta = metadataOf(err)
  return [err.message, err.type, err.code, meta.error_type, meta.provider_code, meta.provider_error_code]
    .filter((v): v is string => typeof v === 'string')
    .join(' ')
}

function metadataOf(err: Record<string, unknown>): Record<string, unknown> {
  const meta = err.metadata
  return meta && typeof meta === 'object' ? (meta as Record<string, unknown>) : {}
}

// OpenRouter's error_type for a refusal by a content filter or by the model itself.
const FILTER_TYPES = new Set(['content_policy_violation', 'refusal'])
// Wording of a refusal of the text: Alibaba's "data_inspection_failed ... inappropriate content",
// OpenRouter's moderation ("Your input was flagged"), DeepSeek's "Content Exists Risk", a model's
// "refused to respond".
const FILTER_WORDS =
  /inappropriate|flagged|moderation|content[ _-]?(?:policy|filter|management|safety)|data[ _-]?inspection|content exists risk|safety (?:system|policy|filter)|usage polic|refused to (?:respond|answer|comply)/i

/** True when an error body says that a content filter or the model refused the text. */
export function isContentFilter(body: string): boolean {
  const err = errorObject(parseBody(body))
  if (!err) return false
  const meta = metadataOf(err)
  if (typeof meta.error_type === 'string' && FILTER_TYPES.has(meta.error_type)) return true
  if ((Array.isArray(meta.reasons) && meta.reasons.length > 0) || 'flagged_input' in meta) return true
  return FILTER_WORDS.test(errorWords(err))
}

// A 403 whose reason says the key itself is bad: some OpenAI-compatible servers answer a wrong key
// with 403 instead of 401. A key that hit its spending limit is not bad, so "limit" is not here.
const KEY_REJECTED =
  /\b(?:invalid|incorrect|wrong|unknown|missing|expired|revoked|disabled)\b[^.]{0,20}\bkey\b|\bkey\b[^.]{0,20}\b(?:invalid|incorrect|expired|revoked|disabled|not valid)\b|\bunauthori[sz]ed\b|\bauthentication\b/i

// Statuses with which a provider refuses the text itself: 403 (OpenRouter, for every content
// policy block), 400 (DeepSeek's "Content Exists Risk") and 451.
const FILTER_STATUSES = new Set([400, 403, 451])

// A block by a guardrail the user set up on the OpenRouter key ("Request blocked by content filter:
// Email address", "Request blocked: prompt injection patterns detected"). It comes before any model
// runs, so the advice to choose another model would be wrong: it gets the plain reason instead.
const GUARDRAIL = /^request blocked\b/i

/** Message for an HTTP error reply of a provider. 401: the key was rejected; 402: no money on the
 *  account; 429: rate limit; 5xx: the provider's servers. A refusal by a content filter (OpenRouter
 *  answers 403 when its own filter, the upstream provider's, such as Alibaba's, or the model refused
 *  the text) gets its own message with the provider's reason. Any other 403 is a refusal of this
 *  request, not of the key (OpenRouter also answers 403 when a key spending limit is reached), so it
 *  gets the provider's reason too, unless that reason says the key is bad. */
export function httpErrorText(provider: string, status: number, body = ''): ErrorText {
  const label = providerLabel(provider)
  if (status === 401) return { key: 'llm.errAuth', vars: { provider: label, status } }
  if (status === 402) return { key: 'llm.errBalance', vars: { provider: label, status } }
  if (status === 429) return { key: 'llm.errRateLimit', vars: { provider: label, status } }
  if (status >= 500) return { key: 'llm.errServer', vars: { provider: label, status } }
  const reason = providerReason(body)
  if (FILTER_STATUSES.has(status) && !GUARDRAIL.test(reason) && isContentFilter(body)) {
    return { key: 'llm.errFiltered', vars: { provider: label, status, reason } }
  }
  if (status === 403) {
    const err = errorObject(parseBody(body))
    if (err && KEY_REJECTED.test(errorWords(err))) return { key: 'llm.errAuth', vars: { provider: label, status } }
  }
  return { key: 'llm.errHttp', vars: { provider: label, status, reason } }
}

/** A failure reported inside a reply that came with status 200: the message for the user, and a
 *  line for main.log that holds neither the user's text nor the model's. */
export interface ReplyFailure {
  text: ErrorText
  detail: string
}

function present(v: unknown): boolean {
  return v !== undefined && v !== null && v !== '' && v !== false
}

// finish_reason values that mean the generation broke off: OpenRouter's and Mistral's "error",
// DeepSeek's "insufficient_system_resource" and "aborted". They come without an error object.
const BROKEN_OFF = new Set(['error', 'insufficient_system_resource', 'aborted'])

/** The failure inside a 200 reply, a whole one (chat.ts) or one streamed chunk (notes.ts), or null
 *  when it holds none. Once the status is sent, a provider reports a failure in the body instead:
 *  - an `error` object, at the top (OpenRouter: a streamed chunk, or a reply that failed right after
 *    its headers) or on the choice next to the partial text (OpenRouter, a non-streamed reply that
 *    failed during generation). Its `code` is the HTTP status; without a usable one it counts as a
 *    provider failure (502).
 *  - the choice's finish_reason: "content_filter" when the model or a filter refused (OpenRouter
 *    passes a model's own refusal on this way); "error", "insufficient_system_resource" or
 *    "aborted" when the generation broke off.
 *  The text received so far is cut off in every case, so the caller must not use it. */
export function replyFailure(provider: string, reply: unknown): ReplyFailure | null {
  if (!reply || typeof reply !== 'object') return null
  const r = reply as { error?: unknown; choices?: unknown }
  const first = Array.isArray(r.choices) ? (r.choices[0] as unknown) : null
  const choice = first && typeof first === 'object' ? (first as Record<string, unknown>) : null
  const raw = present(r.error) ? r.error : choice && present(choice.error) ? choice.error : undefined
  if (raw !== undefined) {
    const code = typeof raw === 'object' ? (raw as { code?: unknown }).code : undefined
    const n = typeof code === 'number' ? code : typeof code === 'string' && /^\d{3}$/.test(code) ? Number(code) : NaN
    const status = n >= 400 && n <= 599 ? n : 502
    const body = JSON.stringify({ error: raw })
    return { text: httpErrorText(provider, status, body), detail: logSafeBody(body) }
  }
  const finish = choice?.finish_reason
  if (finish === 'content_filter') {
    // 403 is the status OpenRouter gives every policy refusal. The refusal text (message.refusal)
    // is left out: it is the model's own text and often repeats the user's words, and the dictation
    // writes the message to main.log.
    return {
      text: { key: 'llm.errFiltered', vars: { provider: providerLabel(provider), status: 403, reason: '' } },
      detail: 'finish_reason=content_filter'
    }
  }
  if (typeof finish === 'string' && BROKEN_OFF.has(finish)) {
    return { text: httpErrorText(provider, 502), detail: `finish_reason=${finish}` }
  }
  return null
}

// finish_reason values that mean the model stopped because it ran out of room, not because the answer
// was complete: its output limit (max_tokens, or the server's own), or Mistral's "model_length" (the
// context is full). The text before it is real but its end is missing.
const CUT_OFF = new Set(['length', 'model_length', 'max_tokens'])

/** True for a finish_reason that says the reply was cut off at a length limit. */
export function isCutOff(finish: unknown): boolean {
  return typeof finish === 'string' && CUT_OFF.has(finish)
}

/** Message for a reply cut off at the model's output limit (finish_reason "length"). */
export function truncatedText(provider: string): ErrorText {
  return { key: 'llm.errTruncated', vars: { provider: providerLabel(provider) } }
}

/** Message for a streamed reply that ended without its end mark ([DONE] or a finish_reason): the
 *  connection broke, or the server stopped, in the middle of the answer. */
export function incompleteText(provider: string): ErrorText {
  return { key: 'llm.errIncomplete', vars: { provider: providerLabel(provider) } }
}

// OpenRouter's moderation error quotes the flagged part of the user's text in this field.
const FLAGGED_INPUT = /("flagged_input"\s*:\s*)"(?:[^"\\]|\\.)*"/g

/** An error body for main.log: at most `max` characters, without the excerpt of the user's own text
 *  that a moderation error quotes (error.metadata.flagged_input). The log must not hold what the
 *  user said or wrote. */
export function logSafeBody(body: string, max = 500): string {
  return String(body ?? '').replace(FLAGGED_INPUT, '$1"[left out]"').slice(0, max)
}

/** Key of the short caption the dictation overlay shows for a message key: the overlay has room for
 *  a few words only, so only the reasons the user can act on get their own caption. */
export function captionKey(key: string): string {
  if (key === 'llm.errBalance') return 'llm.capBalance'
  if (key === 'llm.errAuth') return 'llm.capAuth'
  if (key === 'llm.errNetwork' || key === 'llm.errNetworkCustom') return 'llm.capNetwork'
  if (key === 'llm.errTruncated' || key === 'llm.errIncomplete') return 'llm.capTruncated'
  if (key === 'llm.errContext') return 'llm.capContext'
  if (key === 'llm.errFiltered') return 'llm.capFiltered'
  return 'llm.capRaw'
}

/** The system or undici error code of a failed fetch (Node puts it on `cause`), or ''. */
export function errorCode(e: unknown): string {
  const err = e as { code?: unknown; cause?: { code?: unknown } } | null
  const code = err?.code ?? err?.cause?.code
  return typeof code === 'string' ? code : ''
}

// undici gave up waiting for the reply (its own 300 s limits): that is a timeout, not a lost network.
const TIMEOUT_CODES = /^UND_ERR_(HEADERS|BODY)_TIMEOUT$/
const NETWORK_CODES =
  /^(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|ENETUNREACH|ENETDOWN|EHOSTUNREACH|EPIPE|UND_ERR_\w+|CERT_\w+|UNABLE_TO_\w+|SELF_SIGNED_\w+|DEPTH_ZERO_SELF_SIGNED_CERT|ERR_TLS_\w+|ERR_SSL_\w+)$/

/** Message for a request that got no HTTP reply: a timeout or a network failure. null for any other
 *  error, which keeps its own message. */
export function requestErrorText(provider: string, e: unknown): ErrorText | null {
  const err = e as { name?: unknown; message?: unknown } | null
  if (!err || typeof err !== 'object') return null
  const name = typeof err.name === 'string' ? err.name : ''
  const message = typeof err.message === 'string' ? err.message : ''
  const code = errorCode(e)
  if (name === 'TimeoutError' || name === 'AbortError' || TIMEOUT_CODES.test(code)) {
    return { key: 'llm.errTimeout', vars: {} }
  }
  if (NETWORK_CODES.test(code) || (name === 'TypeError' && /fetch failed|terminated/i.test(message))) {
    // A server of the user's own (custom provider, named by its host) is not on the internet.
    const key = LABELS[provider] ? 'llm.errNetwork' : 'llm.errNetworkCustom'
    return { key, vars: { provider: providerLabel(provider) } }
  }
  return null
}

/** A failed request for main.log: name, message and the error code when there is one. */
export function describeRequestError(e: unknown): string {
  const err = e as { name?: unknown; message?: unknown } | null
  const head =
    err && typeof err === 'object'
      ? `${typeof err.name === 'string' ? err.name : 'Error'}: ${typeof err.message === 'string' ? err.message : ''}`
      : String(e)
  const code = errorCode(e)
  return code ? `${head} (${code})` : head
}
