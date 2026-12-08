import { describe, it, expect, vi, beforeEach } from 'vitest'
import { DEFAULT_POLISH_PROMPT, buildPolishSystem } from '@shared/dictation'
import { runPolish, runPolishTranslate } from './polish'

// Only the settings store and the chat call are replaced: what matters is the system message that
// reaches the provider in each mode.
const h = vi.hoisted(() => ({
  settings: { dictationPolishPrompt: '' } as Record<string, unknown>,
  calls: [] as { text: string; opts: { system?: string; temperature?: number } }[]
}))
vi.mock('../settings', () => ({ getSettings: () => h.settings }))
vi.mock('../providers/chat', () => ({
  chatComplete: async (text: string, opts: { system?: string; temperature?: number }) => {
    h.calls.push({ text, opts })
    return 'ok'
  }
}))

beforeEach(() => {
  h.settings.dictationPolishPrompt = DEFAULT_POLISH_PROMPT
  h.calls.length = 0
})

describe('polish job', () => {
  it('sends the plain editor prompt for polish, with the dictation as the user message', async () => {
    expect(await runPolish('raw text')).toBe('ok')
    expect(h.calls).toEqual([
      { text: 'raw text', opts: { system: buildPolishSystem(DEFAULT_POLISH_PROMPT), temperature: 0.2, noReasoning: true } }
    ])
    expect(h.calls[0].opts.system).not.toContain('TRANSLATE')
  })

  it('adds the translate rule above "Transcript:" for the chosen language', async () => {
    await runPolishTranslate('raw text', 'German')
    const system = h.calls[0].opts.system ?? ''
    expect(system).toBe(buildPolishSystem(DEFAULT_POLISH_PROMPT, 'German'))
    expect(system).toContain('translate the result into German.')
    expect(system.endsWith('\n\nTranscript:')).toBe(true)
    expect(h.calls[0].text).toBe('raw text')
    expect(h.calls[0].opts.temperature).toBe(0.2)
    expect((h.calls[0].opts as { noReasoning?: boolean }).noReasoning).toBe(true)
  })

  it('translates into English when no language is set', async () => {
    await runPolishTranslate('raw text', '')
    expect(h.calls[0].opts.system).toContain('translate the result into English.')
  })

  it('uses the prompt saved in the settings', async () => {
    h.settings.dictationPolishPrompt = 'Исправь ошибки.\n\nТекст:\n{{text}}'
    await runPolishTranslate('raw text', 'English')
    expect(h.calls[0].opts.system?.startsWith('Исправь ошибки.\n\nTRANSLATE: ')).toBe(true)
    expect(h.calls[0].opts.system?.endsWith('\n\nТекст:')).toBe(true)
  })
})
