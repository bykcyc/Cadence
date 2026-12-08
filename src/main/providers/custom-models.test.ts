import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const h = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  logged: [] as string[]
}))
vi.mock('../settings', () => ({ getSettings: () => h.settings }))
vi.mock('../logger', () => ({ log: (...args: unknown[]) => h.logged.push(args.map(String).join(' ')) }))

import { customModels, parseModelList } from './custom-models'

// A synthetic key: not a real one.
const KEY = 'local-test-key-0000000000CCCC'

beforeEach(() => {
  h.settings = { customLlmUrl: 'http://localhost:11434', notesApiKeys: {} }
  h.logged.length = 0
})
afterEach(() => vi.unstubAllGlobals())

describe('parseModelList', () => {
  it('reads the ids of an OpenAI-style list, sorted and without repeats', () => {
    const list = parseModelList({
      object: 'list',
      data: [{ id: 'qwen3:8b' }, { id: 'gemma3:4b', owned_by: 'library' }, { id: 'qwen3:8b' }, { id: '' }, { name: 'x' }, null]
    })
    expect(list.map((m) => m.id)).toEqual(['gemma3:4b', 'qwen3:8b'])
    expect(list[0]).toEqual({ id: 'gemma3:4b', name: 'gemma3:4b', contextLength: null, promptPrice: null, completionPrice: null })
  })
  it('keeps a context length the server names', () => {
    expect(parseModelList({ data: [{ id: 'a', max_context_length: 32768 }] })[0].contextLength).toBe(32768)
    expect(parseModelList({ data: [{ id: 'b', max_model_len: 8192 }] })[0].contextLength).toBe(8192)
  })
  it('is empty for anything else', () => {
    for (const v of [null, 'x', {}, { data: 'x' }]) expect(parseModelList(v)).toEqual([])
  })
})

describe('customModels', () => {
  it('asks GET /v1/models, with the key only when one is set', async () => {
    const calls: { url: string; headers: Record<string, string> }[] = []
    vi.stubGlobal('fetch', async (url: string, init: { headers: Record<string, string> }) => {
      calls.push({ url, headers: init.headers })
      return new Response(JSON.stringify({ data: [{ id: 'qwen3:8b' }] }), { status: 200 })
    })
    expect(await customModels()).toEqual({
      models: [{ id: 'qwen3:8b', name: 'qwen3:8b', contextLength: null, promptPrice: null, completionPrice: null }]
    })
    h.settings.notesApiKeys = { custom: KEY }
    await customModels()
    expect(calls.map((c) => c.url)).toEqual(['http://localhost:11434/v1/models', 'http://localhost:11434/v1/models'])
    expect(calls[0].headers).toEqual({})
    expect(calls[1].headers).toEqual({ Authorization: `Bearer ${KEY}` })
  })
  it('says why there are no models', async () => {
    h.settings.customLlmUrl = ''
    expect(await customModels()).toEqual({ error: 'no server address' })
    h.settings.customLlmUrl = 'http://localhost:1234/v1'
    vi.stubGlobal('fetch', async () => new Response('nope', { status: 404 }))
    expect(await customModels()).toEqual({ error: 'HTTP 404' })
    vi.stubGlobal('fetch', async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
    })
    expect(await customModels()).toEqual({ error: 'fetch failed' })
    expect(h.logged.join('\n')).toContain('localhost:1234')
    expect(h.logged.join('\n')).not.toContain('CCCC')
  })
})
