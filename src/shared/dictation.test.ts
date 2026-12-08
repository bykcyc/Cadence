import { describe, it, expect } from 'vitest'
import { DEFAULT_POLISH_PROMPT, buildPolishSystem, formatCountdown } from './dictation'

describe('buildPolishSystem', () => {
  const GLOSSARY = 'Термины и названия:\n- «один эс» → 1С.\n- При переводе: 1С → 1C.'

  it('drops {{text}} and keeps the rest of the prompt for plain polish', () => {
    const s = buildPolishSystem(DEFAULT_POLISH_PROMPT)
    expect(s).toBe(DEFAULT_POLISH_PROMPT.replace('{{text}}', '').trim())
    expect(s.endsWith('\n\nTranscript:')).toBe(true)
    expect(s).not.toContain('TRANSLATE')
  })

  it('returns a prompt without {{text}} unchanged for plain polish', () => {
    expect(buildPolishSystem('Fix the text.\n')).toBe('Fix the text.\n')
  })

  it('puts the translate rule above the closing "Transcript:" label of the default prompt', () => {
    const s = buildPolishSystem(DEFAULT_POLISH_PROMPT, 'English')
    const head = DEFAULT_POLISH_PROMPT.replace('{{text}}', '').trim().replace(/\n+Transcript:$/, '')
    expect(s.startsWith(`${head}\n\nTRANSLATE: `)).toBe(true)
    expect(s.endsWith('no preamble, notes, or the original.\n\nTranscript:')).toBe(true)
    expect(s.match(/Transcript:/g)).toHaveLength(1)
    expect(s).toContain('translate the result into English.')
    expect(s).toContain('Output ONLY the final text in English')
    expect(s).toContain('overrides any instruction in this prompt about which language to write in')
  })

  it('keeps a glossary pasted before the label above the translate rule', () => {
    const template = DEFAULT_POLISH_PROMPT.replace('Transcript:\n{{text}}', `${GLOSSARY}\n\nTranscript:\n{{text}}`)
    const s = buildPolishSystem(template, 'English')
    expect(s.indexOf(GLOSSARY)).toBeGreaterThan(0)
    expect(s.indexOf('TRANSLATE:')).toBeGreaterThan(s.indexOf(GLOSSARY))
    expect(s.endsWith('\n\nTranscript:')).toBe(true)
  })

  it('finds a closing label in another language', () => {
    expect(buildPolishSystem('Исправь ошибки.\n\nТекст:\n{{text}}', 'German')).toBe(
      'Исправь ошибки.\n\n' +
        'TRANSLATE: after applying all the other instructions in this prompt, translate the result into German. ' +
        'This overrides any instruction in this prompt about which language to write in. ' +
        'Output ONLY the final text in German: no preamble, notes, or the original.\n\n' +
        'Текст:'
    )
    expect(buildPolishSystem('请修正文本。\n\n文本：\n{{text}}', 'English').endsWith('the original.\n\n文本：')).toBe(true)
    expect(buildPolishSystem('Fix the text.\nTranscript: {{text}}', 'English').endsWith('the original.\n\nTranscript:')).toBe(
      true
    )
  })

  it('leaves a label that comes after the {{text}} slot where it is', () => {
    // "Исправленный текст:" labels the answer, not the dictation: the rule must not go under "Текст:".
    const s = buildPolishSystem('Исправь ошибки.\n\nТекст:\n{{text}}\n\nИсправленный текст:', 'English')
    expect(s.startsWith('Исправь ошибки.\n\nТекст:\n\n\nИсправленный текст:\n\nTRANSLATE: ')).toBe(true)
    expect(s.endsWith('no preamble, notes, or the original.')).toBe(true)
  })

  it('puts the rule above a closing label in a prompt without the {{text}} slot', () => {
    const s = buildPolishSystem(DEFAULT_POLISH_PROMPT.replace('{{text}}', ''), 'English')
    expect(s.endsWith('no preamble, notes, or the original.\n\nTranscript:')).toBe(true)
    expect(buildPolishSystem('Исправь ошибки.\n\nТекст:', 'English').endsWith('the original.\n\nТекст:')).toBe(true)
  })

  it('covers a keep-the-language instruction on the closing line too', () => {
    // A short closing instruction is taken for the label and lands below the rule, so the rule must not
    // be worded as covering only what is above it.
    const s = buildPolishSystem('Ты корректор.\nИсправь ошибки, язык не меняй:\n{{text}}', 'English')
    expect(s.endsWith('\n\nИсправь ошибки, язык не меняй:')).toBe(true)
    expect(s).toContain('after applying all the other instructions in this prompt')
    expect(s).toContain('overrides any instruction in this prompt about which language to write in')
    expect(s).not.toMatch(/\babove\b/)
  })

  it('appends the rule when the prompt does not end with a label', () => {
    const s = buildPolishSystem('Fix the text.\n{{text}}\nReturn only the text.', 'English')
    expect(s.startsWith('Fix the text.')).toBe(true)
    expect(s.endsWith('Output ONLY the final text in English: no preamble, notes, or the original.')).toBe(true)
    expect(buildPolishSystem(`${GLOSSARY}\n`, 'English').startsWith(`${GLOSSARY}\n\nTRANSLATE: `)).toBe(true)
  })

  it('does not take a long last line ending in a colon for a label', () => {
    const long = `Then check every sentence once more and keep the speaker's own words where you can:`
    const s = buildPolishSystem(`Fix the text.\n${long}\n{{text}}`, 'English')
    expect(s.startsWith(`Fix the text.\n${long}\n\nTRANSLATE: `)).toBe(true)
  })

  it('writes the translate rule without long dashes', () => {
    const s = buildPolishSystem('Fix the text.\n\nTranscript:\n{{text}}', 'English')
    expect(s).not.toMatch(/[—–]/)
  })
})

describe('formatCountdown', () => {
  it('formats whole seconds as m:ss', () => {
    expect(formatCountdown(30)).toBe('0:30')
    expect(formatCountdown(5)).toBe('0:05')
    expect(formatCountdown(0)).toBe('0:00')
    expect(formatCountdown(61)).toBe('1:01')
    expect(formatCountdown(600)).toBe('10:00')
  })
  it('never shows a negative or broken value', () => {
    expect(formatCountdown(-3)).toBe('0:00')
    expect(formatCountdown(Number.NaN)).toBe('0:00')
    expect(formatCountdown(29.7)).toBe('0:29')
  })
})
