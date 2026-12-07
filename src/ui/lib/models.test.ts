import { describe, expect, it } from 'vitest'
import type { LlmModelInfo } from '@shared/types'
import { filterModels, formatContext, formatPrice, isFree } from './models'

const m = (id: string, name: string, p: number | null, c: number | null): LlmModelInfo => ({
  id,
  name,
  contextLength: 131072,
  promptPrice: p,
  completionPrice: c
})

const list = [
  m('nvidia/nemotron-3-ultra-550b-a55b', 'NVIDIA: Nemotron 3 Ultra', 0.6, 2.4),
  m('deepseek/deepseek-chat', 'DeepSeek: DeepSeek V3', 0.27, 1.1),
  m('meta-llama/llama-3.3-70b-instruct:free', 'Meta: Llama 3.3 70B (free)', 0, 0),
  m('openrouter/auto', 'Auto Router', null, null)
]

describe('filterModels', () => {
  it('returns everything for an empty query', () => {
    expect(filterModels(list, '  ', false)).toHaveLength(4)
  })
  it('matches all terms across id and name, case-insensitively', () => {
    expect(filterModels(list, 'NEMOTRON ultra', false).map((x) => x.id)).toEqual([
      'nvidia/nemotron-3-ultra-550b-a55b'
    ])
    expect(filterModels(list, 'deepseek v3', false)).toHaveLength(1) // "v3" only in the name
    expect(filterModels(list, 'nemotron deepseek', false)).toHaveLength(0)
  })
  it('free-only keeps models whose input and output are both $0', () => {
    expect(filterModels(list, '', true).map((x) => x.id)).toEqual([
      'meta-llama/llama-3.3-70b-instruct:free'
    ])
    expect(isFree(list[3])).toBe(false) // variable price is not "free"
  })
})

describe('formatting', () => {
  it('formats context windows', () => {
    expect(formatContext(131072)).toBe('131K')
    expect(formatContext(1048576)).toBe('1M')
    expect(formatContext(1_500_000)).toBe('1.5M')
    expect(formatContext(null)).toBe('')
  })
  it('formats prices per 1M tokens', () => {
    expect(formatPrice(0.15000000000000002)).toBe('$0.15')
    expect(formatPrice(3)).toBe('$3.00')
    expect(formatPrice(0.0025)).toBe('$0.0025')
    expect(formatPrice(0)).toBe('$0')
    expect(formatPrice(null)).toBe('')
  })
})
