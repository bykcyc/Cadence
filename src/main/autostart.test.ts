import { describe, it, expect, vi } from 'vitest'

vi.mock('electron', () => ({ app: { isPackaged: true, setLoginItemSettings: vi.fn() } }))

import { loginItemPath, loginItemSettings } from './autostart'

describe('loginItemPath', () => {
  it('starts the portable launcher, not the copy it unpacks to %TEMP%', () => {
    expect(loginItemPath({ PORTABLE_EXECUTABLE_FILE: 'D:/Apps/Cadence-portable.exe' })).toBe('D:/Apps/Cadence-portable.exe')
  })

  it('starts the app itself when installed', () => {
    expect(loginItemPath({})).toBe(process.execPath)
    expect(loginItemPath({ PORTABLE_EXECUTABLE_FILE: '' })).toBe(process.execPath)
  })
})

describe('loginItemSettings', () => {
  it('passes a minimized start as --hidden, with no openAsHidden (removed in Electron 44)', () => {
    const s = loginItemSettings(true, true, { PORTABLE_EXECUTABLE_FILE: 'D:/C.exe' })
    expect(s).toEqual({ openAtLogin: true, path: 'D:/C.exe', args: ['--hidden'] })
    expect('openAsHidden' in s).toBe(false)
  })

  it('starts normally without arguments, and unregisters', () => {
    expect(loginItemSettings(true, false, {}).args).toEqual([])
    expect(loginItemSettings(false, false, {}).openAtLogin).toBe(false)
  })
})
