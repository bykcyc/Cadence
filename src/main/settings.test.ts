import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// settings.ts on a temp userData folder, with the real `conf` under the store (the part of
// electron-store that reads, parses and writes settings.json). Electron, the key hook and the log
// are replaced, and the folder watch is off. The key below is synthetic.
const h = vi.hoisted(() => ({ userData: '', documents: '', logged: [] as string[] }))
vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'documents' ? h.documents : h.userData),
    getVersion: () => '0.0.0'
  }
}))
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
vi.mock('uiohook-napi', () => ({ UiohookKey: { Ctrl: 29, Shift: 42, Alt: 56, Space: 57, R: 19 } }))
vi.mock('./logger', () => ({ log: (...args: unknown[]) => h.logged.push(args.map(String).join(' ')) }))
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>()
  return { ...real, watch: () => ({ close: () => {} }) }
})

const root = mkdtempSync(join(tmpdir(), 'cadence-settings-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const KEY = 'sk-test-SYNTHETIC-0000000000'

type SettingsModule = typeof import('./settings')

beforeEach(() => {
  h.userData = mkdtempSync(join(root, 'userData-'))
  h.documents = join(root, 'Documents')
  h.logged = []
  vi.resetModules()
})

async function start(text: string | Buffer | null): Promise<SettingsModule> {
  if (text !== null) writeFileSync(join(h.userData, 'settings.json'), text)
  const s = await import('./settings')
  s.initSettings()
  return s
}

function brokenCopies(): string[] {
  return readdirSync(h.userData).filter((f) => /^settings\.json\.broken-\d{8}-\d{6}$/.test(f))
}

describe('initSettings', () => {
  it('starts from the defaults when settings.json cannot be read, and keeps the file as a copy', async () => {
    const broken = `{"notesApiKeys": {"deepseek": "${KEY}"}, "recordsDir": "D:\\\\Rec`
    const s = await start(broken)
    const copy = s.settingsResetCopy()
    expect(copy).not.toBeNull()
    expect(brokenCopies()).toHaveLength(1)
    expect(readFileSync(copy ?? '', 'utf8')).toBe(broken)
    expect(s.getSettings().recordsDir).toBe(join(h.documents, 'Cadence', 'Records'))
    expect(s.getSettings().autoTitles).toBe(false)
    expect(JSON.parse(readFileSync(join(h.userData, 'settings.json'), 'utf8')).recordsDir).toBe(
      join(h.documents, 'Cadence', 'Records')
    )
    expect(h.logged.join('\n')).not.toContain('SYNTHETIC')
  })

  it('refuses a settings.json that holds no object', async () => {
    const s = await start('[1, 2]')
    expect(s.settingsResetCopy()).not.toBeNull()
    expect(s.getSettings().localApiPort).toBe(47800)
  })

  it('reads a settings.json with a byte order mark', async () => {
    const json = JSON.stringify({ recordsDir: 'R1', autoTitles: true, notesApiKeys: { deepseek: KEY } })
    const s = await start(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(json)]))
    expect(s.settingsResetCopy()).toBeNull()
    expect(s.getSettings().recordsDir).toBe('R1')
    expect(s.getSettings().autoTitles).toBe(true)
    expect(brokenCopies()).toEqual([])
  })

  it('starts from the defaults without a settings.json, with automatic titles off', async () => {
    const s = await start(null)
    expect(s.settingsResetCopy()).toBeNull()
    expect(s.getSettings().autoTitles).toBe(false)
    expect(existsSync(join(h.userData, 'settings.json'))).toBe(true)
  })
})

describe('getSettings', () => {
  it('keeps the settings read before when another program breaks the file, and keeps one copy of it', async () => {
    const s = await start(JSON.stringify({ recordsDir: 'R2', notesApiKeys: { deepseek: KEY } }))
    const broken = `{"recordsDir": "R3", "notesApiKeys": {"deepseek": "${KEY}"`
    writeFileSync(join(h.userData, 'settings.json'), broken)
    expect(s.getSettings().recordsDir).toBe('R2')
    expect(s.getSettings().notesApiKeys.deepseek).toBe(KEY)
    expect(brokenCopies()).toHaveLength(1)
    expect(readFileSync(join(h.userData, brokenCopies()[0]), 'utf8')).toBe(broken)
    expect(h.logged.join('\n')).not.toContain('SYNTHETIC')
    // The app's next write puts good settings back.
    s.setSettings({ autoTitles: true })
    expect(JSON.parse(readFileSync(join(h.userData, 'settings.json'), 'utf8'))).toMatchObject({
      recordsDir: 'R2',
      autoTitles: true
    })
  })
})
