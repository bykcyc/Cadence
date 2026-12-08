// Pure chord matcher (no electron / native imports) so it can be unit-tested.
import type { HotkeyMode } from '@shared/types'
import { isModifierKey, isModifierOnly, normalizeChord, normalizeKey } from '@shared/hotkey-chords'

// `rightToLeft` maps right-hand modifier keycodes to their left equivalents, so AltGr and
// right-Ctrl/Shift/Meta still match a binding stored with the left keycode.
export function chordMatches(
  pressed: Iterable<number>,
  keys: number[],
  rightToLeft: Record<number, number> = {}
): boolean {
  if (keys.length === 0) return false
  const norm = (c: number): number => rightToLeft[c] ?? c
  const p = new Set<number>()
  for (const c of pressed) p.add(norm(c))
  const k = new Set<number>()
  for (const c of keys) k.add(norm(c))
  if (p.size !== k.size) return false
  for (const c of k) if (!p.has(c)) return false
  return true
}

/** True when EVERY chord key is currently held, even if extra keys are also down. Used to keep a
 *  hold-mode binding active until a chord key is actually released — pressing unrelated keys must
 *  not drop it (an exact-match drop turned a stuck modifier + any keystroke into a start/stop storm). */
export function chordHeld(
  pressed: Iterable<number>,
  keys: number[],
  rightToLeft: Record<number, number> = {}
): boolean {
  if (keys.length === 0) return false
  const norm = (c: number): number => rightToLeft[c] ?? c
  const p = new Set<number>()
  for (const c of pressed) p.add(norm(c))
  for (const c of keys) if (!p.has(norm(c))) return false
  return true
}

/** Whether a binding should be active now: activate only on an EXACT chord (so Ctrl+Space doesn't
 *  fire under Ctrl+Shift+Space), but once active stay active while the chord keys are held. */
export function isActive(
  wasActive: boolean,
  pressed: Iterable<number>,
  keys: number[],
  rightToLeft: Record<number, number> = {}
): boolean {
  return wasActive
    ? chordHeld(pressed, keys, rightToLeft)
    : chordMatches(pressed, keys, rightToLeft)
}

// ---- ChordResolver: turns global key events into hotkey actions ----

export interface ChordBinding {
  kind: string
  keys: number[]
  mode: HotkeyMode
}

export type HotkeyAction =
  /** A press. `tentative`: a hold-mode chord made only of modifiers (Ctrl+Win). It starts at once,
   *  but a 'cancel' follows if a non-modifier key joins while it is held (Win+Ctrl+Left), or another
   *  modifier within the taint window. */
  | { type: 'activate'; kind: string; mode: HotkeyMode; tentative: boolean }
  | { type: 'deactivate'; kind: string; mode: HotkeyMode }
  /** The press turned out to be some other shortcut: undo what its 'activate' started. */
  | { type: 'cancel'; kind: string; mode: HotkeyMode }
  /** A longer chord was completed right after a shorter one fired (Ctrl+Space, then Alt for
   *  Ctrl+Alt+Space): the press belongs to the longer one. `from` gets no 'deactivate'. */
  | { type: 'supersede'; from: string; fromMode: HotkeyMode; to: string; mode: HotkeyMode }
  /** Only for main.log. The chord of `kind` was pressed while `keys` still counted as held from
   *  before it, silent for `ageMs`: their key-up was missed, so they were forgotten and the chord
   *  goes on as pressed (see stuckKeyMs). */
  | { type: 'unstuck'; kind: string; keys: number[]; ageMs: number }
  /** Only for main.log. All keys of `kind` are down, but `keys` are held too (pressed lately), so it
   *  does not fire. */
  | { type: 'blocked'; kind: string; keys: number[] }
  /** Only for main.log. A modifier-only toggle chord was down (armed) when `key` went down too: it
   *  is some other shortcut (Win+Ctrl+Left), so it does not fire when released. */
  | { type: 'dropped'; kind: string; key: number }

export interface ResolverOptions {
  /** How long after a chord fires a longer chord may still take the press over. */
  supersedeWindowMs?: number
  /** How long a tentative (hold-mode, modifier-only) chord can still be cancelled by another
   *  modifier. A non-modifier key cancels it at any time: while Win (or Ctrl+Alt) is held, every
   *  such key is a shortcut (Win+Ctrl+Left switches desktops), not typing. */
  taintWindowMs?: number
  /** A key that is not part of the running chord and had no key-down (auto-repeat included) for
   *  this long is taken as released when the next key goes down: its key-up was missed (the
   *  Ctrl+Alt+Del screen or a UAC prompt swallows them), and a key stuck as "held" would block
   *  every chord or turn Ctrl+Space into Ctrl+Alt+Space. */
  staleKeyMs?: number
  /** Sooner than staleKeyMs, for the case that matters most: a chord's keys go down while other
   *  keys still count as held from before it, with no key-down for this long. A key really held
   *  that long keeps repeating its key-down (or was pressed on purpose just before the chord), so
   *  these are taken as released and the chord fires. Seen 2026-12-08: a Ctrl+Win press did not
   *  stop a dictation twice in a row, then fired 10 s later (staleKeyMs). */
  stuckKeyMs?: number
}

interface Bound {
  kind: string
  mode: HotkeyMode
  norm: number[]
  set: ReadonlySet<number>
  modOnly: boolean
}

interface Gesture {
  b: Bound
  since: number
  /** armed: a modifier-only toggle chord, fires when released. active: fired on press. */
  state: 'armed' | 'active'
}

function sameNorm(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((k, i) => k === b[i])
}

function isStrictSubset(small: ReadonlySet<number>, big: ReadonlySet<number>): boolean {
  if (small.size >= big.size) return false
  for (const k of small) if (!big.has(k)) return false
  return true
}

/**
 * Global hotkey state machine (pure: the caller feeds key events and runs the returned actions).
 *
 * - A chord with a non-modifier key (Ctrl+Space) fires on the key-down that completes it exactly,
 *   and is released when any of its keys goes up. Extra keys never change a running chord (a stuck
 *   modifier plus normal typing used to start and stop dictation on every keystroke).
 * - A chord made only of modifiers (Ctrl+Win) in toggle mode fires on release, and only if no other
 *   key was pressed while it was held: Win+Ctrl+Left/Right/D switch virtual desktops and must not
 *   start a dictation. In hold mode it starts on press (so holding it still records) but is
 *   cancelled when a non-modifier key joins while it is held, or another modifier joins within
 *   the taint window.
 * - Chords fire only on a key-down, never on a key-up: releasing Alt first from Ctrl+Alt+Space must
 *   not fire Ctrl+Space. When one chord contains another, the longest match wins: a key-down that
 *   completes a longer chord right after a shorter one fired hands the press over ('supersede').
 * - Auto-repeat (a key-down for a key that is already held) is ignored. Modifiers may be released
 *   in any order: the first chord key that goes up ends the chord (unless its left/right twin is
 *   still down), and the chord's other keys are forgotten, so a missed key-up cannot leave them
 *   stuck. Keys outside the running chord that have been silent for staleKeyMs are forgotten too.
 * - Bindings with the same chord are rejected: the first one wins (see setBindings).
 */
export class ChordResolver {
  private bindings: Bound[] = []
  /** held keys -> time of their last key-down (auto-repeat refreshes it) */
  private readonly pressed = new Map<number, number>()
  private current: Gesture | null = null
  private readonly supersedeWindowMs: number
  private readonly taintWindowMs: number
  private readonly staleKeyMs: number
  private readonly stuckKeyMs: number

  constructor(opts: ResolverOptions = {}) {
    this.supersedeWindowMs = opts.supersedeWindowMs ?? 500
    this.taintWindowMs = opts.taintWindowMs ?? 1000
    this.staleKeyMs = opts.staleKeyMs ?? 10_000
    this.stuckKeyMs = opts.stuckKeyMs ?? 2_000
  }

  /** Number of keys currently considered held. */
  get heldKeys(): number {
    return this.pressed.size
  }

  /** Replace the bindings. A binding with the same chord as an earlier one (order, repeats and
   *  left/right modifiers ignored) is dropped and reported. Empty chords are skipped. The key state
   *  is reset, so a chord that was down gets its 'deactivate'. */
  setBindings(list: ChordBinding[]): {
    dropped: { kind: string; sameAs: string }[]
    actions: HotkeyAction[]
  } {
    const actions = this.reset()
    const kept: Bound[] = []
    const dropped: { kind: string; sameAs: string }[] = []
    for (const { kind, keys, mode } of list) {
      const norm = normalizeChord(keys)
      if (norm.length === 0) continue
      const same = kept.find((k) => sameNorm(k.norm, norm))
      if (same) {
        dropped.push({ kind, sameAs: same.kind })
        continue
      }
      kept.push({ kind, mode, norm, set: new Set(norm), modOnly: isModifierOnly(keys) })
    }
    this.bindings = kept
    return { dropped, actions }
  }

  /** Forget every held key (their key-ups can be missed: screen lock, sleep). A chord that had
   *  fired gets its 'deactivate'; an armed modifier-only chord is dropped without firing. */
  reset(): HotkeyAction[] {
    const c = this.current
    this.current = null
    this.pressed.clear()
    return c && c.state === 'active' ? [{ type: 'deactivate', kind: c.b.kind, mode: c.b.mode }] : []
  }

  keydown(code: number, now: number): HotkeyAction[] {
    if (this.pressed.has(code)) {
      this.pressed.set(code, now) // auto-repeat of a held key: it is still down
      return []
    }
    this.forgetStale(now)
    this.pressed.set(code, now)
    const out: HotkeyAction[] = []
    const c = this.current
    if (c && c.b.set.has(normalizeKey(code))) return out // the twin of a chord key (left + right Ctrl)
    const exact = this.exactMatch()
    if (!c) {
      if (exact) this.start(exact, now, out)
      else this.matchPastExtras(code, now, out)
      return out
    }
    // Another key joined the running chord.
    if (exact && isStrictSubset(c.b.set, exact.set)) {
      // It completed a longer chord: the longest match wins.
      if (c.state === 'armed') {
        // The modifier-only chord never fired: just start the longer one.
        this.current = null
        this.start(exact, now, out)
        return out
      }
      const window = c.b.modOnly ? this.taintWindowMs : this.supersedeWindowMs
      if (now - c.since <= window) {
        if (exact.modOnly && exact.mode === 'toggle') {
          // The longer chord fires on its release; the shorter one's press is undone now.
          out.push({ type: 'cancel', kind: c.b.kind, mode: c.b.mode })
          this.current = { b: exact, since: now, state: 'armed' }
        } else {
          out.push({
            type: 'supersede',
            from: c.b.kind,
            fromMode: c.b.mode,
            to: exact.kind,
            mode: exact.mode
          })
          this.current = { b: exact, since: c.since, state: 'active' }
        }
        return out
      }
      return out // too late: the running chord keeps the press
    }
    if (c.state === 'armed') {
      // A modifier-only chord with another key is some other shortcut: it will not fire.
      this.current = null
      out.push({ type: 'dropped', kind: c.b.kind, key: code })
      return out
    }
    if (
      c.b.modOnly &&
      c.b.mode === 'hold' &&
      (!isModifierKey(code) || now - c.since <= this.taintWindowMs)
    ) {
      // Win+Ctrl held, then Left (even after a pause): a system shortcut, not a dictation.
      out.push({ type: 'cancel', kind: c.b.kind, mode: c.b.mode })
      this.current = null
      return out
    }
    return out // extra keys never change a running chord
  }

  keyup(code: number): HotkeyAction[] {
    if (!this.pressed.has(code)) return []
    this.pressed.delete(code)
    const c = this.current
    const key = normalizeKey(code)
    if (!c || !c.b.set.has(key)) return []
    // Its left/right twin is still down (Right Ctrl tapped while Left Ctrl holds the chord): the
    // chord is still held.
    for (const k of this.pressed.keys()) if (normalizeKey(k) === key) return []
    this.current = null
    const { kind, mode } = c.b
    const out: HotkeyAction[] =
      c.state === 'armed'
        ? [
            { type: 'activate', kind, mode, tentative: false },
            { type: 'deactivate', kind, mode }
          ]
        : [{ type: 'deactivate', kind, mode }]
    // Self-heal: forget the chord's other keys too (with their left/right twins). If a partner's
    // key-up was missed, it would otherwise stay "held" and make the next keystroke match.
    for (const k of [...this.pressed.keys()]) if (c.b.set.has(normalizeKey(k))) this.pressed.delete(k)
    return out
  }

  private forgetStale(now: number): void {
    const chord = this.current?.b.set
    for (const [k, at] of [...this.pressed]) {
      if (now - at > this.staleKeyMs && !chord?.has(normalizeKey(k))) this.pressed.delete(k)
    }
  }

  /** `code` went down and completed every key of a chord, but other keys count as held too. If all
   *  of them went down before the chord began and have been silent for stuckKeyMs, their key-ups
   *  were missed: forget them and start the chord ('unstuck'). Otherwise say what blocks it
   *  ('blocked'); either way main.log gets a line. */
  private matchPastExtras(code: number, now: number, out: HotkeyAction[]): void {
    const key = normalizeKey(code)
    const last = new Map<number, number>() // normalized key -> its latest key-down
    for (const [k, at] of this.pressed) {
      const n = normalizeKey(k)
      last.set(n, Math.max(last.get(n) ?? 0, at))
    }
    // The longest chord that is fully down (Ctrl+Alt+Space before Ctrl+Space).
    const b = this.bindings
      .filter((x) => x.set.has(key) && x.norm.every((k) => last.has(k)))
      .sort((x, y) => y.norm.length - x.norm.length)[0]
    if (!b) return
    const chordStart = Math.min(...b.norm.map((k) => last.get(k) ?? now))
    const extras = [...this.pressed].filter(([k]) => !b.set.has(normalizeKey(k)))
    if (extras.length === 0) return
    const keys = extras.map(([k]) => k)
    if (!extras.every(([, at]) => at < chordStart && now - at >= this.stuckKeyMs)) {
      out.push({ type: 'blocked', kind: b.kind, keys })
      return
    }
    for (const k of keys) this.pressed.delete(k)
    out.push({ type: 'unstuck', kind: b.kind, keys, ageMs: now - Math.max(...extras.map(([, at]) => at)) })
    this.start(b, now, out)
  }

  private exactMatch(): Bound | null {
    const p = normalizeChord(this.pressed.keys())
    return this.bindings.find((b) => sameNorm(b.norm, p)) ?? null
  }

  private start(b: Bound, now: number, out: HotkeyAction[]): void {
    if (b.modOnly && b.mode === 'toggle') {
      this.current = { b, since: now, state: 'armed' }
      return
    }
    this.current = { b, since: now, state: 'active' }
    out.push({ type: 'activate', kind: b.kind, mode: b.mode, tentative: b.modOnly })
  }
}
