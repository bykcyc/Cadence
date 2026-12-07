import { describe, it, expect } from 'vitest'
import { trackHealth } from './track-health'

const live = { status: 'live' as const, device: 'Microphone (USB Audio)' }

describe('trackHealth()', () => {
  it('is ok for a live track with audio', () => {
    expect(trackHealth({ samples: 48_000, peak: 0.3, start: live })).toEqual({
      status: 'ok',
      device: 'Microphone (USB Audio)'
    })
  })

  it('marks a default-mic fallback with audio, keeping the original error', () => {
    expect(
      trackHealth({
        samples: 48_000,
        peak: 0.2,
        start: { status: 'fallback', device: 'Default mic', error: 'NotFoundError: gone' }
      })
    ).toEqual({ status: 'fallback', device: 'Default mic', error: 'NotFoundError: gone' })
  })

  it('marks a track that never opened as failed, even though it was zero-filled', () => {
    expect(
      trackHealth({
        samples: 480_000,
        peak: 0,
        start: { status: 'failed', device: '', error: 'NotReadableError: busy' }
      })
    ).toEqual({ status: 'failed', error: 'NotReadableError: busy' })
  })

  it('marks a track with no samples as empty (the 8,288-byte mic.flac case)', () => {
    expect(trackHealth({ samples: 0, peak: 0, start: live }).status).toBe('empty')
    expect(trackHealth({ samples: 0, peak: 0, start: null })).toEqual({ status: 'empty' })
  })

  it('marks samples with a peak of exactly 0 as silent', () => {
    expect(trackHealth({ samples: 96_000, peak: 0, start: live }).status).toBe('silent')
    expect(trackHealth({ samples: 96_000, peak: 0, start: null }).status).toBe('silent')
  })

  it('treats junk numbers as no audio', () => {
    expect(trackHealth({ samples: Number.NaN, peak: 1, start: live }).status).toBe('empty')
    expect(trackHealth({ samples: 10, peak: Number.NaN, start: live }).status).toBe('silent')
  })

  it('counts the faintest audio as audio', () => {
    expect(trackHealth({ samples: 10, peak: 1e-6, start: live }).status).toBe('ok')
  })

  it('keeps where a device went away mid-recording, so an ok track is not taken as whole', () => {
    expect(trackHealth({ samples: 48_000 * 3600, peak: 0.4, start: live, endedAtSec: 300.04 })).toEqual({
      status: 'ok',
      device: 'Microphone (USB Audio)',
      endedAtSec: 300
    })
    expect(
      trackHealth({ samples: 96_000, peak: 0.2, start: { status: 'fallback' }, endedAtSec: 1.26 })
    ).toEqual({ status: 'fallback', endedAtSec: 1.3 })
  })

  it('lists the breaks after which a device was recorded again, so a late re-open is not taken as whole', () => {
    expect(
      trackHealth({
        samples: 48_000 * 1800,
        peak: 0.4,
        start: { status: 'live', device: 'Headset' },
        gaps: [
          [300.04, 1500.06],
          [1600, 1612.47]
        ]
      })
    ).toEqual({
      status: 'ok',
      device: 'Headset',
      gaps: [
        [300, 1500.1],
        [1600, 1612.5]
      ]
    })
    // a track that did not open at the start and got a device later: silence from 0
    expect(trackHealth({ samples: 96_000, peak: 0.2, start: live, gaps: [[0, 42]], endedAtSec: 90 })).toEqual({
      status: 'ok',
      device: 'Microphone (USB Audio)',
      endedAtSec: 90,
      gaps: [[0, 42]]
    })
  })

  it('leaves gaps out when there are none, or they are junk', () => {
    expect(trackHealth({ samples: 96_000, peak: 0.2, start: live, gaps: [] })).not.toHaveProperty('gaps')
    const junk: Array<[number, number]> = [
      [Number.NaN, 5],
      [-1, 5],
      [5, 5],
      [9, 3],
      [1, Number.POSITIVE_INFINITY]
    ]
    expect(trackHealth({ samples: 96_000, peak: 0.2, start: live, gaps: junk })).not.toHaveProperty('gaps')
  })

  it('leaves endedAtSec out when the device lasted, or the value is junk', () => {
    expect(trackHealth({ samples: 96_000, peak: 0.2, start: live })).not.toHaveProperty('endedAtSec')
    for (const junk of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
      expect(trackHealth({ samples: 96_000, peak: 0.2, start: live, endedAtSec: junk })).not.toHaveProperty(
        'endedAtSec'
      )
    }
  })

  it('ends a track whose file could not be written further where the file ends, with the reason', () => {
    expect(
      trackHealth({
        samples: 48_000 * 1800,
        peak: 0.4,
        start: live,
        writeFailed: { atSec: 1800.04, error: 'ENOSPC: no space left on device, write' }
      })
    ).toEqual({
      status: 'ok',
      device: 'Microphone (USB Audio)',
      endedAtSec: 1800,
      writeError: 'ENOSPC: no space left on device, write'
    })
    // the header could not even be written: nothing reached the disk
    expect(trackHealth({ samples: 0, peak: 0, start: live, writeFailed: { atSec: 0, error: 'ENOENT' } })).toEqual({
      status: 'empty',
      device: 'Microphone (USB Audio)',
      endedAtSec: 0,
      writeError: 'ENOENT'
    })
  })

  it('takes the earlier end when the device went away and the file failed too', () => {
    // the device went first: silence from there on, the later file failure changes nothing
    expect(
      trackHealth({ samples: 96_000, peak: 0.2, start: live, endedAtSec: 300, writeFailed: { atSec: 900, error: 'EIO' } })
    ).toEqual({ status: 'ok', device: 'Microphone (USB Audio)', endedAtSec: 300 })
    // the file failed first: it ends there
    expect(
      trackHealth({ samples: 96_000, peak: 0.2, start: live, endedAtSec: 900, writeFailed: { atSec: 300, error: 'EIO' } })
    ).toEqual({ status: 'ok', device: 'Microphone (USB Audio)', endedAtSec: 300, writeError: 'EIO' })
  })

  it('leaves out the breaks past a write cut, and cuts one that spans it', () => {
    expect(
      trackHealth({
        samples: 96_000,
        peak: 0.2,
        start: live,
        gaps: [
          [100, 200],
          [550, 700],
          [900, 1000]
        ],
        writeFailed: { atSec: 600, error: 'EIO' }
      })
    ).toEqual({
      status: 'ok',
      device: 'Microphone (USB Audio)',
      endedAtSec: 600,
      writeError: 'EIO',
      gaps: [
        [100, 200],
        [550, 600]
      ]
    })
  })

  it('ends the last break at the cut when the file stopped while the device was gone', () => {
    // The headset went away at 5:00 and the disk filled up at 30:00; the headset came back only
    // after that, when the file no longer grew, so its break was noted up to the cut.
    const enospc = 'ENOSPC: no space left on device, write'
    expect(
      trackHealth({
        samples: 48_000 * 1800,
        peak: 0.4,
        start: { status: 'live', device: 'Headset' },
        gaps: [[300, 1800.3]],
        writeFailed: { atSec: 1800, error: enospc }
      })
    ).toEqual({ status: 'ok', device: 'Headset', endedAtSec: 1800, writeError: enospc, gaps: [[300, 1800]] })
    // The mic did not open at the start and opened only after the cut: the whole file is silence.
    expect(
      trackHealth({
        samples: 48_000 * 1800,
        peak: 0.4,
        start: { status: 'live', device: 'Headset' },
        gaps: [[0, 1800.3]],
        writeFailed: { atSec: 1800, error: enospc }
      })
    ).toEqual({ status: 'ok', device: 'Headset', endedAtSec: 1800, writeError: enospc, gaps: [[0, 1800]] })
    // The headset never came back: it ended the track first, and the file failure is left out.
    expect(
      trackHealth({
        samples: 48_000 * 1800,
        peak: 0.4,
        start: { status: 'live', device: 'Headset' },
        endedAtSec: 300,
        writeFailed: { atSec: 1800, error: enospc }
      })
    ).toEqual({ status: 'ok', device: 'Headset', endedAtSec: 300 })
  })

  it('names a write failure that has no message, and ignores a junk point', () => {
    expect(
      trackHealth({ samples: 96_000, peak: 0.2, start: live, writeFailed: { atSec: 12.34, error: '' } })
    ).toMatchObject({ endedAtSec: 12.3, writeError: 'write failed' })
    for (const junk of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
      const h = trackHealth({ samples: 96_000, peak: 0.2, start: live, writeFailed: { atSec: junk, error: 'EIO' } })
      expect(h).not.toHaveProperty('endedAtSec')
      expect(h).not.toHaveProperty('writeError')
    }
  })
})
