import { describe, it, expect } from 'vitest'
import { isMeetingId } from './meeting-id'

describe('isMeetingId', () => {
  it('accepts a folder name of a recording', () => {
    expect(isMeetingId('2026-12-08_13-01-54')).toBe(true)
  })

  it('refuses paths, dots and anything around an id', () => {
    for (const id of [
      '..',
      '.',
      '',
      '../2026-12-08_13-01-54',
      '2026-12-08_13-01-54/..',
      '2026-12-08_13-01-54\\..',
      '2026-12-08_13-01-54/',
      '2026-12-08_13-01-54\n',
      ' 2026-12-08_13-01-54',
      '2026-12-08_13-01-54 ',
      '2026-12-08',
      '2026-12-08_13-01-5a',
      '2026-12-08T13-01-54',
      '..%2F2026-12-08_13-01-54',
      'C:\\Windows'
    ]) {
      expect(isMeetingId(id), id).toBe(false)
    }
  })

  it('refuses what is not a string', () => {
    for (const v of [null, undefined, 20261208, {}, ['2026-12-08_13-01-54']]) expect(isMeetingId(v)).toBe(false)
  })
})
