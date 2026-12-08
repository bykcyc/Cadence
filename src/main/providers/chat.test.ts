import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { translate } from '@shared/i18n'

// The network is replaced in every test: no request leaves the machine. Keys and texts are synthetic.
const h = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  logged: [] as string[]
}))
vi.mock('../settings', () => ({ getSettings: () => h.settings }))
vi.mock('../logger', () => ({ log: (...args: unknown[]) => h.logged.push(args.map(String).join(' ')) }))
vi.mock('../i18n', () => ({
  mt: (key: string, vars?: Record<string, string | number>) => translate('en', key, vars),
  mainLocale: () => 'en'
}))

import { NO_REASONING, chatComplete, chatEndpoint } from './chat'

const KEY = 'sk-test-00000000000000000000DDDD'

interface Call {
  url: string
  headers: Record<string, string>
  body: Record<string, unknown>
  timeoutSignal: boolean
}
let calls: Call[] = []

/** Replaces fetch with replies in order (the last one repeats). */
function serve(...replies: (Response | Error | (() => Response))[]): void {
  let n = 0
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({
      url,
      headers: init.headers as Record<string, string>,
      body: JSON.parse(String(init.body)) as Record<string, unknown>,
      timeoutSignal: init.signal instanceof AbortSignal
    })
    const r = replies[Math.min(n++, replies.length - 1)]
    if (r instanceof Error) throw r
    return typeof r === 'function' ? r() : r.clone()
  })
}

function reply(content: unknown, finish: string | null = 'stop'): Response {
  return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: finish }] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  })
}

function cloud(): void {
  h.settings = {
    notesProvider: 'deepseek',
    notesModels: {},
    notesApiKeys: { deepseek: KEY },
    customLlmUrl: '',
    customLlmContext: 4096
  }
}

function custom(over: Record<string, unknown> = {}): void {
  h.settings = {
    notesProvider: 'custom',
    notesModels: { custom: 'qwen3:8b' },
    notesApiKeys: {},
    customLlmUrl: 'http://localhost:11434/v1',
    customLlmContext: 4096,
    ...over
  }
}

beforeEach(() => {
  calls = []
  h.logged.length = 0
  cloud()
})
afterEach(() => vi.unstubAllGlobals())

describe('chatComplete with a cloud provider', () => {
  it('sends the key and returns the text of a finished reply', async () => {
    serve(reply('  Polished text.  '))
    expect(await chatComplete('raw text', { system: 'Fix it.', noReasoning: true })).toBe('Polished text.')
    expect(calls[0].url).toBe('https://api.deepseek.com/chat/completions')
    expect(calls[0].headers.Authorization).toBe(`Bearer ${KEY}`)
    // The thinking switch is for local servers only.
    expect(calls[0].body).not.toHaveProperty('reasoning_effort')
    expect(calls[0].body).not.toHaveProperty('chat_template_kwargs')
    expect(calls[0].body.messages).toEqual([
      { role: 'system', content: 'Fix it.' },
      { role: 'user', content: 'raw text' }
    ])
    expect(h.logged.join('\n')).not.toContain(KEY)
  })

  it('refuses a reply cut off at the output limit, with a caption for the overlay', async () => {
    serve(reply('The first half of the polished', 'length'))
    const err = (await chatComplete('raw text').catch((e: unknown) => e)) as Error & { caption?: string }
    expect(err).toBeInstanceOf(Error)
    expect(err.message).toBe(translate('en', 'llm.errTruncated', { provider: 'DeepSeek' }))
    expect(err.caption).toBe('DeepSeek: reply cut off')
    expect(h.logged.join('\n')).toContain('finish_reason=length')
    expect(h.logged.join('\n')).not.toContain('first half')
  })

  it("refuses Mistral's model_length too", async () => {
    h.settings = { ...h.settings, notesProvider: 'mistral', notesApiKeys: { mistral: KEY } }
    serve(reply('Half', 'model_length'))
    await expect(chatComplete('x')).rejects.toThrow(translate('en', 'llm.errTruncated', { provider: 'Mistral' }))
  })

  it('still needs a key', async () => {
    h.settings.notesApiKeys = {}
    serve(reply('x'))
    await expect(chatComplete('x')).rejects.toThrow(translate('en', 'llm.errNoApiKey'))
    expect(calls).toHaveLength(0)
  })
})

describe('chatComplete with a custom OpenAI-compatible server', () => {
  it('sends no key when none is set, to the address in the settings, with a long time limit', async () => {
    custom()
    serve(reply('A title'))
    expect(await chatComplete('notes', { maxTokens: 4000 })).toBe('A title')
    expect(calls[0].url).toBe('http://localhost:11434/v1/chat/completions')
    expect(calls[0].headers).not.toHaveProperty('Authorization')
    expect(calls[0].body.model).toBe('qwen3:8b')
    expect(calls[0].body.max_tokens).toBe(4000)
    expect(calls[0].timeoutSignal).toBe(true)
    expect(h.logged.join('\n')).toContain('server=localhost:11434')
    expect(h.logged.join('\n')).toContain('keyTail=none')
  })

  it('sends a key when one is set', async () => {
    custom({ notesApiKeys: { custom: KEY } })
    serve(reply('ok'))
    await chatComplete('x')
    expect(calls[0].headers.Authorization).toBe(`Bearer ${KEY}`)
  })

  it('asks the model not to think, for titles and polish', async () => {
    custom()
    serve(reply('ok'))
    await chatComplete('x', { noReasoning: true })
    expect(calls[0].body).toMatchObject(NO_REASONING)
    await chatComplete('x')
    expect(calls[1].body).not.toHaveProperty('reasoning_effort')
  })

  it('asks once more without the thinking switch when the server refuses it (400)', async () => {
    custom()
    serve(new Response('{"error":{"message":"unknown field reasoning_effort"}}', { status: 400 }), reply('ok'))
    expect(await chatComplete('x', { noReasoning: true })).toBe('ok')
    expect(calls).toHaveLength(2)
    expect(calls[0].body).toHaveProperty('reasoning_effort', 'none')
    expect(calls[1].body).not.toHaveProperty('reasoning_effort')
    expect(calls[1].body).not.toHaveProperty('chat_template_kwargs')
  })

  it('leaves out thinking the model puts in the text', async () => {
    custom()
    serve(reply('<think>\nThe user wants a title.\n</think>\n\nBudget review'))
    expect(await chatComplete('x', { noReasoning: true })).toBe('Budget review')
  })

  it('does not send a text longer than the context, and says by how much', async () => {
    custom({ customLlmContext: 1024 })
    serve(reply('never'))
    const long = 'Договорились отправить выгрузку до пятницы. '.repeat(100) // synthetic
    const err = (await chatComplete(long, { system: 'Fix it.' }).catch((e: unknown) => e)) as Error & { caption?: string }
    expect(calls).toHaveLength(0)
    expect(err.message).toMatch(/^The text is about \d+ tokens, more than the server's context of 1024\./)
    expect(err.caption).toBe('Text too long for the model')
  })

  it('counts the room for the reply: a short title prompt fits where a polish of the same text does not', async () => {
    custom({ customLlmContext: 1024 })
    serve(reply('ok'))
    const text = 'word '.repeat(700) // about 875 tokens
    await expect(chatComplete(text, { replyTokens: 100 })).resolves.toBe('ok')
    await expect(chatComplete(text)).rejects.toThrow(/more than the server's context/)
  })

  it('needs an address, and says which server could not be reached', async () => {
    custom({ customLlmUrl: '' })
    serve(reply('x'))
    await expect(chatComplete('x')).rejects.toThrow(translate('en', 'llm.errNoBaseUrl'))
    custom({ customLlmUrl: 'http://127.0.0.1:1234' })
    serve(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }))
    const err = (await chatComplete('x').catch((e: unknown) => e)) as Error & { caption?: string }
    expect(err.message).toBe(translate('en', 'llm.errNetworkCustom', { provider: '127.0.0.1:1234' }))
    expect(err.caption).toBe('No connection to 127.0.0.1:1234')
  })

  it('maps an error reply of the server with its host as the name', async () => {
    custom()
    serve(new Response('{"error":"model \\"qwen3:8b\\" not found"}', { status: 404 }))
    await expect(chatComplete('x')).rejects.toThrow('localhost:11434 rejected the request (404).')
  })
})

describe('chatEndpoint', () => {
  it('gives the fixed address of a cloud provider and the typed one of a custom server', () => {
    expect(chatEndpoint({ notesProvider: 'openrouter', customLlmUrl: '' })).toBe('https://openrouter.ai/api/v1/chat/completions')
    expect(chatEndpoint({ notesProvider: 'custom', customLlmUrl: 'http://localhost:1234' })).toBe(
      'http://localhost:1234/v1/chat/completions'
    )
    expect(chatEndpoint({ notesProvider: 'custom', customLlmUrl: 'nope' })).toBeNull()
  })
})
