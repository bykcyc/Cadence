import { describe, it, expect } from 'vitest'
import {
  captionKey,
  describeRequestError,
  errorCode,
  httpErrorText,
  providerLabel,
  providerReason,
  requestErrorText,
  type ErrorText
} from './llm-errors'
import { messages, translate } from '@shared/i18n'

function fetchFailed(code?: string): TypeError {
  const e = new TypeError('fetch failed')
  if (code) (e as TypeError & { cause?: unknown }).cause = { code }
  return e
}

describe('providerLabel', () => {
  it('shows the provider names as written by the providers', () => {
    expect(providerLabel('deepseek')).toBe('DeepSeek')
    expect(providerLabel('openrouter')).toBe('OpenRouter')
    expect(providerLabel('mistral')).toBe('Mistral')
    expect(providerLabel('other')).toBe('other')
  })
})

describe('providerReason', () => {
  it('reads the reason of an OpenAI-style error body', () => {
    expect(providerReason('{"error":{"message":"Insufficient Balance","type":"x"}}')).toBe(
      'Insufficient Balance'
    )
    expect(providerReason('{"error":"Model not found"}')).toBe('Model not found')
    expect(providerReason('{"message":"Bad request"}')).toBe('Bad request')
  })
  it('is empty for a body without a reason', () => {
    expect(providerReason('<html>502</html>')).toBe('')
    expect(providerReason('')).toBe('')
    expect(providerReason('null')).toBe('')
  })
  it('keeps the reason on one short line', () => {
    expect(providerReason('{"error":{"message":"line one\\n  line two"}}')).toBe('line one line two')
    const long = providerReason(JSON.stringify({ error: { message: 'x'.repeat(500) } }))
    expect(long.length).toBe(160)
    expect(long.endsWith('...')).toBe(true)
  })
})

describe('httpErrorText', () => {
  it('maps the status codes to clear messages', () => {
    expect(httpErrorText('deepseek', 401)).toEqual({
      key: 'llm.errAuth',
      vars: { provider: 'DeepSeek', status: 401 }
    })
    expect(httpErrorText('deepseek', 403).key).toBe('llm.errAuth')
    expect(httpErrorText('deepseek', 402)).toEqual({
      key: 'llm.errBalance',
      vars: { provider: 'DeepSeek', status: 402 }
    })
    expect(httpErrorText('openrouter', 429).key).toBe('llm.errRateLimit')
    expect(httpErrorText('mistral', 500).key).toBe('llm.errServer')
    expect(httpErrorText('mistral', 503).key).toBe('llm.errServer')
  })
  it('passes the provider reason on for other errors', () => {
    expect(httpErrorText('openrouter', 400, '{"error":{"message":"Unknown model"}}')).toEqual({
      key: 'llm.errHttp',
      vars: { provider: 'OpenRouter', status: 400, reason: 'Unknown model' }
    })
  })
})

describe('requestErrorText (no HTTP reply)', () => {
  it('a timeout reads as a timeout', () => {
    const t = new Error('The operation was aborted due to timeout')
    t.name = 'TimeoutError'
    expect(requestErrorText('deepseek', t)?.key).toBe('llm.errTimeout')
    const a = new Error('This operation was aborted')
    a.name = 'AbortError'
    expect(requestErrorText('deepseek', a)?.key).toBe('llm.errTimeout')
    expect(requestErrorText('deepseek', fetchFailed('UND_ERR_HEADERS_TIMEOUT'))?.key).toBe('llm.errTimeout')
  })
  it('a lost connection reads as a network problem', () => {
    expect(requestErrorText('openrouter', fetchFailed('ENOTFOUND'))).toEqual({
      key: 'llm.errNetwork',
      vars: { provider: 'OpenRouter' }
    })
    expect(requestErrorText('deepseek', fetchFailed('ECONNRESET'))?.key).toBe('llm.errNetwork')
    expect(requestErrorText('deepseek', fetchFailed())?.key).toBe('llm.errNetwork')
    expect(requestErrorText('deepseek', new TypeError('terminated'))?.key).toBe('llm.errNetwork')
  })
  it('leaves any other error alone', () => {
    expect(requestErrorText('deepseek', new Error('boom'))).toBeNull()
    expect(requestErrorText('deepseek', 'boom')).toBeNull()
    expect(requestErrorText('deepseek', null)).toBeNull()
  })
})

describe('captionKey (the short line under the overlay icon)', () => {
  it('names the reasons the user can act on, and says "not processed" for the rest', () => {
    expect(captionKey(httpErrorText('deepseek', 402).key)).toBe('llm.capBalance')
    expect(captionKey(httpErrorText('deepseek', 401).key)).toBe('llm.capAuth')
    expect(captionKey(requestErrorText('deepseek', fetchFailed('ENOTFOUND'))!.key)).toBe('llm.capNetwork')
    expect(captionKey(httpErrorText('deepseek', 429).key)).toBe('llm.capRaw')
    expect(captionKey(httpErrorText('deepseek', 503).key)).toBe('llm.capRaw')
    expect(captionKey('llm.errTimeout')).toBe('llm.capRaw')
  })
  it('every caption exists, takes only the provider name, and stays short', () => {
    for (const key of ['llm.capBalance', 'llm.capAuth', 'llm.capNetwork', 'llm.capRaw']) {
      expect(messages.en, key).toHaveProperty(key)
      for (const locale of ['en', 'ru'] as const) {
        const out = translate(locale, key, { provider: 'DeepSeek' })
        expect(out, `${locale}.${key}`).not.toMatch(/\{\w+\}/)
        expect(out.length, `${locale}.${key}`).toBeLessThanOrEqual(30)
      }
    }
  })
})

describe('errorCode / describeRequestError', () => {
  it('finds the code on the error or on its cause', () => {
    expect(errorCode(fetchFailed('EAI_AGAIN'))).toBe('EAI_AGAIN')
    expect(errorCode(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }))).toBe('ECONNREFUSED')
    expect(errorCode(new Error('x'))).toBe('')
  })
  it('describes a failed request for the log', () => {
    expect(describeRequestError(fetchFailed('ENOTFOUND'))).toBe('TypeError: fetch failed (ENOTFOUND)')
    expect(describeRequestError(new Error('boom'))).toBe('Error: boom')
  })
})

describe('every message exists and fills all of its placeholders', () => {
  const texts: ErrorText[] = [
    ...[401, 402, 429, 500, 400].map((s) => httpErrorText('deepseek', s, '{"error":"why"}')),
    requestErrorText('deepseek', fetchFailed('ENOTFOUND'))!,
    requestErrorText('deepseek', fetchFailed('UND_ERR_BODY_TIMEOUT'))!
  ]
  it('in English and in Russian', () => {
    for (const t of texts) {
      expect(messages.en, t.key).toHaveProperty(t.key)
      for (const locale of ['en', 'ru'] as const) {
        const out = translate(locale, t.key, t.vars)
        expect(out, `${locale}.${t.key}`).not.toMatch(/\{\w+\}/)
      }
    }
  })
})
