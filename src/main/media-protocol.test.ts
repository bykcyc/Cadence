import { describe, it, expect, vi } from 'vitest'

vi.mock('electron', () => ({ protocol: {}, net: {} }))
vi.mock('./settings', () => ({ getRecordsDir: () => 'C:\\Records' }))

import { mediaTarget } from './media-protocol'

const ID = '2026-12-08_10-00-00'

describe('mediaTarget', () => {
  it('takes a meeting id and a file name', () => {
    expect(mediaTarget(`/${ID}/mic.flac`)).toEqual({ meetingId: ID, file: 'mic.flac' })
    expect(mediaTarget(`/${encodeURIComponent(ID)}/${encodeURIComponent('notes.md')}`)).toEqual({
      meetingId: ID,
      file: 'notes.md'
    })
  })

  it('refuses anything outside a meeting folder', () => {
    for (const path of [
      '/',
      `/${ID}`,
      `/${ID}/`,
      `/${ID}/sub/mic.flac`,
      `/${ID}/..%2Fsettings.json`,
      `/${ID}/..%5Csettings.json`,
      `/${ID}/%2e%2e`,
      `/..%2F${ID}/mic.flac`,
      '/not-a-meeting/mic.flac',
      '/2026-12-08_10-00-00x/mic.flac',
      `/${ID}/mic%00.flac`,
      `/${ID}/%E0%A4%A`
    ]) {
      expect(mediaTarget(path), path).toBeNull()
    }
  })
})
