import { describe, it, expect, vi } from 'vitest'

vi.mock('electron', () => ({ app: { isPackaged: true, setLoginItemSettings: vi.fn() } }))

import { loginItemPath } from './autostart'

describe('loginItemPath', () => {
  it('starts the portable launcher, not the copy it unpacks to %TEMP%', () => {
    expect(loginItemPath({ PORTABLE_EXECUTABLE_FILE: 'D:/Apps/Cadence-portable.exe' })).toBe('D:/Apps/Cadence-portable.exe')
  })

  it('starts the app itself when installed', () => {
    expect(loginItemPath({})).toBe(process.execPath)
    expect(loginItemPath({ PORTABLE_EXECUTABLE_FILE: '' })).toBe(process.execPath)
  })
})
