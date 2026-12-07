import { describe, it, expect } from 'vitest'
import {
  RIGHT_TO_LEFT,
  findDuplicate,
  isModifierKey,
  isModifierOnly,
  normalizeChord,
  normalizeKey,
  sameChord
} from './hotkey-chords'

// uiohook keycodes (libuiohook VC_*): modifiers and a few ordinary keys.
const Ctrl = 0x001d
const CtrlRight = 0x0e1d
const Alt = 0x0038
const AltRight = 0x0e38
const Shift = 0x002a
const ShiftRight = 0x0036
const Meta = 0x0e5b
const MetaRight = 0x0e5c
const Space = 0x0039
const R = 0x0013

describe('modifier keys', () => {
  it('knows the eight modifier keys and nothing else', () => {
    for (const k of [Ctrl, CtrlRight, Alt, AltRight, Shift, ShiftRight, Meta, MetaRight]) {
      expect(isModifierKey(k), String(k)).toBe(true)
    }
    expect(isModifierKey(Space)).toBe(false)
    expect(isModifierKey(R)).toBe(false)
  })

  it('maps each right-hand modifier to its left twin', () => {
    expect(RIGHT_TO_LEFT).toEqual({ [CtrlRight]: Ctrl, [AltRight]: Alt, [ShiftRight]: Shift, [MetaRight]: Meta })
    expect(normalizeKey(AltRight)).toBe(Alt)
    expect(normalizeKey(Space)).toBe(Space)
  })
})

describe('normalizeChord / sameChord', () => {
  it('is sorted, without repeats, with left modifiers only', () => {
    expect(normalizeChord([Space, CtrlRight, Ctrl])).toEqual([Ctrl, Space])
    expect(normalizeChord(new Set([R, AltRight, Ctrl]))).toEqual([R, Ctrl, Alt].sort((a, b) => a - b))
  })

  it('compares chords regardless of order and left/right modifiers', () => {
    expect(sameChord([Ctrl, Space], [Space, CtrlRight])).toBe(true)
    expect(sameChord([Ctrl, Alt, Space], [Ctrl, Space])).toBe(false)
    expect(sameChord([Ctrl, Shift, Space], [Ctrl, Alt, Space])).toBe(false)
  })

  it('an empty chord is never the same as anything', () => {
    expect(sameChord([], [])).toBe(false)
  })
})

describe('isModifierOnly', () => {
  it('is true for chords of Ctrl / Alt / Shift / Win only', () => {
    expect(isModifierOnly([Ctrl, Meta])).toBe(true)
    expect(isModifierOnly([MetaRight, AltRight])).toBe(true)
  })
  it('is false with any other key, or for no keys', () => {
    expect(isModifierOnly([Ctrl, Space])).toBe(false)
    expect(isModifierOnly([])).toBe(false)
  })
})

describe('findDuplicate', () => {
  const others = [
    { name: 'Dictation', keys: [Ctrl, Space] },
    { name: 'Read aloud', keys: [Ctrl, Alt, R] }
  ]
  it('names the hotkey that already uses the chord', () => {
    expect(findDuplicate([Space, CtrlRight], others)?.name).toBe('Dictation')
    expect(findDuplicate([AltRight, R, Ctrl], others)?.name).toBe('Read aloud')
  })
  it('is null for a free chord', () => {
    expect(findDuplicate([Ctrl, Shift, Space], others)).toBeNull()
    expect(findDuplicate([], others)).toBeNull()
  })
})
