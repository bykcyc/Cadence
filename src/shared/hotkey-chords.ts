// Pure helpers for hotkey chords (sets of uiohook keycodes), shared by the main-process matcher and
// the Settings screen. No Electron or native imports, so the renderer and unit tests can use them.

// uiohook (libuiohook VC_*) keycodes of the modifier keys. They are part of libuiohook's ABI and do
// not change between versions; src/main/hotkeys.ts reads the same values from UiohookKey.
const CTRL = 0x001d
const CTRL_RIGHT = 0x0e1d
const ALT = 0x0038
const ALT_RIGHT = 0x0e38
const SHIFT = 0x002a
const SHIFT_RIGHT = 0x0036
const META = 0x0e5b // Win
const META_RIGHT = 0x0e5c

/** Right-hand modifiers map to their left twins, so AltGr / right Ctrl still match a binding stored
 *  with the left keycode (Windows often reports Ctrl+Alt as Ctrl + right Alt). */
export const RIGHT_TO_LEFT: Readonly<Record<number, number>> = {
  [CTRL_RIGHT]: CTRL,
  [ALT_RIGHT]: ALT,
  [SHIFT_RIGHT]: SHIFT,
  [META_RIGHT]: META
}

const MODIFIERS: ReadonlySet<number> = new Set([
  CTRL,
  CTRL_RIGHT,
  ALT,
  ALT_RIGHT,
  SHIFT,
  SHIFT_RIGHT,
  META,
  META_RIGHT
])

export function isModifierKey(code: number): boolean {
  return MODIFIERS.has(code)
}

export function normalizeKey(code: number): number {
  return RIGHT_TO_LEFT[code] ?? code
}

/** The chord as a sorted list of distinct normalized keycodes (its identity for matching). */
export function normalizeChord(keys: Iterable<number>): number[] {
  return [...new Set([...keys].map(normalizeKey))].sort((a, b) => a - b)
}

/** True when both key lists are the same chord (order, repeats and left/right modifiers ignored). */
export function sameChord(a: Iterable<number>, b: Iterable<number>): boolean {
  const x = normalizeChord(a)
  const y = normalizeChord(b)
  return x.length > 0 && x.length === y.length && x.every((k, i) => k === y[i])
}

/** A chord made only of Ctrl / Alt / Shift / Win (for example Ctrl+Win). Such a chord fires when it
 *  is released, and only if no other key was pressed while it was held: Win+Ctrl+Left and other
 *  system shortcuts start with the same keys. */
export function isModifierOnly(keys: Iterable<number>): boolean {
  const list = [...keys]
  return list.length > 0 && list.every(isModifierKey)
}

/** The first of `others` that uses the same chord as `keys`, or null. */
export function findDuplicate<T extends { keys: number[] }>(keys: number[], others: T[]): T | null {
  return others.find((o) => sameChord(keys, o.keys)) ?? null
}
