// Ctrl+V / Ctrl+C as a list of key steps, run in-process through uiohook-napi (inject.ts). Pure: no
// Electron or native imports, so the plan and its runner are unit-tested.
//
// The scheme is the one the PowerShell keybd_event script used, which fixed a paste that typed a
// literal "V": first release every modifier the user may still be physically holding from the
// hotkey (a lingering Shift turns Ctrl+V into Ctrl+Shift+V or a plain "V"), wait, then a clean
// Ctrl-down, letter-down, a short gap, letter-up, Ctrl-up.

// uiohook (libuiohook VC_*) keycodes: part of libuiohook's ABI, the same values as UiohookKey (see
// also @shared/hotkey-chords). uiohook's keyToggle maps them to Windows virtual keys for SendInput.
export const KEY = {
  Ctrl: 0x001d,
  CtrlRight: 0x0e1d,
  Alt: 0x0038,
  AltRight: 0x0e38,
  Shift: 0x002a,
  ShiftRight: 0x0036,
  Meta: 0x0e5b,
  MetaRight: 0x0e5c,
  C: 0x002e,
  V: 0x002f
} as const

export type KeyStep = { key: number; dir: 'down' | 'up' } | { waitMs: number }

/** Released before every paste, as the PowerShell script did (Shift, Ctrl, Alt, both Win keys). */
const ALWAYS_RELEASED = [KEY.Shift, KEY.Ctrl, KEY.Alt, KEY.Meta, KEY.MetaRight]
/** Right-hand twins: released only when the key hook saw them held (a stray key-up of a key that is
 *  not down is harmless, but there is no need to send more of them than before). */
const RIGHT_HAND = [KEY.ShiftRight, KEY.CtrlRight, KEY.AltRight]

/**
 * The modifier key-ups that come first. `held`: the keys the hook sees held now (any keycodes; [] when
 * the hook is not running). `keepCtrl`: Ctrl stays as it is (the copy, like the old script, leaves it
 * alone: Ctrl+C with Ctrl already down still copies).
 */
export function modifiersToRelease(held: readonly number[], keepCtrl: boolean): number[] {
  const out: number[] = ALWAYS_RELEASED.filter((k) => !(keepCtrl && k === KEY.Ctrl))
  for (const k of RIGHT_HAND) {
    if (keepCtrl && k === KEY.CtrlRight) continue
    if (held.includes(k)) out.push(k)
  }
  return out
}

/** Ctrl+V: wait 80 ms (the hotkey's own keys settle), release the modifiers, 30 ms, then the chord. */
export function pasteSteps(held: readonly number[]): KeyStep[] {
  return chordSteps(KEY.V, modifiersToRelease(held, false), 80)
}

/** Ctrl+C: as the paste, with a 30 ms start and Ctrl left as it is. */
export function copySteps(held: readonly number[]): KeyStep[] {
  return chordSteps(KEY.C, modifiersToRelease(held, true), 30)
}

function chordSteps(letter: number, release: readonly number[], leadMs: number): KeyStep[] {
  return [
    { waitMs: leadMs },
    ...release.map((key): KeyStep => ({ key, dir: 'up' })),
    { waitMs: 30 },
    { key: KEY.Ctrl, dir: 'down' },
    { key: letter, dir: 'down' },
    { waitMs: 20 },
    { key: letter, dir: 'up' },
    { key: KEY.Ctrl, dir: 'up' }
  ]
}

/**
 * Run the steps in order. A key-down that was sent always gets its key-up, even when a later toggle
 * throws: Ctrl must never stay down in the user's apps. The first error is rethrown at the end.
 */
export async function runKeySteps(
  steps: readonly KeyStep[],
  toggle: (key: number, dir: 'down' | 'up') => void,
  sleep: (ms: number) => Promise<void>
): Promise<void> {
  const down = new Set<number>()
  let error: unknown = null
  for (const step of steps) {
    if ('waitMs' in step) {
      if (error === null) await sleep(step.waitMs)
      continue
    }
    // After an error only the key-ups of keys this run pressed are sent.
    if (error !== null && (step.dir === 'down' || !down.has(step.key))) continue
    try {
      toggle(step.key, step.dir)
      if (step.dir === 'down') down.add(step.key)
      else down.delete(step.key)
    } catch (e) {
      error ??= e
    }
  }
  if (error !== null) throw error
}
