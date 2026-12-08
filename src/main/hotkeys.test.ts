import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'

// The key hook, recorded instead of installed: start/stop calls and the registered listeners.
const hook = vi.hoisted(() => {
  const listeners: Record<string, Array<(e: { keycode: number }) => void>> = {}
  return {
    listeners,
    start: vi.fn(),
    stop: vi.fn(),
    on: vi.fn((event: string, fn: (e: { keycode: number }) => void) => {
      ;(listeners[event] ??= []).push(fn)
    }),
    press(keycode: number) {
      for (const fn of listeners.keydown ?? []) fn({ keycode })
    },
    release(keycode: number) {
      for (const fn of listeners.keyup ?? []) fn({ keycode })
    }
  }
})

vi.mock('uiohook-napi', () => ({
  uIOhook: { start: hook.start, stop: hook.stop, on: hook.on },
  UiohookKey: { Ctrl: 29, CtrlRight: 3613, Alt: 56, Shift: 42, ShiftRight: 54, Meta: 3675, Space: 57, Escape: 1, R: 19 }
}))
vi.mock('electron', () => ({ powerMonitor: { on: vi.fn() } }))
vi.mock('./logger', () => ({ log: vi.fn() }))

const CTRL = 29
const SHIFT_RIGHT = 54
const SPACE = 57
const binding = { keys: [CTRL, SPACE], mode: 'hold' as const, label: 'Ctrl + Space' }
const handlers = { onActivate: vi.fn(), onDeactivate: vi.fn(), onCancel: vi.fn(), onSupersede: vi.fn() }

type Hotkeys = typeof import('./hotkeys')
let hk: Hotkeys

beforeEach(async () => {
  vi.resetModules()
  vi.useFakeTimers()
  hook.start.mockClear()
  hook.stop.mockClear()
  for (const k of Object.keys(hook.listeners)) delete hook.listeners[k]
  hk = await import('./hotkeys')
})

afterEach(() => {
  vi.useRealTimers()
})

describe('key hook only while needed', () => {
  it('does not start with no binding on', () => {
    hk.startHotkeys(handlers)
    hk.setBindings([])
    expect(hook.start).not.toHaveBeenCalled()
    expect(hk.hookIsRunning()).toBe(false)
  })

  it('starts with the first binding and stops when the last one goes', () => {
    hk.startHotkeys(handlers)
    hk.setBindings([{ kind: 'plain', binding }])
    expect(hook.start).toHaveBeenCalledTimes(1)
    hk.setBindings([{ kind: 'plain', binding }, { kind: 'tts', binding: { ...binding, keys: [CTRL, 19] } }])
    expect(hook.start).toHaveBeenCalledTimes(1)
    hk.setBindings([])
    expect(hook.stop).toHaveBeenCalledTimes(1)
    expect(hk.hookIsRunning()).toBe(false)
  })

  it('waits for the handlers before it starts', () => {
    hk.setBindings([{ kind: 'plain', binding }])
    expect(hook.start).not.toHaveBeenCalled()
    hk.startHotkeys(handlers)
    expect(hook.start).toHaveBeenCalledTimes(1)
  })

  it('runs for a hotkey capture in Settings, and stops after it when nothing else needs it', () => {
    hk.startHotkeys(handlers)
    hk.setBindings([])
    const got = vi.fn()
    hk.beginCapture(got)
    expect(hook.start).toHaveBeenCalledTimes(1)
    hook.press(CTRL)
    hook.press(SPACE)
    hook.release(SPACE)
    hook.release(CTRL)
    expect(got).toHaveBeenCalledWith({ keys: [CTRL, SPACE], label: 'Ctrl + Space' })
    hk.endCapture()
    expect(hook.stop).not.toHaveBeenCalled() // not from inside the hook's own handler
    vi.runAllTimers()
    expect(hook.stop).toHaveBeenCalledTimes(1)
  })

  it('keeps running after a capture while a binding is on', () => {
    hk.startHotkeys(handlers)
    hk.setBindings([{ kind: 'plain', binding }])
    hk.beginCapture(vi.fn())
    hk.endCapture()
    vi.runAllTimers()
    expect(hook.stop).not.toHaveBeenCalled()
    expect(hk.hookIsRunning()).toBe(true)
  })

  it('never starts again once stopped for the quit', () => {
    hk.startHotkeys(handlers)
    hk.setBindings([{ kind: 'plain', binding }])
    hk.stopHotkeys()
    expect(hook.stop).toHaveBeenCalledTimes(1)
    hk.setBindings([{ kind: 'plain', binding }])
    hk.beginCapture(vi.fn())
    expect(hook.start).toHaveBeenCalledTimes(1)
  })

  it('registers its listeners once across stops and starts', () => {
    hk.startHotkeys(handlers)
    hk.setBindings([{ kind: 'plain', binding }])
    hk.setBindings([])
    hk.setBindings([{ kind: 'plain', binding }])
    hk.startHotkeys(handlers)
    expect(hook.listeners.keydown).toHaveLength(1)
    expect(hook.listeners.keyup).toHaveLength(1)
  })
})

describe('heldKeycodes()', () => {
  it('lists the keys held now, right-hand modifiers as they are', () => {
    hk.startHotkeys(handlers)
    hk.setBindings([{ kind: 'plain', binding }])
    hook.press(SHIFT_RIGHT)
    hook.press(CTRL)
    hook.release(CTRL)
    expect(hk.heldKeycodes()).toEqual([SHIFT_RIGHT])
  })

  it('is empty while the hook is off, and starts clean', () => {
    hk.startHotkeys(handlers)
    hk.setBindings([{ kind: 'plain', binding }])
    hook.press(SHIFT_RIGHT)
    hk.setBindings([])
    expect(hk.heldKeycodes()).toEqual([])
    hk.setBindings([{ kind: 'plain', binding }])
    expect(hk.heldKeycodes()).toEqual([]) // its key-up may have been missed while off
  })
})
