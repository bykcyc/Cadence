import { describe, it, expect } from 'vitest'
import { SseReader, contentText, readSseLine, stripThinking } from './reply'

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
  })
  it('reads the finish_reason of the last chunk, with the text that comes with it', () => {
    expect(readSseLine('deepseek', data({ choices: [{ delta: {}, finish_reason: 'stop' }] }))).toEqual({
      kind: 'finish',
      text: '',
      finish: 'stop'
    })
    expect(readSseLine('deepseek', data({ choices: [{ delta: { content: ' end' }, finish_reason: 'length' }] }))).toEqual({
      kind: 'finish',
      text: ' end',
      finish: 'length'
    })
    expect(readSseLine('deepseek', data({ choices: [{ delta: { content: 'x' }, finish_reason: null }] }))).toEqual({
      kind: 'text',
      text: 'x'
    })
  })
  it("reads the answer text of Mistral's list chunks, and skips the thinking", () => {
    expect(readSseLine('mistral', data({ choices: [{ delta: { content: [THINK] } }] }))).toEqual({
      kind: 'reasoning',
      chars: 'plan the notes'.length
    })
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

// A synthetic streamed reply as a server sends it: chunks of the given text, then an optional last
// chunk with a finish_reason and an optional [DONE]. The text is made up for the tests.
function stream(parts: string[], end: { finish?: string | null; done?: boolean } = {}): string {
  const lines = [': keep-alive', data({ choices: [{ delta: { role: 'assistant', content: '' } }] })]
  for (const p of parts) lines.push(data({ choices: [{ delta: { content: p }, finish_reason: null }] }))
  if (end.finish !== undefined) lines.push(data({ choices: [{ delta: {}, finish_reason: end.finish }] }))
  if (end.done) lines.push('data: [DONE]')
  return lines.map((l) => `${l}\n\n`).join('')
}

/** Feeds a stream to a reader in pieces of the given size (the network splits lines anywhere). */
function read(body: string, size: number, provider = 'deepseek'): { reader: SseReader; result: ReturnType<SseReader['end']> } {
  const reader = new SseReader(provider)
  for (let i = 0; i < body.length; i += size) {
    const failure = reader.push(body.slice(i, i + size))
    if (failure) return { reader, result: { failure, end: 'incomplete' } }
  }
  return { reader, result: reader.end() }
}

const PARTS = ['## Summary\n', 'The team agreed ', 'on the plan.', '\n## Tasks\n- **Anna**: send the draft']

describe('SseReader (a streamed reply and how it ended)', () => {
  it('reads a whole reply in any split, and calls it complete with [DONE]', () => {
    const body = stream(PARTS, { finish: 'stop', done: true })
    for (const size of [1, 3, 7, 64, body.length]) {
      const { reader, result } = read(body, size)
      expect(reader.text, `split ${size}`).toBe(PARTS.join(''))
      expect(result, `split ${size}`).toEqual({ failure: null, end: 'complete' })
      expect(reader.done).toBe(true)
    }
  })

  it('takes a finish_reason "stop" without [DONE] as complete (servers that send no [DONE])', () => {
    expect(read(stream(PARTS, { finish: 'stop' }), 5).result).toEqual({ failure: null, end: 'complete' })
  })

  it('reads a last line that has no line break', () => {
    const body = stream(PARTS) + data({ choices: [{ delta: { content: '.' }, finish_reason: 'stop' }] })
    const { reader, result } = read(body, 9)
    expect(reader.text).toBe(PARTS.join('') + '.')
    expect(result.end).toBe('complete')
  })

  it('calls a reply cut at the output limit "truncated", with or without [DONE], and keeps its text', () => {
    for (const done of [true, false]) {
      const { reader, result } = read(stream(PARTS, { finish: 'length', done }), 11)
      expect(result).toEqual({ failure: null, end: 'truncated' })
      expect(reader.text).toBe(PARTS.join(''))
      expect(reader.endError('truncated')).toEqual({
        text: { key: 'llm.errTruncated', vars: { provider: 'DeepSeek' } },
        detail: 'finish_reason=length'
      })
    }
    expect(read(stream(PARTS, { finish: 'model_length' }), 4, 'mistral').result.end).toBe('truncated')
  })

  it('calls a stream that stops without [DONE] and without a finish_reason "incomplete"', () => {
    for (const cut of [10, 120, stream(PARTS).length]) {
      const { result, reader } = read(stream(PARTS).slice(0, cut), 6)
      expect(result, `cut at ${cut}`).toEqual({ failure: null, end: 'incomplete' })
      expect(reader.endError('incomplete')).toEqual({
        text: { key: 'llm.errIncomplete', vars: { provider: 'DeepSeek' } },
        detail: 'stream ended without [DONE]'
      })
    }
    // An empty body (the server closed at once) is incomplete too.
    expect(new SseReader('deepseek').end()).toEqual({ failure: null, end: 'incomplete' })
  })

  it('names a custom server by the label it is given', () => {
    const { reader } = read(stream(['x']), 3, 'localhost:11434')
    expect(reader.endError('incomplete').text).toEqual({ key: 'llm.errIncomplete', vars: { provider: 'localhost:11434' } })
  })

  it('returns a failure reported inside the stream', () => {
    const body = stream(PARTS) + data({ error: { code: 502, message: 'Provider disconnected' } }) + '\n\n'
    const { result } = read(body, 13, 'openrouter')
    expect(result.failure?.text.key).toBe('llm.errServer')
  })

  it('reads nothing after [DONE]', () => {
    const body = stream(['a'], { finish: 'stop', done: true }) + data({ choices: [{ delta: { content: 'late' } }] }) + '\n'
    const { reader } = read(body, 2)
    expect(reader.text).toBe('a')
  })
})

describe('stripThinking (a local model that thinks in the text)', () => {
  it('drops a leading <think> block', () => {
    expect(stripThinking('<think>plan it</think>\n\nThe answer.')).toBe('\n\nThe answer.')
    expect(stripThinking('  <THINK>\nhmm\n</THINK>Title')).toBe('Title')
  })
  it('drops everything up to a lone </think>', () => {
    expect(stripThinking('reasoning here</think>The answer.')).toBe('The answer.')
  })
  it('gives nothing while the thinking is not closed', () => {
    expect(stripThinking('<think>still thinking')).toBe('')
  })
  it('keeps a text without thinking, and tags in the middle of an answer', () => {
    expect(stripThinking('Plain answer.')).toBe('Plain answer.')
    expect(stripThinking('Use <think> and </think> tags.')).toBe('Use <think> and </think> tags.')
  })
})
