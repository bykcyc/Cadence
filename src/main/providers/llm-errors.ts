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

const REASON_MAX = 160

/** The provider's own reason from an OpenAI-style error body ({"error":{"message":"..."}}), on one
 *  line and at most 160 characters; '' when the body has none. */
export function providerReason(body: string): string {
  let msg = ''
  try {
    const data = JSON.parse(body) as { error?: unknown; message?: unknown } | null
    const err = data?.error
    if (typeof err === 'string') msg = err
    else if (err && typeof (err as { message?: unknown }).message === 'string') {
      msg = (err as { message: string }).message
    } else if (typeof data?.message === 'string') msg = data.message
  } catch {
    /* not JSON: no reason */
  }
  msg = msg.replace(/\s+/g, ' ').trim()
  return msg.length > REASON_MAX ? `${msg.slice(0, REASON_MAX - 3)}...` : msg
}

/** Message for an HTTP error reply of a provider. 401/403: the key was rejected; 402: no money on
 *  the account; 429: rate limit; 5xx: the provider's servers; anything else: the provider's reason. */
export function httpErrorText(provider: string, status: number, body = ''): ErrorText {
  const label = providerLabel(provider)
  if (status === 401 || status === 403) return { key: 'llm.errAuth', vars: { provider: label, status } }
  if (status === 402) return { key: 'llm.errBalance', vars: { provider: label, status } }
  if (status === 429) return { key: 'llm.errRateLimit', vars: { provider: label, status } }
  if (status >= 500) return { key: 'llm.errServer', vars: { provider: label, status } }
  return { key: 'llm.errHttp', vars: { provider: label, status, reason: providerReason(body) } }
}

/** Key of the short caption the dictation overlay shows for a message key: the overlay has room for
 *  a few words only, so only the reasons the user can act on get their own caption. */
export function captionKey(key: string): string {
  if (key === 'llm.errBalance') return 'llm.capBalance'
  if (key === 'llm.errAuth') return 'llm.capAuth'
  if (key === 'llm.errNetwork') return 'llm.capNetwork'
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
    return { key: 'llm.errNetwork', vars: { provider: providerLabel(provider) } }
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
