import { describe, it, expect } from 'vitest'
import { badgeTip, trackBadges } from './track-badges'
import { messages, translate } from '@shared/i18n'
import type { MeetingAudio } from '@shared/types'

const ENOSPC = 'ENOSPC: no space left on device, write'

/** English, as the app's t(). */
const en = (key: string, vars?: Record<string, string | number>): string => translate('en', key, vars)

/** A {placeholder} left in a text. */
const PLACEHOLDER = /\{\w+\}/

describe('trackBadges()', () => {
  it('shows nothing for older recordings and healthy tracks', () => {
    expect(trackBadges(undefined)).toEqual([])
    expect(trackBadges({})).toEqual([])
    expect(trackBadges({ mic: { status: 'ok' }, system: { status: 'ok' } })).toEqual([])
  })

  it('flags a missing mic or meeting track, whatever the reason', () => {
    for (const status of ['silent', 'empty', 'failed'] as const) {
      const [mic, system] = trackBadges({ mic: { status }, system: { status } })
      expect(mic).toMatchObject({ track: 'mic', labelKey: 'track.micMissing', tone: 'warn' })
      expect(system).toMatchObject({ track: 'system', labelKey: 'track.systemMissing', tone: 'warn' })
      expect(mic.tipKey).toBe(`track.${status}Tip`)
    }
  })

  it('adds a softer note for a default-mic fallback, with the device and error', () => {
    expect(
      trackBadges({
        mic: { status: 'fallback', device: 'Default mic', error: 'NotFoundError: gone' }
      })
    ).toEqual([
      {
        track: 'mic',
        labelKey: 'track.micFallback',
        tipKey: 'track.fallbackTip',
        tone: 'note',
        detail: 'Default mic: NotFoundError: gone'
      }
    ])
  })

  it('has no fallback note for the meeting audio (it has no device choice)', () => {
    expect(trackBadges({ system: { status: 'fallback' } })).toEqual([])
  })

  it('notes where a device went away during the recording', () => {
    const [mic, system] = trackBadges({
      mic: { status: 'ok', device: 'Headset', endedAtSec: 300.4 },
      system: { status: 'ok', endedAtSec: 3725 }
    })
    expect(mic).toEqual({
      track: 'mic',
      labelKey: 'track.micEnded',
      labelVars: { time: '5:00' },
      tipKey: 'track.endedTip',
      tone: 'note',
      detail: 'Headset'
    })
    expect(system).toMatchObject({ labelKey: 'track.systemEnded', labelVars: { time: '1:02:05' } })
    // a fallback mic that went away: the end matters more
    expect(trackBadges({ mic: { status: 'fallback', endedAtSec: 61 } })[0].labelKey).toBe('track.micEnded')
    // a track with no audio at all stays "not recorded"
    expect(trackBadges({ mic: { status: 'silent', endedAtSec: 61 } })[0].labelKey).toBe('track.micMissing')
  })

  it('says why a track ends where its file could not be written further', () => {
    expect(
      trackBadges({
        mic: { status: 'ok', device: 'Headset', endedAtSec: 1800, writeError: 'ENOSPC: no space left on device, write' }
      })
    ).toEqual([
      {
        track: 'mic',
        labelKey: 'track.micEnded',
        labelVars: { time: '30:00' },
        tipKey: 'track.writeFailedTip',
        tone: 'note',
        detail: 'Headset: ENOSPC: no space left on device, write'
      }
    ])
    // nothing reached the disk: still "not recorded", with the reason in the tooltip
    expect(trackBadges({ system: { status: 'empty', endedAtSec: 0, writeError: 'ENOENT' } })[0]).toMatchObject({
      labelKey: 'track.systemMissing',
      detail: 'ENOENT'
    })
  })

  it('ends a track where its device went away when the file stopped before the device came back', () => {
    // The headset went away at 5:00, the disk filled up at 30:00, and the headset came back after
    // that: silence from 5:00, and the file ends at 30:00.
    const [mic] = trackBadges({
      mic: { status: 'ok', device: 'Headset', endedAtSec: 1800, writeError: ENOSPC, gaps: [[300, 1800]] }
    })
    expect(mic).toEqual({
      track: 'mic',
      labelKey: 'track.micEnded',
      labelVars: { time: '5:00' },
      tipKey: 'track.endedWriteFailedTip',
      tipVars: { time: '30:00' },
      tone: 'note',
      detail: `Headset: ${ENOSPC}`
    })
    // The tooltip tells both: the device went away (at the badge's time), and the file ends at 30:00;
    // then the device and the error.
    const tip = badgeTip(mic, en)
    expect(tip).toContain('device went away')
    expect(tip).toContain('could no longer be saved')
    expect(tip).toContain('30:00')
    expect(tip).toContain(`Headset: ${ENOSPC}`)
    expect(tip).not.toMatch(PLACEHOLDER)
    // the same with an earlier break that the device came back after, and for a fallback mic
    expect(
      trackBadges({
        mic: {
          status: 'fallback',
          endedAtSec: 1800,
          writeError: 'EIO',
          gaps: [
            [60, 120],
            [300, 1800]
          ]
        }
      })[0]
    ).toMatchObject({ labelKey: 'track.micEnded', labelVars: { time: '5:00' }, tipKey: 'track.endedWriteFailedTip' })
    // a break that a device came back after before the cut: the track has audio until the cut
    expect(
      trackBadges({ system: { status: 'ok', endedAtSec: 1800, writeError: 'EIO', gaps: [[300, 900]] } })[0]
    ).toMatchObject({ labelKey: 'track.systemEnded', labelVars: { time: '30:00' }, tipKey: 'track.writeFailedTip' })
    // no write failure: the device's end, as before
    expect(trackBadges({ mic: { status: 'ok', endedAtSec: 61, gaps: [[1, 61]] } })[0]).toMatchObject({
      labelVars: { time: '1:01' },
      tipKey: 'track.endedTip'
    })
  })

  it('shows a track that had no device before its file stopped as not recorded', () => {
    // The mic did not open at the start and opened only after the disk filled up at 30:00.
    const [mic, system] = trackBadges({
      mic: { status: 'ok', device: 'Headset', endedAtSec: 1800, writeError: ENOSPC, gaps: [[0, 1800]] },
      system: { status: 'fallback', endedAtSec: 90.5, writeError: 'EIO', gaps: [[0, 90.5]] }
    })
    expect(mic).toEqual({
      track: 'mic',
      labelKey: 'track.micMissing',
      tipKey: 'track.noDeviceWriteFailedTip',
      tipVars: { time: '30:00' },
      tone: 'warn',
      detail: `Headset: ${ENOSPC}`
    })
    const tip = badgeTip(mic, en)
    expect(tip).toContain('30:00')
    expect(tip).toContain(`Headset: ${ENOSPC}`)
    expect(tip).not.toMatch(PLACEHOLDER)
    expect(system).toMatchObject({ labelKey: 'track.systemMissing', tone: 'warn', tipVars: { time: '1:30' } })
  })

  it('notes the breaks in a track that a device came back after', () => {
    const [mic, system] = trackBadges({
      mic: {
        status: 'ok',
        device: 'Headset',
        gaps: [
          [300, 1500.4],
          [3600, 3612]
        ]
      },
      system: { status: 'fallback', gaps: [[0, 42]] }
    })
    expect(mic).toEqual({
      track: 'mic',
      labelKey: 'track.micGaps',
      tipKey: 'track.gapsTip',
      tone: 'note',
      detail: '5:00-25:00, 1:00:00-1:00:12 (Headset)'
    })
    expect(system).toMatchObject({ labelKey: 'track.systemGaps', detail: '0:00-0:42' })
    // a device that went away for good matters more
    expect(trackBadges({ mic: { status: 'ok', endedAtSec: 61, gaps: [[1, 20]] } })[0].labelKey).toBe(
      'track.micEnded'
    )
    // a break is worth more than the default-mic note
    expect(trackBadges({ mic: { status: 'fallback', gaps: [[1, 20]] } })[0].labelKey).toBe('track.micGaps')
    // a track with no audio at all stays "not recorded"
    expect(trackBadges({ mic: { status: 'silent', gaps: [[1, 20]] } })[0].labelKey).toBe('track.micMissing')
  })

  it('survives malformed meeting.json data', () => {
    const junk = { mic: 'broken', system: { status: 42 } } as unknown as MeetingAudio['tracks']
    expect(trackBadges(junk)).toEqual([])
    expect(trackBadges('x' as unknown as MeetingAudio['tracks'])).toEqual([])
    const odd = { mic: { status: 'empty', device: 7 } } as unknown as MeetingAudio['tracks']
    expect(trackBadges(odd)[0].detail).toBe('')
    const badEnd = { mic: { status: 'ok', endedAtSec: '5' }, system: { status: 'ok', endedAtSec: -1 } }
    expect(trackBadges(badEnd as unknown as MeetingAudio['tracks'])).toEqual([])
    const badGaps = {
      mic: { status: 'ok', gaps: 'x' },
      system: { status: 'ok', gaps: [[5], [9, 3], ['1', 2], null, [-1, 4], [1, Number.NaN]] }
    }
    expect(trackBadges(badGaps as unknown as MeetingAudio['tracks'])).toEqual([])
  })

  it('uses keys that exist in the English dictionary, with every placeholder filled in', () => {
    const all = trackBadges({ mic: { status: 'fallback' }, system: { status: 'failed' } })
      .concat(trackBadges({ mic: { status: 'silent' }, system: { status: 'empty' } }))
      .concat(trackBadges({ mic: { status: 'ok', endedAtSec: 1 }, system: { status: 'ok', endedAtSec: 2 } }))
      .concat(trackBadges({ mic: { status: 'ok', endedAtSec: 1, writeError: 'EIO' } }))
      .concat(trackBadges({ mic: { status: 'ok', gaps: [[1, 9]] }, system: { status: 'ok', gaps: [[2, 10]] } }))
      .concat(
        trackBadges({
          mic: { status: 'ok', endedAtSec: 9, writeError: 'EIO', gaps: [[1, 9]] },
          system: { status: 'ok', endedAtSec: 9, writeError: 'EIO', gaps: [[0, 9]] }
        })
      )
    for (const b of all) {
      expect(messages.en).toHaveProperty(b.labelKey)
      if (b.tipKey) expect(messages.en).toHaveProperty(b.tipKey)
      expect(en(b.labelKey, b.labelVars)).not.toMatch(PLACEHOLDER)
      expect(badgeTip(b, en)).not.toMatch(PLACEHOLDER)
    }
  })
})
