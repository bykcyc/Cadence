import { powerMonitor } from 'electron'
import { uptime } from 'node:os'
import { uIOhook, UiohookKey } from 'uiohook-napi'
import type { HotkeyBinding, HotkeyMode } from '@shared/types'
import { isModifierKey } from '@shared/hotkey-chords'
import { ChordResolver, type HotkeyAction } from './hotkey-match'
import { log } from './logger'

// `kind` is a generic action id: dictation kinds ('plain'|'polish'|'translate') or 'tts'.
interface Handlers {
  /** `tentative`: a hold-mode chord of modifiers only (Ctrl+Win); onCancel may still follow. */
  onActivate: (kind: string, mode: HotkeyMode, tentative: boolean) => void
  onDeactivate: (kind: string, mode: HotkeyMode) => void
  /** Another key joined a tentative chord: it was a system shortcut, undo what onActivate started. */
  onCancel: (kind: string, mode: HotkeyMode) => void
  /** A longer chord completed right after `from` fired: the press belongs to `to`. */
  onSupersede: (from: string, fromMode: HotkeyMode, to: string, mode: HotkeyMode) => void
}

const noop = (): void => {}
let handlers: Handlers = {
  onActivate: noop,
  onDeactivate: noop,
  onCancel: noop,
  onSupersede: noop
}
let labels = new Map<string, string>()
/** The modifier keys of each binding (for the press trail in main.log). */
let bindingMods = new Map<string, number[]>()

// The key hook runs only while something needs it (item 4.3): a binding is on, or the Settings screen
// is capturing a new hotkey. Off, no keyboard or mouse event reaches this process at all (the hook
// passes every mouse move into JS otherwise).
let handlersSet = false
let hookRunning = false
let bindingCount = 0
/** stopHotkeys() was called (quit): the hook never starts again. */
let closed = false
/** Keys the hook sees held now, as reported (right-hand modifiers not mapped to their left twins). */
const held = new Set<number>()

// Matching lives in the pure ChordResolver (hotkey-match.ts, unit-tested). A longer chord may take
// a press over within 500 ms of a shorter one (Ctrl+Space, then Alt = Ctrl+Alt+Space); a hold-mode
// chord of modifiers only is cancelled by a non-modifier key at any time while it is held
// (Win+Ctrl+Left), or by another modifier within 1 s; a key silent for 10 s outside the running
// chord is taken as released (its key-up was missed).
const resolver = new ChordResolver({ supersedeWindowMs: 500, taintWindowMs: 1000, staleKeyMs: 10_000 })

let captureCb: ((b: { keys: number[]; label: string } | null) => void) | null = null
let captureCurrent: number[] = []
let captureMax: number[] = []

// ---- keycode labels ----
const REVERSE: Record<number, string> = {}
for (const [name, code] of Object.entries(UiohookKey)) {
  if (typeof code === 'number' && !(code in REVERSE)) REVERSE[code] = name
}
const FRIENDLY: Record<string, string> = {
  Ctrl: 'Ctrl',
  CtrlRight: 'RCtrl',
  Alt: 'Alt',
  AltRight: 'RAlt',
  Shift: 'Shift',
  ShiftRight: 'RShift',
  Meta: 'Win',
  MetaRight: 'RWin',
  Space: 'Space',
  Enter: 'Enter',
  Escape: 'Esc',
  Backspace: 'Backspace',
  Tab: 'Tab'
}

export function keycodeLabel(code: number): string {
  const name = REVERSE[code] ?? String(code)
  return FRIENDLY[name] ?? name
}

function modifierRank(code: number): number {
  const n = REVERSE[code] ?? ''
  if (/Ctrl/.test(n)) return 0
  if (/Alt/.test(n)) return 1
  if (/Shift/.test(n)) return 2
  if (/Meta/.test(n)) return 3
  return 9
}

export function labelForKeys(keys: number[]): string {
  return [...keys].sort((a, b) => modifierRank(a) - modifierRank(b)).map(keycodeLabel).join(' + ')
}

// ---- what main.log may say about keys ----
// Modifier keys by name, any other key only as "a key": the log must never show what was typed.

function keysText(keys: number[]): string {
  const mods = keys.filter(isModifierKey).map(keycodeLabel)
  const others = keys.length - mods.length
  return [...mods, ...(others ? [others === 1 ? 'another key' : `${others} other keys`] : [])].join(' + ')
}

// The modifier presses and releases the hook saw since the last chord that fired and the last
// other key (other keys only counted, never named; '?' is a key with no key code): when a press of
// a modifier chord does not fire, main.log can show whether the hook saw it.
const TRAIL_MAX = 24
const trail: string[] = []
let trailOthers = 0

function pushTrail(item: string): void {
  if (trailOthers) trail.push(`+${trailOthers} key(s)`)
  trailOthers = 0
  trail.push(item)
  if (trail.length > TRAIL_MAX) trail.splice(0, trail.length - TRAIL_MAX)
}

function noteKey(code: number, down: boolean): void {
  if (code === 0) {
    if (down) pushTrail('?')
    return
  }
  if (!isModifierKey(code)) {
    // Typing starts the trail over: Ctrl of copy and paste is no press of a chord.
    if (down) {
      trail.length = 0
      trailOthers++
    }
    return
  }
  pushTrail(`${keycodeLabel(code)}${down ? '↓' : '↑'}`)
}

/** A chord of two or more modifiers (Ctrl+Win) fires, and the trail holds more than this one press
 *  of them: an earlier press went unseen or did not fire, or a key-up was missed. Then the trail
 *  goes to main.log. A chord with one modifier (Ctrl+Space) is left out. */
function pressesUnclear(kind: string): boolean {
  const mods = bindingMods.get(kind) ?? []
  if (mods.length < 2) return false
  const names = new Set(mods.map(keycodeLabel))
  let downs = 0
  let ups = 0
  for (const t of trail) {
    const name = t.slice(0, -1)
    if (!names.has(name)) continue
    if (t.endsWith('↓')) downs++
    else if (t.endsWith('↑')) ups++
  }
  return downs > mods.length || ups > downs
}

// ---- how late key events arrive ----
// The hook thread takes each key event at once, but the app handles it on the main thread: while
// that thread is busy, a press waits (and a hotkey "does not react"). Windows stamps every event
// (ms since boot, 32 bits); the smallest gap to our clock is the baseline, more than LATE_MS above
// it is a late event.
const LATE_MS = 500
const LATE_LOG_EVERY_MS = 10_000
let lateBase = Number.POSITIVE_INFINITY
let lateLoggedAt = 0

function noteLate(time: unknown): void {
  if (typeof time !== 'number' || !Number.isFinite(time) || time <= 0) return
  const gap = (Math.round(uptime() * 1000) - time) | 0 // both wrap at 2^32 ms
  if (gap < lateBase) lateBase = gap
  const late = gap - lateBase
  if (late < LATE_MS) return
  const now = Date.now()
  if (now - lateLoggedAt < LATE_LOG_EVERY_MS) return
  lateLoggedAt = now
  log('warn', `hotkeys: a key event reached the app ${(late / 1000).toFixed(1)} s late (the main thread was busy)`)
}

function trailText(): string {
  const items = trailOthers ? [...trail, `+${trailOthers} key(s)`] : trail
  return items.length ? items.join(' ') : '(none)'
}

// ---- matching ----
// Right-hand modifiers count as their left twins (AltGr / right Ctrl: Windows often reports
// Ctrl+Alt as Ctrl + right Alt), see RIGHT_TO_LEFT in @shared/hotkey-chords.

function dispatch(actions: HotkeyAction[]): void {
  for (const a of actions) {
    try {
      if (a.type === 'activate') {
        log('info', 'hotkey activate:', a.kind, `(${labels.get(a.kind) ?? '?'})${pressesUnclear(a.kind) ? `; keys since the last one: ${trailText()}` : ''}`)
        trail.length = 0
        trailOthers = 0
        handlers.onActivate(a.kind, a.mode, a.tentative)
      } else if (a.type === 'deactivate') {
        handlers.onDeactivate(a.kind, a.mode)
      } else if (a.type === 'cancel') {
        log('info', 'hotkey cancel:', a.kind, `(${labels.get(a.kind) ?? '?'}): another key joined, a different shortcut`)
        handlers.onCancel(a.kind, a.mode)
      } else if (a.type === 'unstuck') {
        log(
          'info',
          `hotkey ${a.kind} (${labels.get(a.kind) ?? '?'}): ${keysText(a.keys)} still counted as held, silent for ` +
            `${(a.ageMs / 1000).toFixed(1)} s (key-up missed): forgotten, the press goes on; keys lately: ${trailText()}`
        )
      } else if (a.type === 'dropped') {
        log(
          'info',
          `hotkey ${a.kind} (${labels.get(a.kind) ?? '?'}) not fired: ${keysText([a.key])} went down while it was held ` +
            `(another shortcut); keys lately: ${trailText()}`
        )
      } else if (a.type === 'blocked') {
        log(
          'info',
          `hotkey ${a.kind} (${labels.get(a.kind) ?? '?'}) not fired: ${keysText(a.keys)} held too; keys lately: ${trailText()}`
        )
      } else {
        log('info', `hotkey supersede: ${a.from} -> ${a.to} (${labels.get(a.to) ?? '?'}): the longer chord wins`)
        handlers.onSupersede(a.from, a.fromMode, a.to, a.mode)
      }
    } catch (e) {
      log('error', 'hotkey handler failed:', e instanceof Error ? (e.stack ?? e.message) : String(e))
    }
  }
}

function cancelCapture(): void {
  const cb = captureCb
  endCapture()
  cb?.(null)
}

function onKeydown(e: { keycode: number; time?: number }): void {
  noteLate(e.time)
  if (!held.has(e.keycode)) noteKey(e.keycode, true) // not auto-repeat
  // A key with no key code (one a program sends, e.g. to keep the Start menu shut) is no key of any
  // hotkey: it must not break a chord that is held, or be captured as one.
  if (e.keycode === 0) return
  held.add(e.keycode)
  if (captureCb) {
    // Esc cancels the capture (it is never recorded as a hotkey), even when the window is not
    // focused: the capture is global.
    if (e.keycode === UiohookKey.Escape) {
      cancelCapture()
      return
    }
    if (!captureCurrent.includes(e.keycode)) captureCurrent.push(e.keycode)
    if (captureCurrent.length > captureMax.length) captureMax = [...captureCurrent]
    return
  }
  dispatch(resolver.keydown(e.keycode, Date.now()))
}

function onKeyup(e: { keycode: number; time?: number }): void {
  noteLate(e.time)
  if (e.keycode === 0) return
  noteKey(e.keycode, false)
  held.delete(e.keycode)
  if (captureCb) {
    captureCurrent = captureCurrent.filter((k) => k !== e.keycode)
    if (captureCurrent.length === 0 && captureMax.length > 0) {
      const keys = captureMax
      captureMax = []
      const cb = captureCb
      cb({ keys, label: labelForKeys(keys) })
    }
    return
  }
  dispatch(resolver.keyup(e.keycode))
}

/** Key-ups typed on the lock screen or during sleep never reach the hook: forget all held keys
 *  then, or Win and L from Win+L stay "held" and no chord matches until they are pressed again. */
function clearKeyState(why: string): void {
  held.clear()
  if (resolver.heldKeys > 0) log('info', `hotkeys: forgot ${resolver.heldKeys} held key(s), ${why}`)
  dispatch(resolver.reset())
}

let listening = false

/** The keys the hook sees held right now ([] while it is not running): the paste releases them. */
export function heldKeycodes(): number[] {
  return hookRunning ? [...held] : []
}

/** Whether the key hook runs now. */
export function hookIsRunning(): boolean {
  return hookRunning
}

/** Start or stop the key hook as needed: it runs while a binding is on or a hotkey is being captured. */
function syncHook(): void {
  const want = !closed && handlersSet && (bindingCount > 0 || captureCb !== null)
  if (want === hookRunning) return
  // Keys pressed or released while the hook was off were never seen: start (or end) clean.
  held.clear()
  dispatch(resolver.reset())
  if (want) {
    try {
      uIOhook.start()
      hookRunning = true
      log('info', `hotkeys: key hook started (${bindingCount} binding(s)${captureCb ? ', capturing a hotkey' : ''})`)
    } catch (e) {
      log('error', 'hotkeys: the key hook could not start:', e instanceof Error ? e.message : String(e))
    }
  } else {
    try {
      uIOhook.stop()
    } catch {
      /* ignore */
    }
    hookRunning = false
    log('info', closed ? 'hotkeys: key hook stopped' : 'hotkeys: key hook stopped, no hotkey is on')
  }
}

export function startHotkeys(h: Handlers): void {
  handlers = h
  handlersSet = true
  if (!listening) {
    // Once only: a stop + start must not register every listener twice.
    listening = true
    uIOhook.on('keydown', onKeydown)
    uIOhook.on('keyup', onKeyup)
    powerMonitor.on('lock-screen', () => clearKeyState('screen locked'))
    powerMonitor.on('unlock-screen', () => clearKeyState('screen unlocked'))
    powerMonitor.on('resume', () => clearKeyState('resumed from sleep'))
  }
  syncHook()
}

export function setBindings(list: { kind: string; binding: HotkeyBinding }[]): void {
  labels = new Map(list.map(({ kind, binding }) => [kind, labelForKeys(binding.keys)]))
  bindingMods = new Map(list.map(({ kind, binding }) => [kind, binding.keys.filter(isModifierKey)]))
  const { dropped, actions } = resolver.setBindings(
    list.map(({ kind, binding }) => ({ kind, keys: binding.keys, mode: binding.mode }))
  )
  for (const d of dropped) {
    log('warn', `hotkeys: ${d.kind} (${labels.get(d.kind) ?? '?'}) uses the same keys as ${d.sameAs}, so it is ignored`)
  }
  dispatch(actions)
  bindingCount = list.length - dropped.length
  syncHook()
}

/** Stop the key hook for good (the app quits). */
export function stopHotkeys(): void {
  closed = true
  syncHook()
}

/** Begin capturing a key combo for the settings UI. cb fires once: with the combo when the keys
 *  are released, or with null when Esc cancels the capture. */
export function beginCapture(cb: (b: { keys: number[]; label: string } | null) => void): void {
  // The matcher does not see the keys of a capture: start it clean, so a key that goes up during the
  // capture cannot stay "held" in it afterwards.
  dispatch(resolver.reset())
  captureCb = cb
  captureCurrent = []
  captureMax = []
  syncHook()
}

export function endCapture(): void {
  captureCb = null
  captureCurrent = []
  captureMax = []
  // Usually called from the capture's own key-up handler: stop the hook (if nothing else needs it)
  // once that handler has returned, not from inside it.
  setTimeout(syncHook, 0)
}
