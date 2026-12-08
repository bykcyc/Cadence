import { describe, it, expect } from 'vitest'
import {
  incompleteText,
  isCutOff,
  truncatedText,
  captionKey,
  describeRequestError,
  errorCode,
  httpErrorText,
  isContentFilter,
  logSafeBody,
  providerLabel,
  providerReason,
  replyFailure,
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

// The reply OpenRouter sent on 2026-12-07 when it routed a DeepSeek model to Alibaba: the key was
// fine, Alibaba's content inspection refused the text. 0.2.20 showed it as "key rejected".
const ALIBABA_403 = JSON.stringify({
  error: {
    message: 'Upstream error from Alibaba: Output data may contain inappropriate content.',
    code: 403,
    metadata: { provider_name: 'Alibaba', provider_error_code: 'data_inspection_failed' }
  }
})

describe('httpErrorText: 403 is a refusal of the request, not of the key', () => {
  it('a content filter of the upstream provider reads as a content filter, with its reason', () => {
    expect(httpErrorText('openrouter', 403, ALIBABA_403)).toEqual({
      key: 'llm.errFiltered',
      vars: {
        provider: 'OpenRouter',
        status: 403,
        reason: 'Upstream error from Alibaba: Output data may contain inappropriate content.'
      }
    })
    expect(captionKey(httpErrorText('openrouter', 403, ALIBABA_403).key)).toBe('llm.capFiltered')
  })
  it('OpenRouter moderation and policy refusals read as a content filter', () => {
    const moderation = JSON.stringify({
      error: {
        code: 403,
        message: 'openai/gpt-4o requires moderation on OpenAI. Your input was flagged for "harassment".',
        metadata: { reasons: ['harassment'], flagged_input: 'some words', provider_name: 'OpenAI', model_slug: 'x' }
      }
    })
    expect(httpErrorText('openrouter', 403, moderation).key).toBe('llm.errFiltered')
    for (const errorType of ['content_policy_violation', 'refusal']) {
      const body = JSON.stringify({ error: { code: 403, message: 'Blocked.', metadata: { error_type: errorType } } })
      expect(httpErrorText('openrouter', 403, body).key, errorType).toBe('llm.errFiltered')
    }
  })
  it("DeepSeek's 400 'Content Exists Risk' reads as a content filter too", () => {
    const body = '{"error":{"message":"Content Exists Risk","type":"invalid_request_error","param":null,"code":"invalid_request_error"}}'
    expect(httpErrorText('deepseek', 400, body).key).toBe('llm.errFiltered')
  })
  it('a spending limit or a missing model permission keeps the provider reason, not "key rejected"', () => {
    const limit = '{"error":{"code":403,"message":"Key limit exceeded (total limit). Manage it using https://openrouter.ai/settings/keys"}}'
    expect(httpErrorText('openrouter', 403, limit)).toEqual({
      key: 'llm.errHttp',
      vars: {
        provider: 'OpenRouter',
        status: 403,
        reason: 'Key limit exceeded (total limit). Manage it using https://openrouter.ai/settings/keys'
      }
    })
    const perm = '{"error":{"type":"permission_error","message":"Your API key does not have permission to use the specified resource."}}'
    expect(httpErrorText('mistral', 403, perm).key).toBe('llm.errHttp')
    expect(httpErrorText('deepseek', 403)).toEqual({
      key: 'llm.errHttp',
      vars: { provider: 'DeepSeek', status: 403, reason: '' }
    })
  })
  it('a 403 whose reason says the key is bad stays a key error', () => {
    expect(httpErrorText('mistral', 403, '{"error":{"message":"Invalid API key provided"}}').key).toBe('llm.errAuth')
    expect(httpErrorText('mistral', 403, '{"message":"Unauthorized"}').key).toBe('llm.errAuth')
  })
  it('ordinary request errors are not taken for a content filter', () => {
    const tooLong =
      '{"error":{"code":400,"message":"This endpoint\'s maximum context length is 65536 tokens. However, you requested about 70000 tokens (70000 of text input)."}}'
    expect(httpErrorText('openrouter', 400, tooLong).key).toBe('llm.errHttp')
    // 413 "exceeds the moderation budget" is about the length, not a refusal of the text.
    const budget = '{"error":{"code":413,"message":"The text exceeds the moderation budget for this endpoint."}}'
    expect(httpErrorText('openrouter', 413, budget).key).toBe('llm.errHttp')
    expect(isContentFilter('')).toBe(false)
    expect(isContentFilter('<html>403 Forbidden</html>')).toBe(false)
  })
  it('a guardrail the user set on the OpenRouter key gets its plain reason, not the advice to switch models', () => {
    const pii = '{"error":{"code":403,"message":"Request blocked by content filter: Email address"}}'
    expect(httpErrorText('openrouter', 403, pii)).toEqual({
      key: 'llm.errHttp',
      vars: { provider: 'OpenRouter', status: 403, reason: 'Request blocked by content filter: Email address' }
    })
    const injection =
      '{"error":{"code":403,"message":"Request blocked: prompt injection patterns detected","metadata":{"patterns":["x"]}}}'
    expect(httpErrorText('openrouter', 403, injection).key).toBe('llm.errHttp')
  })
})

describe('replyFailure (a failure inside a 200 reply: a whole reply or a streamed chunk)', () => {
  it('is null for an ordinary reply or chunk', () => {
    expect(replyFailure('openrouter', { choices: [{ delta: { content: 'Hi' } }] })).toBeNull()
    expect(replyFailure('openrouter', { choices: [{ message: { content: 'Hi' }, finish_reason: 'stop' }] })).toBeNull()
    expect(replyFailure('openrouter', { choices: [{ delta: { content: 'Hi' }, finish_reason: 'length' }] })).toBeNull()
    expect(replyFailure('openrouter', { error: null, choices: [{ error: null, finish_reason: null }] })).toBeNull()
    expect(replyFailure('openrouter', { choices: [] })).toBeNull()
    expect(replyFailure('openrouter', null)).toBeNull()
    expect(replyFailure('openrouter', 5)).toBeNull()
  })
  it('maps a top-level error by its code, the HTTP status', () => {
    // OpenRouter's documented mid-stream error chunk, with the Alibaba refusal as the error.
    const chunk = { ...JSON.parse(ALIBABA_403), choices: [{ index: 0, delta: { content: '' }, finish_reason: 'error' }] }
    expect(replyFailure('openrouter', chunk)?.text.key).toBe('llm.errFiltered')
    expect(replyFailure('openrouter', { error: { code: 429, message: 'Rate limit exceeded' } })?.text.key).toBe(
      'llm.errRateLimit'
    )
    const coded = { error: { code: '403', message: 'Output data may contain inappropriate content.' } }
    expect(replyFailure('openrouter', coded)?.text.key).toBe('llm.errFiltered')
  })
  it('without a usable code the error is a provider failure', () => {
    expect(replyFailure('openrouter', { error: { code: 502, message: 'Provider disconnected unexpectedly' } })?.text).toEqual({
      key: 'llm.errServer',
      vars: { provider: 'OpenRouter', status: 502 }
    })
    expect(replyFailure('openrouter', { error: { code: 'server_error', message: 'x' } })?.text.key).toBe('llm.errServer')
    expect(replyFailure('openrouter', { error: 'boom' })?.text.key).toBe('llm.errServer')
  })
  it('finds the error on the choice, next to the cut-off text (a non-streamed OpenRouter reply)', () => {
    // The example of OpenRouter's errors page: the provider failed during generation.
    const reply = {
      choices: [
        {
          message: { role: 'assistant', content: 'partial output...' },
          finish_reason: 'error',
          error: { code: 502, message: 'Provider disconnected', metadata: { error_type: 'provider_unavailable' } }
        }
      ]
    }
    expect(replyFailure('openrouter', reply)?.text.key).toBe('llm.errServer')
    const filtered = {
      choices: [{ message: { content: 'First half' }, finish_reason: 'error', error: JSON.parse(ALIBABA_403).error }]
    }
    expect(replyFailure('openrouter', filtered)?.text.key).toBe('llm.errFiltered')
  })
  it("finish_reason content_filter is a refusal, without the model's refusal text in the message", () => {
    // The refusal is the model's own text and often repeats the user's words; dictation logs the message.
    const refusal = "I can't rewrite this: my words here."
    const whole = { choices: [{ message: { content: null, refusal }, finish_reason: 'content_filter' }] }
    const filtered = { key: 'llm.errFiltered', vars: { provider: 'OpenRouter', status: 403, reason: '' } }
    expect(replyFailure('openrouter', whole)?.text).toEqual(filtered)
    const chunk = { choices: [{ delta: { content: '', refusal }, finish_reason: 'content_filter' }] }
    expect(replyFailure('openrouter', chunk)?.text).toEqual(filtered)
    for (const locale of ['en', 'ru'] as const) {
      expect(translate(locale, filtered.key, filtered.vars)).not.toContain('my words')
    }
    const bare = { choices: [{ message: { content: '' }, finish_reason: 'content_filter' }] }
    expect(replyFailure('deepseek', bare)?.text).toEqual({
      key: 'llm.errFiltered',
      vars: { provider: 'DeepSeek', status: 403, reason: '' }
    })
  })
  it('a generation that broke off is a provider failure', () => {
    for (const finish of ['error', 'insufficient_system_resource', 'aborted']) {
      const reply = { choices: [{ message: { content: 'Cut off here' }, finish_reason: finish }] }
      expect(replyFailure('deepseek', reply)?.text, finish).toEqual({
        key: 'llm.errServer',
        vars: { provider: 'DeepSeek', status: 502 }
      })
    }
  })
  it("the log line holds neither the user's text nor the model's", () => {
    const moderation = {
      error: { code: 403, message: 'Your input was flagged.', metadata: { reasons: ['x'], flagged_input: 'my secret words' } }
    }
    const a = replyFailure('openrouter', moderation)!
    expect(a.detail).not.toContain('my secret words')
    expect(a.detail).toContain('Your input was flagged.')
    const b = replyFailure('openrouter', {
      choices: [{ message: { content: 'model text', refusal: 'refusal text' }, finish_reason: 'content_filter' }]
    })!
    expect(b.detail).toBe('finish_reason=content_filter')
    const c = replyFailure('openrouter', {
      choices: [{ message: { content: 'model text' }, finish_reason: 'error', error: { code: 502, message: 'Gone' } }]
    })!
    expect(c.detail).not.toContain('model text')
  })
  it('no message says "abort" or "timeout": the notes job would turn it into the timeout message', () => {
    for (const finish of ['aborted', 'insufficient_system_resource', 'error', 'content_filter']) {
      const t = replyFailure('deepseek', { choices: [{ finish_reason: finish }] })!.text
      for (const locale of ['en', 'ru'] as const) {
        expect(translate(locale, t.key, t.vars), `${locale} ${finish}`).not.toMatch(/abort|timeout/i)
      }
    }
  })
})

describe('logSafeBody (the error body for main.log)', () => {
  it("leaves out the moderation excerpt of the user's text and keeps the rest", () => {
    const body = JSON.stringify({
      error: { code: 403, message: 'Your input was flagged.', metadata: { reasons: ['x'], flagged_input: 'he said "no" \\ ok' } }
    })
    const out = logSafeBody(body)
    expect(out).not.toContain('he said')
    expect(out).toContain('"flagged_input":"[left out]"')
    expect(out).toContain('Your input was flagged.')
    expect(JSON.parse(out).error.metadata.reasons).toEqual(['x'])
  })
  it('keeps any other body as it is, cut to the limit', () => {
    expect(logSafeBody(ALIBABA_403)).toBe(ALIBABA_403)
    expect(logSafeBody('x'.repeat(900)).length).toBe(500)
    expect(logSafeBody('abcdef', 3)).toBe('abc')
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
    for (const key of ['llm.capBalance', 'llm.capAuth', 'llm.capNetwork', 'llm.capFiltered', 'llm.capRaw']) {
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
    ...[401, 402, 429, 500, 400, 403].map((s) => httpErrorText('deepseek', s, '{"error":"why"}')),
    httpErrorText('openrouter', 403, ALIBABA_403),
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

describe('cut-off and incomplete replies', () => {
  it('knows the finish_reasons of a length limit', () => {
    for (const f of ['length', 'model_length', 'max_tokens']) expect(isCutOff(f), f).toBe(true)
    for (const f of ['stop', 'tool_calls', 'content_filter', '', null, undefined, 5]) expect(isCutOff(f), String(f)).toBe(false)
  })
  it('gives each its message and the overlay caption', () => {
    expect(truncatedText('deepseek')).toEqual({ key: 'llm.errTruncated', vars: { provider: 'DeepSeek' } })
    expect(incompleteText('localhost:11434')).toEqual({ key: 'llm.errIncomplete', vars: { provider: 'localhost:11434' } })
    expect(captionKey('llm.errTruncated')).toBe('llm.capTruncated')
    expect(captionKey('llm.errIncomplete')).toBe('llm.capTruncated')
    expect(captionKey('llm.errContext')).toBe('llm.capContext')
    expect(captionKey('llm.errNetworkCustom')).toBe('llm.capNetwork')
  })
  it("says a custom server is not reachable, without blaming the user's internet", () => {
    const refused = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
    expect(requestErrorText('localhost:11434', refused)).toEqual({ key: 'llm.errNetworkCustom', vars: { provider: 'localhost:11434' } })
    expect(requestErrorText('openrouter', refused)?.key).toBe('llm.errNetwork')
  })
})
