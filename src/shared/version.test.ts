import { describe, expect, it } from 'vitest'
import { versionAtLeast } from './version'

describe('versionAtLeast', () => {
  it('compares numerically, not as strings', () => {
    expect(versionAtLeast('7.10.0', '7.4.2')).toBe(true)
    expect(versionAtLeast('7.2.8', '7.4.2')).toBe(false)
  })
  it('treats equal versions as satisfying', () => {
    expect(versionAtLeast('7.4.2', '7.4.2')).toBe(true)
    expect(versionAtLeast('7.4', '7.4.0')).toBe(true)
  })
  it('handles different lengths and surrounding whitespace', () => {
    expect(versionAtLeast('8', '7.4.2')).toBe(true)
    expect(versionAtLeast('7.4.2.1', '7.4.2')).toBe(true)
    expect(versionAtLeast(' 7.4.1\n', '7.4.2')).toBe(false)
  })
  it('does not crash on odd input', () => {
    expect(versionAtLeast('', '7.4.2')).toBe(false)
    expect(versionAtLeast('7.5.0rc1', '7.4.2')).toBe(true)
  })
  it('puts pre-releases and dev builds below the release, but not post-releases or local labels', () => {
    expect(versionAtLeast('7.4.2rc1', '7.4.2')).toBe(false)
    expect(versionAtLeast('7.4.2.dev0', '7.4.2')).toBe(false)
    expect(versionAtLeast('7.4.2-beta', '7.4.2')).toBe(false)
    expect(versionAtLeast('7.4.3rc1', '7.4.2')).toBe(true)
    expect(versionAtLeast('7.4.2.post1', '7.4.2')).toBe(true)
    expect(versionAtLeast('7.4.2+cu12', '7.4.2')).toBe(true)
    expect(versionAtLeast('7.4.2rc1', '7.4.2rc1')).toBe(true)
  })
})
