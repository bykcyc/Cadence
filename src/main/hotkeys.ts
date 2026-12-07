import { powerMonitor } from 'electron'
import { uIOhook, UiohookKey } from 'uiohook-napi'
import type { HotkeyBinding, HotkeyMode } from '@shared/types'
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
let started = false
let labels = new Map<string, string>()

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

// ---- matching ----
// Right-hand modifiers count as their left twins (AltGr / right Ctrl: Windows often reports
// Ctrl+Alt as Ctrl + right Alt), see RIGHT_TO_LEFT in @shared/hotkey-chords.

function dispatch(actions: HotkeyAction[]): void {
  for (const a of actions) {
    try {
      if (a.type === 'activate') {
        log('info', 'hotkey activate:', a.kind, `(${labels.get(a.kind) ?? '?'})`)
        handlers.onActivate(a.kind, a.mode, a.tentative)
      } else if (a.type === 'deactivate') {
        handlers.onDeactivate(a.kind, a.mode)
      } else if (a.type === 'cancel') {
        log('info', 'hotkey cancel:', a.kind, `(${labels.get(a.kind) ?? '?'}): another key joined, a different shortcut`)
        handlers.onCancel(a.kind, a.mode)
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

function onKeydown(e: { keycode: number }): void {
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

function onKeyup(e: { keycode: number }): void {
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
  if (resolver.heldKeys > 0) log('info', `hotkeys: forgot ${resolver.heldKeys} held key(s), ${why}`)
  dispatch(resolver.reset())
}

let listening = false

export function startHotkeys(h: Handlers): void {
  handlers = h
  if (started) return
  if (!listening) {
    // Once only: a stop + start must not register every listener twice.
    listening = true
    uIOhook.on('keydown', onKeydown)
    uIOhook.on('keyup', onKeyup)
    powerMonitor.on('lock-screen', () => clearKeyState('screen locked'))
    powerMonitor.on('unlock-screen', () => clearKeyState('screen unlocked'))
    powerMonitor.on('resume', () => clearKeyState('resumed from sleep'))
  }
  uIOhook.start()
  started = true
}

export function setBindings(list: { kind: string; binding: HotkeyBinding }[]): void {
  labels = new Map(list.map(({ kind, binding }) => [kind, labelForKeys(binding.keys)]))
  const { dropped, actions } = resolver.setBindings(
    list.map(({ kind, binding }) => ({ kind, keys: binding.keys, mode: binding.mode }))
  )
  for (const d of dropped) {
    log('warn', `hotkeys: ${d.kind} (${labels.get(d.kind) ?? '?'}) uses the same keys as ${d.sameAs}, so it is ignored`)
  }
  dispatch(actions)
}

export function stopHotkeys(): void {
  if (!started) return
  try {
    uIOhook.stop()
  } catch {
    /* ignore */
  }
  started = false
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
}

export function endCapture(): void {
  captureCb = null
  captureCurrent = []
  captureMax = []
}
