import { describe, it, expect } from 'vitest'
import { LOCALES, translate } from '@shared/i18n'
import { BALLOON_JOIN_MS, BALLOON_MAX_CHARS, nextBalloon } from './tray-balloon'

const lowDisk = 'Little free space on the records drive: about 40 min of recording.'
const alert = 'The microphone is not recorded.'

describe('nextBalloon()', () => {
  it('shows a message alone when no balloon is up', () => {
    expect(nextBalloon(null, alert, true, 1_000)).toEqual({ text: alert, warning: true, at: 1_000 })
  })

  it('keeps the earlier message when another comes while it is still up', () => {
    const first = nextBalloon(null, lowDisk, true, 1_000)
    expect(nextBalloon(first, alert, true, 2_000)).toEqual({ text: `${lowDisk}\n${alert}`, warning: true, at: 2_000 })
  })

  it('shows a message alone once the last balloon is gone, or when the clock went back', () => {
    const first = nextBalloon(null, lowDisk, true, 1_000)
    expect(nextBalloon(first, alert, true, 1_000 + BALLOON_JOIN_MS).text).toBe(alert)
    expect(nextBalloon(first, alert, true, 500).text).toBe(alert)
  })

  it('does not repeat a line that is already up', () => {
    const first = nextBalloon(null, `${lowDisk}\n${alert}`, true, 1_000)
    expect(nextBalloon(first, alert, true, 1_500).text).toBe(`${lowDisk}\n${alert}`)
  })

  it('is a warning when either part is one', () => {
    const info = nextBalloon(null, 'Saved.', false, 1_000)
    expect(nextBalloon(info, alert, true, 1_200).warning).toBe(true)
    const warn = nextBalloon(null, alert, true, 1_000)
    expect(nextBalloon(warn, 'Saved.', false, 1_200).warning).toBe(true)
    expect(nextBalloon(warn, 'Saved.', false, 1_000 + BALLOON_JOIN_MS).warning).toBe(false)
  })

  it('cuts a message that alone is too long for a balloon', () => {
    const one = nextBalloon(null, 'a'.repeat(300), true, 1_000)
    expect(one.text).toBe(`${'a'.repeat(BALLOON_MAX_CHARS - 1)}…`)
  })

  it('cuts two long messages to fit, the earlier one first with a third of the room', () => {
    const first = nextBalloon(null, 'a'.repeat(200), true, 1_000)
    const both = nextBalloon(first, 'b'.repeat(200), true, 1_100)
    expect(both.text).toHaveLength(BALLOON_MAX_CHARS)
    expect(both.text).toBe(`${'a'.repeat(82)}…\n${'b'.repeat(165)}…`)
  })

  it('keeps a short message whole next to a long one, whichever came first', () => {
    const full = nextBalloon(null, 'a'.repeat(400), true, 1_000) // a balloon already at the limit
    expect(nextBalloon(full, alert, true, 2_000).text).toBe(
      `${'a'.repeat(BALLOON_MAX_CHARS - alert.length - 2)}…\n${alert}`
    )
    const short = nextBalloon(null, lowDisk, true, 1_000)
    expect(nextBalloon(short, 'b'.repeat(400), true, 2_000).text).toBe(
      `${lowDisk}\n${'b'.repeat(BALLOON_MAX_CHARS - lowDisk.length - 2)}…`
    )
  })

  // A long "calls may play elsewhere" alert, as raised at Start.
  const split = { call: 'Headset Earphone (Jabra Evolve2 65)', recorded: 'Speakers (Realtek(R) Audio)' }

  it('keeps the low-disk warning whole when a long alert follows it, in every language', () => {
    for (const { code } of LOCALES) {
      const low = translate(code, 'record.lowDisk', { min: 40 })
      const first = nextBalloon(null, low, true, 1_000)
      const both = nextBalloon(first, translate(code, 'alert.outputSplit', split), true, 2_000)
      expect(both.text.length).toBeLessThanOrEqual(BALLOON_MAX_CHARS)
      expect(both.text.startsWith(`${low}\n`)).toBe(true)
    }
  })

  it('shows a new warning after a balloon already at the limit, in every language', () => {
    // The alert at Start, then the disk stops taking the audio.
    for (const { code } of LOCALES) {
      const outputSplit = translate(code, 'alert.outputSplit', split)
      const writeFailed = translate(code, 'record.writeFailed')
      const first = nextBalloon(null, outputSplit, true, 1_000)
      const both = nextBalloon(first, writeFailed, true, 3_000)
      expect(both.text.length).toBeLessThanOrEqual(BALLOON_MAX_CHARS)
      expect(both.text.startsWith(outputSplit.slice(0, 80))).toBe(true)
      expect(both.text).toContain(writeFailed.slice(0, 160))
      if (code === 'en') {
        expect(first.text).toHaveLength(BALLOON_MAX_CHARS)
        expect(both.text.endsWith(`\n${writeFailed}`)).toBe(true)
      }
    }
  })
})
