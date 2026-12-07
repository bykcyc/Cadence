import { describe, it, expect } from 'vitest'
import {
  FLAT_LEVEL,
  MIC_FLAT_SEC,
  captureAlertMessage,
  isSevereAlert,
  meterFraction,
  meterPercent
} from './capture-alerts'
import { messages, translate, type Locale } from './i18n'

describe('meterFraction()', () => {
  it('is empty for digital silence, flat levels and junk', () => {
    expect(meterFraction(0)).toBe(0)
    expect(meterFraction(FLAT_LEVEL)).toBe(0)
    expect(meterFraction(FLAT_LEVEL / 2)).toBe(0)
    expect(meterFraction(-1)).toBe(0)
    expect(meterFraction(Number.NaN)).toBe(0)
  })

  it('is full at 1 and above, and grows with the level in between', () => {
    expect(meterFraction(1)).toBe(1)
    expect(meterFraction(5)).toBe(1)
    const steps = [0.001, 0.003, 0.02, 0.1, 0.5].map(meterFraction)
    for (let i = 1; i < steps.length; i++) expect(steps[i]).toBeGreaterThan(steps[i - 1])
  })

  it('shows quiet speech at about half and a mic noise floor as a visible sliver', () => {
    expect(meterFraction(0.02)).toBeGreaterThan(0.45)
    expect(meterFraction(0.02)).toBeLessThan(0.6)
    expect(meterFraction(0.001)).toBeGreaterThan(0.1)
  })

  it('meterPercent() rounds to whole percents', () => {
    expect(meterPercent(0)).toBe(0)
    expect(meterPercent(1)).toBe(100)
    expect(Number.isInteger(meterPercent(0.0123))).toBe(true)
  })
})

describe('captureAlertMessage()', () => {
  it('maps every alert kind to an existing English key', () => {
    for (const kind of [
      'micFailed',
      'systemFailed',
      'micFallback',
      'micFlat',
      'systemFlat',
      'outputSplit',
      'writeFailed',
      'startFailed'
    ] as const) {
      const { key } = captureAlertMessage({ kind })
      expect(messages.en, kind).toHaveProperty(key)
    }
  })

  it('says that the audio is no longer saved when a file can no longer be written', () => {
    expect(captureAlertMessage({ kind: 'writeFailed', detail: 'ENOSPC' })).toEqual({ key: 'record.writeFailed' })
  })

  it('passes the silence length and the start failure reason', () => {
    expect(captureAlertMessage({ kind: 'micFlat' }).vars).toEqual({ sec: MIC_FLAT_SEC })
    expect(captureAlertMessage({ kind: 'startFailed', detail: 'boom' }).vars).toEqual({
      reason: 'boom'
    })
    expect(captureAlertMessage({ kind: 'startFailed' }).vars).toEqual({ reason: '' })
  })

  it('names both output devices of a split, or a placeholder when one is unknown', () => {
    expect(
      captureAlertMessage({ kind: 'outputSplit', split: { call: 'Headset', recorded: 'Speakers' } }).vars
    ).toEqual({ call: 'Headset', recorded: 'Speakers' })
    expect(captureAlertMessage({ kind: 'outputSplit', split: { call: '', recorded: 'Speakers' } }).vars).toEqual({
      call: '?',
      recorded: 'Speakers'
    })
    expect(captureAlertMessage({ kind: 'outputSplit' }).vars).toEqual({ call: '?', recorded: '?' })
  })

  it('fills the split names into the text of every language', () => {
    const { key, vars } = captureAlertMessage({
      kind: 'outputSplit',
      split: { call: 'CALL-DEVICE', recorded: 'RECORDED-DEVICE' }
    })
    for (const lang of Object.keys(messages) as Locale[]) {
      expect(messages[lang], lang).toHaveProperty(key)
      const text = translate(lang, key, vars)
      expect(text, lang).toContain('CALL-DEVICE')
      expect(text, lang).toContain('RECORDED-DEVICE')
      expect(text, lang).not.toMatch(/[{}]/)
    }
  })

  it('treats lost tracks, an unwritable file and a failed start as severe, doubtful tracks as not', () => {
    expect(isSevereAlert('micFailed')).toBe(true)
    expect(isSevereAlert('systemFailed')).toBe(true)
    expect(isSevereAlert('writeFailed')).toBe(true)
    expect(isSevereAlert('startFailed')).toBe(true)
    expect(isSevereAlert('micFallback')).toBe(false)
    expect(isSevereAlert('micFlat')).toBe(false)
    expect(isSevereAlert('systemFlat')).toBe(false)
    expect(isSevereAlert('outputSplit')).toBe(false)
  })
})
