import { describe, it, expect } from 'vitest'
import {
  chordMatches,
  chordHeld,
  isActive,
  ChordResolver,
  type HotkeyAction,
  type ResolverOptions
} from './hotkey-match'

// Synthetic keycodes (values don't matter, only the set logic).
const Ctrl = 29
const Alt = 56
const AltRight = 3640
const Shift = 42
const R = 19
const Space = 57
const Backspace = 14
const D = 32
const R2L = { [AltRight]: Alt }

describe('chordMatches', () => {
  it('matches an exact chord regardless of order', () => {
    expect(chordMatches([Ctrl, Alt, R], [Ctrl, Alt, R])).toBe(true)
    expect(chordMatches([R, Ctrl, Alt], [Ctrl, Alt, R])).toBe(true)
  })

  it('treats right Alt as left Alt via the map (fixes Ctrl+Alt+R / AltGr)', () => {
    expect(chordMatches([Ctrl, AltRight, R], [Ctrl, Alt, R], R2L)).toBe(true)
    // Without the mapping the right Alt would NOT match — the original bug.
    expect(chordMatches([Ctrl, AltRight, R], [Ctrl, Alt, R])).toBe(false)
  })

  it('rejects partial chords and extra keys', () => {
    expect(chordMatches([Ctrl, Alt], [Ctrl, Alt, R])).toBe(false)
    expect(chordMatches([Ctrl, Alt, R, Space], [Ctrl, Alt, R])).toBe(false)
    expect(chordMatches([Ctrl, Shift, R], [Ctrl, Alt, R], R2L)).toBe(false)
  })

  it('an empty binding never matches', () => {
    expect(chordMatches([Ctrl], [])).toBe(false)
    expect(chordMatches([], [])).toBe(false)
  })
})

describe('chordHeld (all chord keys down, extras allowed)', () => {
  it('true when every chord key is held, even with extra keys down', () => {
    expect(chordHeld([Ctrl, Space], [Ctrl, Space])).toBe(true)
    expect(chordHeld([Ctrl, Space, Backspace], [Ctrl, Space])).toBe(true)
  })
  it('false when a chord key is missing', () => {
    expect(chordHeld([Ctrl], [Ctrl, Space])).toBe(false)
    expect(chordHeld([Space, Backspace], [Ctrl, Space])).toBe(false)
  })
  it('normalizes right-hand modifiers', () => {
    expect(chordHeld([Ctrl, AltRight, R], [Ctrl, Alt, R], R2L)).toBe(true)
  })
})

describe('isActive (activate exact, stay active while held)', () => {
  const keys = [Ctrl, Space]
  it('activates only on an exact chord', () => {
    expect(isActive(false, [Ctrl, Space], keys)).toBe(true)
    expect(isActive(false, [Ctrl, Space, Shift], keys)).toBe(false) // extra key → not a clean activate
  })
  it('STORM GUARD: once active, an unrelated keystroke does NOT drop it', () => {
    // A missed key-up leaves Ctrl+Space "stuck"; pressing backspace used to break the exact match
    // and start/stop a dictation cycle on every keystroke. Now it stays active.
    expect(isActive(true, [Ctrl, Space, Backspace], keys)).toBe(true)
  })
  it('deactivates only when a chord key is actually released', () => {
    expect(isActive(true, [Ctrl], keys)).toBe(false) // Space released
    expect(isActive(true, [Backspace], keys)).toBe(false) // both chord keys gone
  })
})

// ---- ChordResolver ----
// Real uiohook keycodes for the modifiers (isModifierKey knows them); any other number is a key.
const CtrlRight = 0x0e1d
const Meta = 0x0e5b // Win
const Left = 0xe04b
const Del = 0x0e53
const A = 30

type Bound = { kind: string; keys: number[]; mode: 'hold' | 'toggle' }

function make(bindings: Bound[], opts: ResolverOptions = {}): ChordResolver {
  const r = new ChordResolver(opts)
  r.setBindings(bindings)
  return r
}

const on = (kind: string, mode: 'hold' | 'toggle', tentative = false): HotkeyAction => ({
  type: 'activate',
  kind,
  mode,
  tentative
})
const off = (kind: string, mode: 'hold' | 'toggle'): HotkeyAction => ({ type: 'deactivate', kind, mode })

describe('ChordResolver: presses and releases', () => {
  it('fires on the key-down that completes the chord and ends on the first chord key-up', () => {
    const r = make([{ kind: 'plain', keys: [Ctrl, Space], mode: 'hold' }])
    expect(r.keydown(Ctrl, 0)).toEqual([])
    expect(r.keydown(Space, 10)).toEqual([on('plain', 'hold')])
    expect(r.keyup(Space)).toEqual([off('plain', 'hold')])
    expect(r.keyup(Ctrl)).toEqual([])
    expect(r.heldKeys).toBe(0)
  })

  it('ignores auto-repeat key-downs of held keys', () => {
    const r = make([{ kind: 'plain', keys: [Ctrl, Space], mode: 'toggle' }])
    r.keydown(Ctrl, 0)
    expect(r.keydown(Space, 10)).toEqual([on('plain', 'toggle')])
    expect(r.keydown(Space, 540)).toEqual([])
    expect(r.keydown(Space, 570)).toEqual([])
    expect(r.keydown(Ctrl, 600)).toEqual([])
    expect(r.keyup(Space)).toEqual([off('plain', 'toggle')])
  })

  it('fires again on the next press', () => {
    const r = make([{ kind: 'plain', keys: [Ctrl, Space], mode: 'toggle' }])
    const acts: HotkeyAction[] = []
    for (const t of [0, 1000]) {
      acts.push(...r.keydown(Ctrl, t), ...r.keydown(Space, t + 10), ...r.keyup(Space), ...r.keyup(Ctrl))
    }
    expect(acts.filter((a) => a.type === 'activate')).toHaveLength(2)
  })

  it('ends the chord once, whatever order its keys are released in', () => {
    const bindings: Bound[] = [{ kind: 'translate', keys: [Ctrl, Alt, Space], mode: 'hold' }]
    for (const order of [
      [Ctrl, Alt, Space],
      [Alt, Space, Ctrl],
      [Space, Ctrl, Alt]
    ]) {
      const r = make(bindings)
      r.keydown(Ctrl, 0)
      r.keydown(Alt, 5)
      expect(r.keydown(Space, 10)).toEqual([on('translate', 'hold')])
      const ups = order.flatMap((k) => r.keyup(k))
      expect(ups).toEqual([off('translate', 'hold')])
      expect(r.heldKeys).toBe(0)
    }
  })

  it('never fires on a key-up: releasing Alt first from Ctrl+Alt+Space does not fire Ctrl+Space', () => {
    const r = make([
      { kind: 'plain', keys: [Ctrl, Space], mode: 'hold' },
      { kind: 'translate', keys: [Ctrl, Alt, Space], mode: 'hold' }
    ])
    const acts = [
      ...r.keydown(Ctrl, 0),
      ...r.keydown(Alt, 10),
      ...r.keydown(Space, 20),
      ...r.keyup(Alt),
      ...r.keyup(Space),
      ...r.keyup(Ctrl)
    ]
    expect(acts).toEqual([on('translate', 'hold'), off('translate', 'hold')])
  })

  it('STORM GUARD: extra keys never stop or restart a running chord', () => {
    const r = make([{ kind: 'plain', keys: [Ctrl, Space], mode: 'hold' }])
    r.keydown(Ctrl, 0)
    expect(r.keydown(Space, 10)).toEqual([on('plain', 'hold')])
    expect(r.keydown(Backspace, 2000)).toEqual([])
    expect(r.keyup(Backspace)).toEqual([])
    expect(r.keydown(A, 2100)).toEqual([])
    expect(r.keyup(A)).toEqual([])
    expect(r.keyup(Space)).toEqual([off('plain', 'hold')])
  })

  it('matches right-hand modifiers as their left twins (AltGr reported as right Alt)', () => {
    const r = make([{ kind: 'tts', keys: [Ctrl, Alt, R], mode: 'toggle' }])
    r.keydown(Ctrl, 0)
    r.keydown(AltRight, 5)
    expect(r.keydown(R, 10)).toEqual([on('tts', 'toggle')])
    expect(r.keyup(R)).toEqual([off('tts', 'toggle')])
  })

  it('a twin of a held chord key changes nothing', () => {
    const r = make([{ kind: 'plain', keys: [Ctrl, Space], mode: 'hold' }])
    r.keydown(Ctrl, 0)
    expect(r.keydown(Space, 10)).toEqual([on('plain', 'hold')])
    expect(r.keydown(CtrlRight, 20)).toEqual([])
  })

  it('releasing the twin of a held chord key does not end the chord (Left Ctrl still holds it)', () => {
    const r = make([{ kind: 'plain', keys: [Ctrl, Space], mode: 'hold' }])
    r.keydown(Ctrl, 0)
    expect(r.keydown(Space, 10)).toEqual([on('plain', 'hold')])
    r.keydown(CtrlRight, 500)
    expect(r.keyup(CtrlRight)).toEqual([])
    expect(r.keyup(Ctrl)).toEqual([off('plain', 'hold')])
    expect(r.keyup(Space)).toEqual([])
    expect(r.heldKeys).toBe(0)
  })

  it('a modifier-only toggle chord held with both twins fires once, when the last one goes up', () => {
    const r = make([{ kind: 'polish', keys: [Ctrl, Meta], mode: 'toggle' }])
    r.keydown(Ctrl, 0)
    r.keydown(Meta, 10)
    r.keydown(CtrlRight, 20)
    expect(r.keyup(Ctrl)).toEqual([])
    expect(r.keyup(CtrlRight)).toEqual([on('polish', 'toggle'), off('polish', 'toggle')])
    expect(r.keyup(Meta)).toEqual([])
  })
})

describe('ChordResolver: the longest match wins', () => {
  const bindings: Bound[] = [
    { kind: 'plain', keys: [Ctrl, Space], mode: 'hold' },
    { kind: 'translate', keys: [Ctrl, Alt, Space], mode: 'hold' }
  ]

  it('Ctrl+Space, then Alt within the window: the press goes over to Ctrl+Alt+Space', () => {
    const r = make(bindings, { supersedeWindowMs: 500 })
    r.keydown(Ctrl, 0)
    expect(r.keydown(Space, 100)).toEqual([on('plain', 'hold')])
    expect(r.keydown(Alt, 300)).toEqual([
      { type: 'supersede', from: 'plain', fromMode: 'hold', to: 'translate', mode: 'hold' }
    ])
    expect(r.keyup(Space)).toEqual([off('translate', 'hold')])
  })

  it('Ctrl, Alt, then Space fires only the longer chord', () => {
    const r = make(bindings)
    expect([...r.keydown(Ctrl, 0), ...r.keydown(Alt, 10), ...r.keydown(Space, 20)]).toEqual([
      on('translate', 'hold')
    ])
  })

  it('after the window the running chord keeps the press', () => {
    const r = make(bindings, { supersedeWindowMs: 500 })
    r.keydown(Ctrl, 0)
    expect(r.keydown(Space, 100)).toEqual([on('plain', 'hold')])
    expect(r.keydown(Alt, 700)).toEqual([])
    expect(r.keyup(Alt)).toEqual([])
    expect(r.keyup(Space)).toEqual([off('plain', 'hold')])
  })
})

describe('ChordResolver: chords of modifiers only (Ctrl+Win)', () => {
  it('toggle mode fires on release when no other key was pressed', () => {
    for (const releaseFirst of [Meta, Ctrl]) {
      const r = make([{ kind: 'polish', keys: [Ctrl, Meta], mode: 'toggle' }])
      expect(r.keydown(Ctrl, 0)).toEqual([])
      expect(r.keydown(Meta, 30)).toEqual([])
      expect(r.keydown(Meta, 560)).toEqual([]) // auto-repeat
      expect(r.keyup(releaseFirst)).toEqual([on('polish', 'toggle'), off('polish', 'toggle')])
      expect(r.keyup(releaseFirst === Meta ? Ctrl : Meta)).toEqual([])
    }
  })

  it('toggle mode: Win+Ctrl+Left (switch desktop) fires nothing', () => {
    const r = make([{ kind: 'polish', keys: [Ctrl, Meta], mode: 'toggle' }])
    const acts = [
      ...r.keydown(Meta, 0),
      ...r.keydown(Ctrl, 20),
      ...r.keydown(Left, 100),
      ...r.keyup(Left),
      ...r.keydown(Left, 400),
      ...r.keyup(Left),
      ...r.keyup(Ctrl),
      ...r.keyup(Meta)
    ]
    // Only a line for main.log: Left broke the chord, nothing starts.
    expect(acts).toEqual([{ type: 'dropped', kind: 'polish', key: Left }])
  })

  it('toggle mode: a clean press after a desktop switch fires again', () => {
    const r = make([{ kind: 'polish', keys: [Ctrl, Meta], mode: 'toggle' }])
    r.keydown(Ctrl, 0)
    r.keydown(Meta, 10)
    r.keydown(D, 50) // Win+Ctrl+D
    r.keyup(D)
    r.keyup(Meta)
    expect(r.keydown(Meta, 900)).toEqual([])
    expect(r.keyup(Meta)).toEqual([on('polish', 'toggle'), off('polish', 'toggle')])
  })

  it('hold mode starts on press (tentative), and another key within the taint window cancels it', () => {
    const r = make([{ kind: 'plain', keys: [Ctrl, Meta], mode: 'hold' }], { taintWindowMs: 1000 })
    r.keydown(Ctrl, 0)
    expect(r.keydown(Meta, 10)).toEqual([on('plain', 'hold', true)])
    expect(r.keydown(Left, 200)).toEqual([{ type: 'cancel', kind: 'plain', mode: 'hold' }])
    expect([...r.keyup(Left), ...r.keyup(Meta), ...r.keyup(Ctrl)]).toEqual([])
  })

  it('hold mode: a non-modifier key cancels it at any time while held (Win+Ctrl, a pause, then Right)', () => {
    const Right = 0xe04d
    const r = make([{ kind: 'polish', keys: [Ctrl, Meta], mode: 'hold' }], { taintWindowMs: 1000 })
    r.keydown(Meta, 0)
    expect(r.keydown(Ctrl, 50)).toEqual([on('polish', 'hold', true)])
    expect(r.keydown(Right, 1550)).toEqual([{ type: 'cancel', kind: 'polish', mode: 'hold' }])
    // The release after the desktop switch delivers nothing: no LLM request, no paste.
    expect([...r.keyup(Right), ...r.keyup(Ctrl), ...r.keyup(Meta)]).toEqual([])
    expect(r.keydown(A, 60_000)).toEqual([])
  })

  it('hold mode: after the taint window a stray modifier no longer cancels the dictation', () => {
    const r = make([{ kind: 'plain', keys: [Ctrl, Meta], mode: 'hold' }], { taintWindowMs: 1000 })
    r.keydown(Ctrl, 0)
    expect(r.keydown(Meta, 10)).toEqual([on('plain', 'hold', true)])
    expect(r.keydown(Shift, 2000)).toEqual([])
    expect(r.keyup(Shift)).toEqual([])
    expect(r.keyup(Meta)).toEqual([off('plain', 'hold')])
  })

  it('a chord with a non-modifier key is still never cancelled by an extra key', () => {
    const r = make([{ kind: 'plain', keys: [Ctrl, Space], mode: 'hold' }], { taintWindowMs: 1000 })
    r.keydown(Ctrl, 0)
    expect(r.keydown(Space, 10)).toEqual([on('plain', 'hold')])
    expect(r.keydown(Left, 100)).toEqual([])
    expect(r.keyup(Space)).toEqual([off('plain', 'hold')])
  })

  it('a longer modifier-only toggle chord takes over a tentative hold chord and fires on release', () => {
    const r = make([
      { kind: 'plain', keys: [Ctrl, Meta], mode: 'hold' },
      { kind: 'polish', keys: [Ctrl, Meta, Shift], mode: 'toggle' }
    ])
    r.keydown(Ctrl, 0)
    expect(r.keydown(Meta, 10)).toEqual([on('plain', 'hold', true)])
    expect(r.keydown(Shift, 200)).toEqual([{ type: 'cancel', kind: 'plain', mode: 'hold' }])
    expect(r.keyup(Shift)).toEqual([on('polish', 'toggle'), off('polish', 'toggle')])
    expect([...r.keyup(Meta), ...r.keyup(Ctrl)]).toEqual([])
  })

  it('an armed toggle chord gives way to a longer chord that completes', () => {
    const r = make([
      { kind: 'plain', keys: [Ctrl, Meta], mode: 'toggle' },
      { kind: 'polish', keys: [Ctrl, Meta, Space], mode: 'hold' }
    ])
    r.keydown(Ctrl, 0)
    expect(r.keydown(Meta, 10)).toEqual([])
    expect(r.keydown(Space, 50)).toEqual([on('polish', 'hold')])
    expect(r.keyup(Space)).toEqual([off('polish', 'hold')])
  })
})

describe('ChordResolver: bindings and key state', () => {
  it('drops a binding with the same chord as an earlier one (order and left/right ignored)', () => {
    const r = new ChordResolver()
    const { dropped } = r.setBindings([
      { kind: 'plain', keys: [Ctrl, Space], mode: 'hold' },
      { kind: 'polish', keys: [Space, CtrlRight], mode: 'toggle' },
      { kind: 'tts', keys: [Ctrl, Alt, R], mode: 'toggle' },
      { kind: 'translate', keys: [], mode: 'hold' }
    ])
    expect(dropped).toEqual([{ kind: 'polish', sameAs: 'plain' }])
    r.keydown(Ctrl, 0)
    expect(r.keydown(Space, 10)).toEqual([on('plain', 'hold')])
  })

  it('reset and new bindings end a running chord with its deactivate', () => {
    const r = make([{ kind: 'plain', keys: [Ctrl, Space], mode: 'hold' }])
    r.keydown(Ctrl, 0)
    r.keydown(Space, 10)
    expect(r.reset()).toEqual([off('plain', 'hold')])
    expect(r.heldKeys).toBe(0)
    expect(r.keyup(Space)).toEqual([])

    r.keydown(Ctrl, 100)
    r.keydown(Space, 110)
    const { actions } = r.setBindings([{ kind: 'plain', keys: [Ctrl, Space], mode: 'hold' }])
    expect(actions).toEqual([off('plain', 'hold')])
  })

  it('reset drops an armed toggle chord without firing it', () => {
    const r = make([{ kind: 'polish', keys: [Ctrl, Meta], mode: 'toggle' }])
    r.keydown(Ctrl, 0)
    r.keydown(Meta, 10)
    expect(r.reset()).toEqual([])
    expect(r.keyup(Meta)).toEqual([])
  })

  it('forgets keys whose key-up was missed (Ctrl+Alt+Del screen) once they are stale', () => {
    const bindings: Bound[] = [
      { kind: 'plain', keys: [Ctrl, Space], mode: 'hold' },
      { kind: 'translate', keys: [Ctrl, Alt, Space], mode: 'hold' }
    ]
    // Within the stale window the stuck keys still count: no chord matches.
    const early = make(bindings, { staleKeyMs: 10_000 })
    early.keydown(Ctrl, 0)
    early.keydown(Alt, 10)
    early.keydown(Del, 20) // the secure screen swallows all three key-ups
    // Ctrl is stuck too, so the chord "began" at 0, before Alt and Del: they are not taken as
    // stuck, the press only gets its log line.
    expect(early.keydown(Space, 5_000)).toEqual([{ type: 'blocked', kind: 'translate', keys: [Del] }])

    // Later, a fresh Ctrl+Space works (Alt and Del are forgotten, so it is not Ctrl+Alt+Space).
    const late = make(bindings, { staleKeyMs: 10_000 })
    late.keydown(Ctrl, 0)
    late.keydown(Alt, 10)
    late.keydown(Del, 20)
    expect(late.keydown(Ctrl, 30_000)).toEqual([]) // looks like auto-repeat: Ctrl is fresh again
    expect(late.keydown(Space, 30_050)).toEqual([on('plain', 'hold')])
  })

  it('a chord pressed while a key stuck from before it is held fires after 2 s (Ctrl+Win, 2026-12-08)', () => {
    const polish: Bound[] = [{ kind: 'polish', keys: [Ctrl, Meta], mode: 'toggle' }]
    // A key whose key-up was missed, 6 s before the press: forgotten, the press fires on release.
    const r = make(polish, { stuckKeyMs: 2_000, staleKeyMs: 10_000 })
    r.keydown(A, 0)
    r.keydown(Ctrl, 6_000)
    expect(r.keydown(Meta, 6_050)).toEqual([{ type: 'unstuck', kind: 'polish', keys: [A], ageMs: 6_050 }])
    expect(r.keyup(Meta)).toEqual([on('polish', 'toggle'), off('polish', 'toggle')])
    expect(r.keyup(Ctrl)).toEqual([])
    // The same for a hold-mode chord with a non-modifier key.
    const h = make([{ kind: 'plain', keys: [Ctrl, Space], mode: 'hold' }], { stuckKeyMs: 2_000 })
    h.keydown(Shift, 0)
    h.keydown(Ctrl, 3_000)
    expect(h.keydown(Space, 3_100)).toEqual([
      { type: 'unstuck', kind: 'plain', keys: [Shift], ageMs: 3_100 },
      on('plain', 'hold')
    ])
  })

  it('a key pressed on purpose just before the chord still blocks it', () => {
    const r = make([{ kind: 'polish', keys: [Ctrl, Meta], mode: 'toggle' }], { stuckKeyMs: 2_000 })
    r.keydown(Shift, 0)
    r.keydown(Ctrl, 1_000)
    expect(r.keydown(Meta, 1_100)).toEqual([{ type: 'blocked', kind: 'polish', keys: [Shift] }])
    expect([...r.keyup(Meta), ...r.keyup(Ctrl), ...r.keyup(Shift)]).toEqual([])
    // A key that keeps repeating is held for real, however long.
    const q = make([{ kind: 'polish', keys: [Ctrl, Meta], mode: 'toggle' }], { stuckKeyMs: 2_000 })
    for (let t = 0; t <= 5_000; t += 500) q.keydown(Shift, t)
    q.keydown(Ctrl, 5_100)
    expect(q.keydown(Meta, 5_200)).toEqual([{ type: 'blocked', kind: 'polish', keys: [Shift] }])
  })

  it('a key going down after the chord keys (Win+Ctrl+Left) is not taken as stuck', () => {
    const r = make([{ kind: 'polish', keys: [Ctrl, Meta], mode: 'toggle' }], { stuckKeyMs: 2_000 })
    r.keydown(Meta, 0)
    r.keydown(Ctrl, 20)
    r.keydown(Left, 100)
    r.keyup(Left)
    // Left again, long after: not a chord key, so nothing at all.
    expect(r.keydown(Left, 9_000)).toEqual([])
    expect([...r.keyup(Left), ...r.keyup(Ctrl), ...r.keyup(Meta)]).toEqual([])
  })

  it('auto-repeat keeps a long-held key fresh', () => {
    const r = make([{ kind: 'polish', keys: [Ctrl, Shift, Space], mode: 'hold' }], { staleKeyMs: 10_000 })
    for (let t = 0; t <= 20_000; t += 500) r.keydown(Shift, t)
    r.keydown(Ctrl, 20_100)
    expect(r.keydown(Space, 20_200)).toEqual([on('polish', 'hold')])
  })

  it('never forgets the keys of the running chord, however long it is held', () => {
    const r = make([{ kind: 'plain', keys: [Ctrl, Space], mode: 'hold' }], { staleKeyMs: 10_000 })
    r.keydown(Ctrl, 0)
    expect(r.keydown(Space, 10)).toEqual([on('plain', 'hold')])
    expect(r.keydown(A, 60_000)).toEqual([])
    expect(r.keyup(Ctrl)).toEqual([off('plain', 'hold')])
  })
})
