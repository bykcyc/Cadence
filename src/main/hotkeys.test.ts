import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'

// The key hook, recorded instead of installed: start/stop calls and the registered listeners.
const hook = vi.hoisted(() => {
  type KeyEvent = { keycode: number; time?: number }
  const listeners: Record<string, Array<(e: KeyEvent) => void>> = {}
  return {
    listeners,
    start: vi.fn(),
    stop: vi.fn(),
    on: vi.fn((event: string, fn: (e: KeyEvent) => void) => {
      ;(listeners[event] ??= []).push(fn)
    }),
    press(keycode: number, time?: number) {
      for (const fn of listeners.keydown ?? []) fn({ keycode, time })
    },
    release(keycode: number, time?: number) {
      for (const fn of listeners.keyup ?? []) fn({ keycode, time })
    }
  }
})
// The system clock the key events are compared with (os.uptime, in seconds).
const clock = vi.hoisted(() => ({ uptimeSec: 1_000 }))
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  uptime: () => clock.uptimeSec
}))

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

describe('main.log lines about presses of Ctrl+Win', () => {
  const META = 3675
  const LEFT = 0xe04b
  const polish = { keys: [CTRL, META], mode: 'toggle' as const, label: 'Ctrl + Win' }

  async function logged(): Promise<string[]> {
    const { log } = await import('./logger')
    return vi.mocked(log).mock.calls.map((c) => c.slice(1).join(' '))
  }

  async function on(): Promise<void> {
    const { log } = await import('./logger')
    vi.mocked(log).mockClear()
    hk.startHotkeys(handlers)
    hk.setBindings([{ kind: 'polish', binding: polish }])
    handlers.onActivate.mockClear()
  }

  it('a key with no key code (sent by some program) does not break a held Ctrl+Win', async () => {
    await on()
    hook.press(CTRL)
    hook.press(META)
    hook.press(0)
    hook.release(0)
    hook.release(META)
    hook.release(CTRL)
    expect(handlers.onActivate).toHaveBeenCalledWith('polish', 'toggle', false)
  })

  it('says so when another key broke a held Ctrl+Win, without naming the key', async () => {
    await on()
    hook.press(CTRL)
    hook.press(META)
    hook.press(LEFT)
    hook.release(LEFT)
    hook.release(META)
    hook.release(CTRL)
    expect(handlers.onActivate).not.toHaveBeenCalled()
    const line = (await logged()).find((l) => l.includes('not fired'))
    expect(line).toContain('another key went down while it was held')
  })

  it('a clean press logs no trail, a press after one that was only partly seen does', async () => {
    await on()
    for (const k of [CTRL, META]) hook.press(k)
    hook.release(META)
    hook.release(CTRL)
    expect((await logged()).filter((l) => l.includes('keys since the last one'))).toEqual([])
    // Win of the next press never reached the hook: only Ctrl went down and up.
    hook.press(CTRL)
    hook.release(CTRL)
    hook.press(CTRL)
    hook.press(META)
    hook.release(META)
    hook.release(CTRL)
    expect(handlers.onActivate).toHaveBeenCalledTimes(2)
    const trail = (await logged()).filter((l) => l.includes('keys since the last one'))
    expect(trail).toEqual(['hotkey activate: polish (Ctrl + Win); keys since the last one: Ctrl↑ Ctrl↓ Ctrl↑ Ctrl↓ Win↓ Win↑'])
  })

  it('typing in between is no unclear press (Ctrl of copy and paste)', async () => {
    await on()
    hook.press(CTRL)
    hook.press(46) // C
    hook.release(46)
    hook.release(CTRL)
    hook.press(CTRL)
    hook.press(META)
    hook.release(META)
    hook.release(CTRL)
    expect(handlers.onActivate).toHaveBeenCalledTimes(1)
    expect((await logged()).filter((l) => l.includes('keys since the last one'))).toEqual([])
  })

  it('logs a key event that reaches the app late, once per 10 s', async () => {
    await on()
    clock.uptimeSec = 5_000
    hook.press(CTRL, 5_000_000 - 5) // on time: the baseline
    hook.release(CTRL, 5_000_000 - 3)
    expect((await logged()).filter((l) => l.includes('late'))).toEqual([])
    hook.press(CTRL, 5_000_000 - 3_200) // taken 3.2 s ago
    hook.release(CTRL, 5_000_000 - 3_100)
    expect((await logged()).filter((l) => l.includes('late'))).toEqual([
      'hotkeys: a key event reached the app 3.2 s late (the main thread was busy)'
    ])
  })
})
