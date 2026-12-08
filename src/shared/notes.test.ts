import { describe, it, expect } from 'vitest'
import type { AppSettings } from './types'
import {
  DEFAULT_NOTES_PROMPT,
  DEFAULT_NOTES_PROMPT_RU,
  cleanSecret,
  currentApiKey,
  effectiveNotesPrompt,
  fillNotesPrompt
} from './notes'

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

describe('effectiveNotesPrompt', () => {
  it('gives the Russian default while the stored prompt is still the general one', () => {
    expect(effectiveNotesPrompt(DEFAULT_NOTES_PROMPT, 'ru')).toBe(DEFAULT_NOTES_PROMPT_RU)
    expect(effectiveNotesPrompt(DEFAULT_NOTES_PROMPT.replace(/\n/g, '\r\n'), 'ru')).toBe(DEFAULT_NOTES_PROMPT_RU)
    expect(effectiveNotesPrompt('', 'ru')).toBe(DEFAULT_NOTES_PROMPT_RU)
    expect(effectiveNotesPrompt(undefined, 'en')).toBe(DEFAULT_NOTES_PROMPT)
    expect(effectiveNotesPrompt(DEFAULT_NOTES_PROMPT, 'de')).toBe(DEFAULT_NOTES_PROMPT)
  })

  it('keeps a prompt the user wrote, in any language', () => {
    expect(effectiveNotesPrompt('Synthetic prompt {{transcript}}', 'ru')).toBe('Synthetic prompt {{transcript}}')
  })

  it('has the placeholders the notes job fills', () => {
    for (const p of [DEFAULT_NOTES_PROMPT_RU, DEFAULT_NOTES_PROMPT]) expect(p).toContain('{{transcript}}')
    expect(DEFAULT_NOTES_PROMPT_RU).toContain('{{date}}')
  })
})
