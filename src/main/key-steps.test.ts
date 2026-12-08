import { describe, it, expect } from 'vitest'
import { UiohookKey } from 'uiohook-napi'
import { KEY, copySteps, modifiersToRelease, pasteSteps, runKeySteps, type KeyStep } from './key-steps'

const name = (code: number): string =>
  Object.entries(KEY).find(([, v]) => v === code)?.[0] ?? String(code)

/** The steps as text: "-Shift" = key-up, "+Ctrl" = key-down, "80ms" = a wait. */
function show(steps: KeyStep[]): string[] {
  return steps.map((s) => ('waitMs' in s ? `${s.waitMs}ms` : `${s.dir === 'down' ? '+' : '-'}${name(s.key)}`))
}

describe('KEY', () => {
  it('matches the keycodes of uiohook-napi', () => {
    for (const [k, code] of Object.entries(KEY)) {
      expect(code, k).toBe((UiohookKey as Record<string, number>)[k])
    }
  })
})

describe('modifiersToRelease()', () => {
  it('releases Shift, Ctrl, Alt and both Win keys, as the PowerShell script did', () => {
    expect(modifiersToRelease([], false).map(name)).toEqual(['Shift', 'Ctrl', 'Alt', 'Meta', 'MetaRight'])
  })

  it('adds a right-hand Shift, Ctrl or Alt only when the hook sees it held', () => {
    const held = [KEY.ShiftRight, KEY.AltRight, KEY.CtrlRight, KEY.V]
    expect(modifiersToRelease(held, false).map(name)).toEqual([
      'Shift',
      'Ctrl',
      'Alt',
      'Meta',
      'MetaRight',
      'ShiftRight',
      'CtrlRight',
      'AltRight'
    ])
  })

  it('leaves both Ctrl keys alone for a copy', () => {
    expect(modifiersToRelease([KEY.CtrlRight, KEY.AltRight], true).map(name)).toEqual([
      'Shift',
      'Alt',
      'Meta',
      'MetaRight',
      'AltRight'
    ])
  })
})

describe('pasteSteps() / copySteps()', () => {
  it('pastes after 80 ms: modifiers up, 30 ms, then Ctrl+V with a 20 ms hold', () => {
    expect(show(pasteSteps([]))).toEqual([
      '80ms',
      '-Shift',
      '-Ctrl',
      '-Alt',
      '-Meta',
      '-MetaRight',
      '30ms',
      '+Ctrl',
      '+V',
      '20ms',
      '-V',
      '-Ctrl'
    ])
  })

  it('copies after 30 ms with Ctrl+C, Ctrl not released first', () => {
    expect(show(copySteps([]))).toEqual([
      '30ms',
      '-Shift',
      '-Alt',
      '-Meta',
      '-MetaRight',
      '30ms',
      '+Ctrl',
      '+C',
      '20ms',
      '-C',
      '-Ctrl'
    ])
  })

  it('ends with every key it pressed released', () => {
    for (const steps of [pasteSteps([KEY.ShiftRight]), copySteps([KEY.AltRight])]) {
      const down = new Set<number>()
      for (const s of steps) {
        if ('waitMs' in s) continue
        if (s.dir === 'down') down.add(s.key)
        else down.delete(s.key)
      }
      expect(down.size).toBe(0)
    }
  })
})

describe('runKeySteps()', () => {
  it('sends the keys in order and waits between them', async () => {
    const log: string[] = []
    await runKeySteps(
      pasteSteps([]),
      (key, dir) => log.push(`${dir === 'down' ? '+' : '-'}${name(key)}`),
      async (ms) => {
        log.push(`${ms}ms`)
      }
    )
    expect(log).toEqual(show(pasteSteps([])))
  })

  it('still releases Ctrl when V fails, then rethrows', async () => {
    const log: string[] = []
    const run = runKeySteps(
      pasteSteps([]),
      (key, dir) => {
        if (key === KEY.V && dir === 'down') throw new Error('SendInput failed')
        log.push(`${dir === 'down' ? '+' : '-'}${name(key)}`)
      },
      async () => {}
    )
    await expect(run).rejects.toThrow('SendInput failed')
    expect(log.slice(-2)).toEqual(['+Ctrl', '-Ctrl'])
    expect(log).not.toContain('-V') // V never went down
  })

  it('does not wait any more after an error', async () => {
    const waits: number[] = []
    await expect(
      runKeySteps(
        [{ key: KEY.Ctrl, dir: 'down' }, { key: KEY.V, dir: 'down' }, { waitMs: 20 }, { key: KEY.Ctrl, dir: 'up' }],
        (key) => {
          if (key === KEY.V) throw new Error('no')
        },
        async (ms) => {
          waits.push(ms)
        }
      )
    ).rejects.toThrow('no')
    expect(waits).toEqual([])
  })
})
