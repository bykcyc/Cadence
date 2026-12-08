import { describe, it, expect } from 'vitest'
import type { AppSettings } from './types'
import { cleanSecret, currentApiKey, fillNotesPrompt } from './notes'

describe('cleanSecret', () => {
  it('keeps printable ASCII only', () => {
    expect(cleanSecret(' sk-test-0000\r\n')).toBe('sk-test-0000')
    expect(cleanSecret('sk-\u200btest\u00a0-0000\ufeff')).toBe('sk-test-0000')
    expect(cleanSecret('sk-тест-0000')).toBe('sk--0000')
    expect(cleanSecret(undefined)).toBe('')
    expect(cleanSecret(42)).toBe('')
  })
})

describe('currentApiKey', () => {
  it('gives the cleaned key of the chosen provider, or null', () => {
    const s = {
      notesProvider: 'openrouter',
      notesApiKeys: { openrouter: ' sk-or-test-0000\n', deepseek: 'sk-test-1111' }
    } as unknown as AppSettings
    expect(currentApiKey(s)).toBe('sk-or-test-0000')
    expect(currentApiKey({ ...s, notesApiKeys: { openrouter: ' \u200b ' } } as AppSettings)).toBeNull()
    expect(currentApiKey({ ...s, notesApiKeys: {} } as AppSettings)).toBeNull()
  })
})

describe('fillNotesPrompt', () => {
  const values = { transcript: 'T $& $\' {{title}}', date: 'D', title: 'Synthetic $1', participants: 'A, B' }
  it('fills every placeholder in one pass, taking the values as they are', () => {
    expect(fillNotesPrompt('{{date}} {{title}} ({{participants}}): {{transcript}} {{transcript}}', values)).toBe(
      "D Synthetic $1 (A, B): T $& $' {{title}} T $& $' {{title}}"
    )
  })
  it('leaves other braces alone', () => {
    expect(fillNotesPrompt('{{other}} {title}', values)).toBe('{{other}} {title}')
  })
})
