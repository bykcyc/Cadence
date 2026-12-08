import { describe, it, expect, vi, afterAll } from 'vitest'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DictationHistoryItem } from '@shared/types'

// dictation-history.ts on a temp userData folder, with the real `conf` under the store: it reads
// and parses the file again at every access. Electron, the settings and the log are replaced; the
// dictated text is synthetic.
const h = vi.hoisted(() => ({ userData: '', logged: [] as string[] }))
vi.mock('electron', () => ({ app: { getPath: () => h.userData, getVersion: () => '0.0.0' } }))
vi.mock('electron-store', async () => {
  const Conf = (await import('conf')).default
  // What electron-store does before conf: its `name` is conf's `configName`, in userData.
  class TestStore extends Conf<Record<string, unknown>> {
    constructor({ name, ...options }: Record<string, unknown>) {
      super({ ...options, configName: (name as string) ?? 'config', cwd: h.userData, projectVersion: '0.0.0' })
    }
  }
  return { default: TestStore }
})
vi.mock('./settings', () => ({ getSettings: () => ({ dictationHistoryLimit: 3 }) }))
vi.mock('./logger', () => ({ log: (...args: unknown[]) => h.logged.push(args.map(String).join(' ')) }))

const root = mkdtempSync(join(tmpdir(), 'cadence-history-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const SECRET = 'Synthetic dictated words QX7'

let n = 0
/** The module on a fresh, empty userData folder. */
async function fresh(): Promise<typeof import('./dictation-history')> {
  h.userData = join(root, `u${++n}`)
  mkdirSync(h.userData)
  h.logged = []
  vi.resetModules()
  return import('./dictation-history')
}

const file = (): string => join(h.userData, 'dictation-history.json')
const broken = (): string[] => readdirSync(h.userData).filter((f) => f.startsWith('dictation-history.json.broken-'))
const item = (text: string, at = new Date().toISOString()): DictationHistoryItem => ({
  id: text,
  at,
  kind: 'plain',
  text
})

describe('dictation history', () => {
  it('keeps the newest items, up to the limit', async () => {
    const m = await fresh()
    m.initHistory()
    for (const t of ['a', 'b', 'c', 'd']) m.addHistory(item(t))
    expect(m.getHistory().map((i) => i.text)).toEqual(['d', 'c', 'b'])
    m.clearHistory()
    expect(m.getHistory()).toEqual([])
  })

  it('puts a file damaged before the start aside, and never logs its text', async () => {
    const m = await fresh()
    writeFileSync(file(), `{"items": [{"text": "${SECRET}"`)
    m.initHistory()
    expect(m.getHistory()).toEqual([])
    expect(broken()).toHaveLength(1)
    m.addHistory(item('new'))
    expect(m.getHistory().map((i) => i.text)).toEqual(['new'])
    expect(h.logged.join('\n')).not.toContain('Synthetic')
  })

  it('puts a file damaged while the app runs aside, and still saves the new text', async () => {
    const m = await fresh()
    m.initHistory()
    m.addHistory(item('before'))
    writeFileSync(file(), `{"items": [{"text": "${SECRET}", "at": `)
    expect(() => m.addHistory(item('after'))).not.toThrow()
    expect(m.getHistory().map((i) => i.text)).toEqual(['after'])
    expect(broken()).toHaveLength(1)

    writeFileSync(file(), `{"items": [{"text": "${SECRET}"`)
    expect(m.getHistory()).toEqual([])
    expect(m.dictatedWithin(60_000)).toBe(false)
    writeFileSync(file(), `{"items": [{"text": "${SECRET}"`)
    expect(broken()).toHaveLength(2)
    // Clearing the history also deletes the copies put aside: they hold dictated text too.
    expect(() => m.clearHistory()).not.toThrow()
    expect(broken()).toEqual([])
    expect(m.getHistory()).toEqual([])
    expect(h.logged.join('\n')).not.toContain('Synthetic')
  })

  it('counts a file without a list of items as empty', async () => {
    const m = await fresh()
    writeFileSync(file(), JSON.stringify({ items: 'not a list' }))
    m.initHistory()
    expect(m.getHistory()).toEqual([])
    m.addHistory(item('a'))
    expect(m.getHistory().map((i) => i.text)).toEqual(['a'])
  })

  it('leaves out items without their text (edited by hand)', async () => {
    const m = await fresh()
    const good = item('kept')
    writeFileSync(file(), JSON.stringify({ items: [null, 5, 'x', { text: { a: 1 }, at: good.at }, { text: 'no time' }, good] }))
    m.initHistory()
    expect(m.getHistory()).toEqual([good])
    expect(m.dictatedWithin(60_000)).toBe(true)
  })

  it('says only the error code when the file cannot be used at all', async () => {
    const m = await fresh()
    m.initHistory()
    rmSync(file())
    mkdirSync(file()) // a folder where the file should be: EISDIR
    const err = (() => {
      try {
        m.addHistory(item(SECRET))
      } catch (e) {
        return e
      }
      return null
    })()
    expect(err).toBeInstanceOf(Error)
    expect(m.historyErrorText(err)).toBe('the dictation history cannot be used (EISDIR)')
    expect(m.historyErrorText(new SyntaxError(`Unexpected token in "${SECRET}"`))).toBe('SyntaxError')
    expect(m.dictatedWithin(60_000)).toBe(false)
  })

  it('tells whether the newest item is recent', async () => {
    const m = await fresh()
    m.initHistory()
    expect(m.dictatedWithin(60_000)).toBe(false)
    m.addHistory(item('old', new Date(Date.now() - 120_000).toISOString()))
    expect(m.dictatedWithin(60_000)).toBe(false)
    m.addHistory(item('new'))
    expect(m.dictatedWithin(60_000)).toBe(true)
  })
})
