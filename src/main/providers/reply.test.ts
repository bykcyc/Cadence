import { describe, it, expect } from 'vitest'
import { contentText, readSseLine } from './reply'

const data = (obj: unknown): string => `data: ${JSON.stringify(obj)}`

// Mistral's reasoning models (Mistral Large 4 behind mistral-large-latest): content is a list, with
// the thinking first and the answer in 'text' chunks.
const THINK = { type: 'thinking', thinking: [{ type: 'text', text: 'plan the notes' }], closed: true }

describe('contentText (the answer text of a message or a delta)', () => {
  it('keeps a string as it is', () => {
    expect(contentText('Polished text.')).toBe('Polished text.')
    expect(contentText('')).toBe('')
  })
  it("joins the text chunks of a list and leaves out the model's thinking", () => {
    expect(contentText([THINK, { type: 'text', text: 'Polished ' }, { type: 'text', text: 'text.' }])).toBe('Polished text.')
    expect(contentText([THINK])).toBe('')
    expect(contentText([null, 5, { type: 'text' }, { type: 'image_url', image_url: 'x' }])).toBe('')
  })
  it('is empty for anything else', () => {
    for (const v of [null, undefined, 5, { text: 'x' }]) expect(contentText(v), JSON.stringify(v)).toBe('')
  })
})

describe('readSseLine (one line of a streamed reply)', () => {
  it('skips blank lines, comments, other fields and lines that are not JSON', () => {
    for (const line of ['', '   ', ': OPENROUTER PROCESSING', 'event: ping', 'data: {"choices":[{"delta":{"con', 'data:']) {
      expect(readSseLine('openrouter', line), JSON.stringify(line)).toEqual({ kind: 'skip' })
    }
  })
  it('reads the end of the reply', () => {
    expect(readSseLine('openrouter', 'data: [DONE]')).toEqual({ kind: 'done' })
    expect(readSseLine('openrouter', 'data:[DONE]\r')).toEqual({ kind: 'done' })
  })
  it('reads the text of a chunk, and skips a chunk without text', () => {
    expect(readSseLine('deepseek', data({ choices: [{ delta: { content: '## Notes' } }] }))).toEqual({
      kind: 'text',
      text: '## Notes'
    })
    expect(readSseLine('deepseek', data({ choices: [{ delta: { role: 'assistant', content: '' } }] }))).toEqual({ kind: 'skip' })
    expect(readSseLine('deepseek', data({ choices: [{ delta: { content: null } }] }))).toEqual({ kind: 'skip' })
    expect(readSseLine('deepseek', data({ choices: [{ delta: {}, finish_reason: 'stop' }] }))).toEqual({ kind: 'skip' })
  })
  it("reads the answer text of Mistral's list chunks, and skips the thinking", () => {
    expect(readSseLine('mistral', data({ choices: [{ delta: { content: [THINK] } }] }))).toEqual({ kind: 'skip' })
    // The transition chunk: the closing thinking chunk and the first text chunk in one list.
    const transition = { choices: [{ delta: { content: [THINK, { type: 'text', text: '## Summary' }] } }] }
    expect(readSseLine('mistral', data(transition))).toEqual({ kind: 'text', text: '## Summary' })
  })
  it("reads OpenRouter's mid-stream error chunk as a failure", () => {
    // The documented shape: a top-level error with the HTTP status as its code, finish_reason "error".
    const chunk = {
      id: 'cmpl-abc123',
      object: 'chat.completion.chunk',
      provider: 'Alibaba',
      error: {
        code: 403,
        message: 'Upstream error from Alibaba: Output data may contain inappropriate content.',
        metadata: { provider_name: 'Alibaba', provider_error_code: 'data_inspection_failed' }
      },
      choices: [{ index: 0, delta: { content: '' }, finish_reason: 'error' }]
    }
    const out = readSseLine('openrouter', data(chunk))
    expect(out.kind).toBe('failure')
    if (out.kind === 'failure') expect(out.failure.text.key).toBe('llm.errFiltered')
    const dropped = readSseLine('openrouter', data({ error: { code: 502, message: 'Provider disconnected unexpectedly' } }))
    expect(dropped.kind === 'failure' && dropped.failure.text.key).toBe('llm.errServer')
  })
  it('reads a refusal or a broken-off generation in the last chunk as a failure, even with text in it', () => {
    const refusal = readSseLine('openrouter', data({ choices: [{ delta: { content: '', refusal: 'No.' }, finish_reason: 'content_filter' }] }))
    expect(refusal).toEqual({
      kind: 'failure',
      failure: {
        text: { key: 'llm.errFiltered', vars: { provider: 'OpenRouter', status: 403, reason: '' } },
        detail: 'finish_reason=content_filter'
      }
    })
    const aborted = readSseLine('deepseek', data({ choices: [{ delta: { content: 'tail' }, finish_reason: 'aborted' }] }))
    expect(aborted).toEqual({
      kind: 'failure',
      failure: { text: { key: 'llm.errServer', vars: { provider: 'DeepSeek', status: 502 } }, detail: 'finish_reason=aborted' }
    })
  })
})
