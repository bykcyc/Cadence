import { describe, it, expect } from 'vitest'
import type { AppSettings, PublicSettings } from './types'
import {
  DEFAULT_CUSTOM_CONTEXT,
  MAX_CUSTOM_CONTEXT,
  MIN_CUSTOM_CONTEXT,
  contextOverflow,
  customChatEndpoint,
  customContext,
  customModelsEndpoint,
  customServerLabel,
  estimateTokens,
  keyReady,
  keyRequired,
  llmSetupProblem,
  requestTokens
} from './llm'

describe('customChatEndpoint (the chat address of a custom server)', () => {
  it('adds /v1/chat/completions to a bare server address', () => {
    expect(customChatEndpoint('http://localhost:11434')).toBe('http://localhost:11434/v1/chat/completions')
    expect(customChatEndpoint('http://localhost:11434/')).toBe('http://localhost:11434/v1/chat/completions')
    expect(customChatEndpoint('  http://127.0.0.1:1234  ')).toBe('http://127.0.0.1:1234/v1/chat/completions')
  })
  it('adds /chat/completions to a base address with a path', () => {
    expect(customChatEndpoint('http://localhost:11434/v1')).toBe('http://localhost:11434/v1/chat/completions')
    expect(customChatEndpoint('http://localhost:1234/v1/')).toBe('http://localhost:1234/v1/chat/completions')
    expect(customChatEndpoint('https://example.test/api/openai')).toBe('https://example.test/api/openai/chat/completions')
  })
  it('keeps a full chat address and its query', () => {
    expect(customChatEndpoint('http://host:8080/v1/chat/completions')).toBe('http://host:8080/v1/chat/completions')
    expect(customChatEndpoint('https://h.test/v1/?api-version=1#x')).toBe('https://h.test/v1/chat/completions?api-version=1')
  })
  it('refuses what is not an http(s) URL', () => {
    for (const v of ['', '   ', null, undefined, 'localhost:11434', 'ftp://host/v1', 'file:///C:/x', 'not a url']) {
      expect(customChatEndpoint(v), String(v)).toBeNull()
    }
  })
})

describe('customModelsEndpoint and customServerLabel', () => {
  it('puts /models next to the chat address', () => {
    expect(customModelsEndpoint('http://localhost:11434')).toBe('http://localhost:11434/v1/models')
    expect(customModelsEndpoint('http://h:1/v1/chat/completions')).toBe('http://h:1/v1/models')
    expect(customModelsEndpoint('')).toBeNull()
  })
  it('names the server by host and port, never by user name or password', () => {
    expect(customServerLabel('http://localhost:11434/v1')).toBe('localhost:11434')
    expect(customServerLabel('https://user:secret@llm.example.test/v1')).toBe('llm.example.test')
    expect(customServerLabel('')).toBe('OpenAI-compatible server')
  })
})

describe('what the provider still needs', () => {
  const s = (over: Partial<AppSettings>): AppSettings => ({ notesProvider: 'deepseek', customLlmUrl: '', ...over }) as AppSettings
  it('a cloud provider needs a key and a model', () => {
    expect(llmSetupProblem(s({}), null, 'deepseek-flash')).toBe('llm.errNoApiKey')
    expect(llmSetupProblem(s({}), 'sk-test', ' ')).toBe('llm.errNoModel')
    expect(llmSetupProblem(s({}), 'sk-test', 'deepseek-flash')).toBeNull()
  })
  it('a custom server needs an address and a model, not a key', () => {
    const custom = { notesProvider: 'custom' as const }
    expect(llmSetupProblem(s(custom), null, 'qwen3:8b')).toBe('llm.errNoBaseUrl')
    expect(llmSetupProblem(s({ ...custom, customLlmUrl: 'localhost' }), null, 'qwen3:8b')).toBe('llm.errNoBaseUrl')
    expect(llmSetupProblem(s({ ...custom, customLlmUrl: 'http://localhost:11434' }), null, '')).toBe('llm.errNoModel')
    expect(llmSetupProblem(s({ ...custom, customLlmUrl: 'http://localhost:11434' }), null, 'qwen3:8b')).toBeNull()
    expect(keyRequired('custom')).toBe(false)
    expect(keyRequired('mistral')).toBe(true)
  })
  it('the window: a key is ready when one is saved, or none is needed', () => {
    const p = (over: Partial<PublicSettings>): PublicSettings => ({ notesProvider: 'deepseek', notesApiKeyTails: {}, ...over }) as PublicSettings
    expect(keyReady(p({}))).toBe(false)
    expect(keyReady(p({ notesApiKeyTails: { deepseek: 'AAAA' } }))).toBe(true)
    expect(keyReady(p({ notesApiKeyTails: { deepseek: '' } }))).toBe(true) // a short key shows no tail
    expect(keyReady(p({ notesProvider: 'custom' }))).toBe(true)
  })
})

describe('estimateTokens', () => {
  it('counts about 4 Latin characters a token', () => {
    expect(estimateTokens('')).toBe(0)
    expect(estimateTokens('abcd'.repeat(100))).toBe(100)
  })
  it('counts Cyrillic denser, at about 2.5 characters a token', () => {
    expect(estimateTokens('а'.repeat(250))).toBe(100)
    // Russian text runs well above the Latin count for the same length.
    const ru = 'Договорились отправить выгрузку до пятницы. '.repeat(20)
    const en = 'We agreed to send the export by Friday, okay. '.repeat(20)
    expect(estimateTokens(ru)).toBeGreaterThan(estimateTokens(en) * 1.4)
  })
  it('counts a CJK character as a token', () => {
    expect(estimateTokens('会议纪要')).toBe(4)
  })
  it('is on the high side of a real count for a long meeting', () => {
    // 30,000 Russian words: a Qwen or Llama tokenizer counts about 2 tokens a word, the estimate more.
    const words = 'проект '.repeat(30_000)
    expect(estimateTokens(words)).toBeGreaterThan(60_000)
  })
})

describe('the context check of a custom server', () => {
  const custom = (ctx: unknown): AppSettings => ({ notesProvider: 'custom', customLlmContext: ctx }) as AppSettings
  it('keeps the context within the accepted range, 4096 when unset', () => {
    expect(customContext(custom(undefined))).toBe(DEFAULT_CUSTOM_CONTEXT)
    expect(customContext(custom(0))).toBe(DEFAULT_CUSTOM_CONTEXT)
    expect(customContext(custom(10))).toBe(MIN_CUSTOM_CONTEXT)
    expect(customContext(custom(1e12))).toBe(MAX_CUSTOM_CONTEXT)
    expect(customContext(custom(32768))).toBe(32768)
  })
  it('flags a request longer than the context, with the numbers', () => {
    expect(contextOverflow(custom(4096), 5000)).toEqual({ tokens: 5000, context: 4096 })
    expect(contextOverflow(custom(4096), 4096)).toBeNull()
  })
  it('never flags a cloud provider', () => {
    expect(contextOverflow({ notesProvider: 'deepseek', customLlmContext: 1024 } as AppSettings, 1e9)).toBeNull()
  })
  it('counts the messages, the template and the room for the reply', () => {
    expect(requestTokens(['abcd'.repeat(10), 'abcd'.repeat(5)], 100)).toBe(10 + 5 + 32 + 100)
  })
})
