import { describe, it, expect } from 'vitest'
import {
  MIC_FLAT_AGAIN_MS,
  MIC_FLAT_MS,
  SPEECH_LEVEL,
  SYSTEM_FLAT_MS,
  SYSTEM_FLAT_TALK_MS,
  TrackWatch,
  realAudioArrived,
  startVerdict,
  unusedStart
} from './track-watch'

describe('realAudioArrived()', () => {
  it('needs audio bytes from a track that really opened', () => {
    expect(realAudioArrived({ mic: { status: 'live', bytes: 96_000 }, system: { bytes: 0 } })).toBe(true)
    expect(
      realAudioArrived({ mic: { status: 'failed', bytes: 0 }, system: { status: 'fallback', bytes: 2 } })
    ).toBe(true)
  })

  it('does not count a zero-filled (failed) track, however much silence it sent', () => {
    expect(
      realAudioArrived({
        mic: { status: 'failed', bytes: 960_000 },
        system: { status: 'live', bytes: 0 }
      })
    ).toBe(false)
  })

  it('does not count audio from a track that has not reported how it opened', () => {
    expect(realAudioArrived({ mic: { bytes: 96_000 }, system: { bytes: 96_000 } })).toBe(false)
  })
})

describe('startVerdict()', () => {
  it('starts only on real audio', () => {
    expect(startVerdict(true, false, false)).toBe('start')
    expect(startVerdict(true, true, true)).toBe('start')
  })

  it('waits once while the capture is still opening the devices', () => {
    expect(startVerdict(false, true, false)).toBe('wait')
    expect(startVerdict(false, true, true)).toBe('abort')
  })

  it('gives up at once when the capture never answered', () => {
    expect(startVerdict(false, false, false)).toBe('abort')
    expect(startVerdict(false, false, true)).toBe('abort')
  })
})

describe('unusedStart()', () => {
  const none = { mic: 0, system: 0 }

  it('is a start that was never confirmed and wrote no audio at all', () => {
    expect(unusedStart({ confirmed: false, bytes: none, writeFailed: false })).toBe(true)
  })

  it('keeps a confirmed recording, even an empty one', () => {
    expect(unusedStart({ confirmed: true, bytes: none, writeFailed: false })).toBe(false)
  })

  it('keeps an unconfirmed start that wrote audio to either track', () => {
    expect(unusedStart({ confirmed: false, bytes: { mic: 0, system: 9_600 }, writeFailed: false })).toBe(false)
    expect(unusedStart({ confirmed: false, bytes: { mic: 2, system: 0 }, writeFailed: false })).toBe(false)
  })

  it('keeps a folder whose file failed: its count says nothing about what is on the disk', () => {
    expect(unusedStart({ confirmed: false, bytes: none, writeFailed: true })).toBe(false)
  })
})

const STEP = 120 // ms between level events, as the recorder sends them

/** A watch with both tracks open from the chosen devices and the recording confirmed. */
function liveWatch(): TrackWatch {
  const w = new TrackWatch()
  w.setTrack('mic', 'live')
  w.setTrack('system', 'live')
  w.arm()
  return w
}

/** Feed level events every STEP ms over [from, to). `mic` / `system` give the level at a time. */
function feed(
  w: TrackWatch,
  from: number,
  to: number,
  mic: (t: number) => number,
  system: (t: number) => number
): void {
  for (let t = from; t < to; t += STEP) w.level(t, mic(t), system(t))
}

const quietRoom = (): number => 0.002 // a working mic's noise floor
const silence = (): number => 0
const voice = (): number => 0.15
/** Speech: loud syllables with short dips between them. */
const speech = (t: number): number => (Math.floor(t / STEP) % 4 === 3 ? 0.004 : 0.2)
/** Talks for the first `share` of every 10 s, quiet room otherwise. */
const turns =
  (share: number) =>
  (t: number): number =>
    t % 10_000 < share * 10_000 ? speech(t) : 0.002

describe('TrackWatch: start reports', () => {
  it('warns at once about a failed or fallback track, but only once the recording is confirmed', () => {
    const w = new TrackWatch()
    w.setTrack('mic', 'fallback')
    w.setTrack('system', 'failed')
    expect(w.active()).toEqual([])
    expect(w.diff()).toEqual({ raised: [], cleared: [], notify: [] })
    w.arm()
    const d = w.diff()
    expect(d.raised).toEqual(['systemFailed', 'micFallback'])
    expect(d.notify).toEqual(['systemFailed', 'micFallback'])
  })

  it('treats a device that went away as failed', () => {
    const w = liveWatch()
    w.setTrack('mic', 'ended')
    expect(w.active()).toEqual(['micFailed'])
  })

  it('does not call a zero-filled track flat on top of failed', () => {
    const w = new TrackWatch()
    w.setTrack('mic', 'failed')
    w.setTrack('system', 'live')
    w.arm()
    feed(w, 0, MIC_FLAT_MS + 5_000, silence, voice)
    expect(w.active()).toEqual(['micFailed'])
  })
})

describe('TrackWatch: flat microphone', () => {
  it('warns after 15 s of flat input in a row, not before', () => {
    const w = liveWatch()
    feed(w, 0, MIC_FLAT_MS - 500, silence, voice)
    expect(w.active()).toEqual([])
    feed(w, MIC_FLAT_MS - 500, MIC_FLAT_MS + 500, silence, voice)
    expect(w.active()).toEqual(['micFlat'])
  })

  it('never warns about a working mic in a quiet room', () => {
    const w = liveWatch()
    feed(w, 0, 10 * 60_000, quietRoom, voice)
    expect(w.active()).toEqual([])
  })

  it('clears when sound comes back, and notifies only once per recording', () => {
    const w = liveWatch()
    feed(w, 0, MIC_FLAT_MS + 1_000, silence, voice)
    expect(w.diff()).toEqual({ raised: ['micFlat'], cleared: [], notify: ['micFlat'] })
    w.level(MIC_FLAT_MS + 1_200, 0.1, 0.1)
    expect(w.diff()).toEqual({ raised: [], cleared: ['micFlat'], notify: [] })
    const t0 = MIC_FLAT_MS + 1_320
    feed(w, t0, t0 + MIC_FLAT_AGAIN_MS + 500, silence, voice)
    expect(w.diff()).toEqual({ raised: ['micFlat'], cleared: [], notify: [] })
  })

  it('once a warning has cleared, needs a longer flat stretch for the next one', () => {
    const w = liveWatch()
    feed(w, 0, MIC_FLAT_MS + 1_000, silence, voice)
    expect(w.active()).toEqual(['micFlat'])
    w.level(MIC_FLAT_MS + 1_120, 0.1, 0.1) // you speak
    const t0 = MIC_FLAT_MS + 1_240
    feed(w, t0, t0 + MIC_FLAT_AGAIN_MS - 1_000, silence, voice)
    expect(w.active()).toEqual([])
    feed(w, t0 + MIC_FLAT_AGAIN_MS - 1_000, t0 + MIC_FLAT_AGAIN_MS + 1_000, silence, voice)
    expect(w.active()).toEqual(['micFlat'])
  })

  it('does not flap with a mic gated to digital silence while you listen', () => {
    const w = liveWatch()
    // 5 s of talk, then 20 s of exact zeros, for 10 minutes
    const gated = (t: number): number => (t % 25_000 < 5_000 ? speech(t) : 0)
    let raised = 0
    let cleared = 0
    for (let t = 0; t < 10 * 60_000; t += STEP) {
      w.level(t, gated(t), 0.1)
      const d = w.diff()
      raised += d.raised.length
      cleared += d.cleared.length
    }
    expect(raised).toBe(1)
    expect(cleared).toBe(1)
  })

  it('does not lengthen the wait for a flat stretch that was never shown', () => {
    const w = new TrackWatch()
    w.setTrack('mic', 'live')
    w.setTrack('system', 'live')
    feed(w, 0, MIC_FLAT_MS + 5_000, silence, voice) // before the start is confirmed
    w.level(MIC_FLAT_MS + 5_000, 0.1, 0.1)
    w.arm()
    const t0 = MIC_FLAT_MS + 5_120
    feed(w, t0, t0 + MIC_FLAT_MS + 500, silence, voice)
    expect(w.active()).toEqual(['micFlat'])
  })

  it('counts a fallback mic as real', () => {
    const w = new TrackWatch()
    w.setTrack('mic', 'fallback')
    w.setTrack('system', 'live')
    w.arm()
    feed(w, 0, MIC_FLAT_MS + 500, silence, voice)
    expect(w.active()).toEqual(['micFallback', 'micFlat'])
  })
})

describe('TrackWatch: flat meeting audio', () => {
  it('tolerates the 30-68 s silences of healthy recordings, even while you talk', () => {
    const w = liveWatch()
    let t = 0
    for (const gap of [30_000, 68_000, 45_000]) {
      feed(w, t, t + gap, speech, silence) // silence on the system track while the mic talks
      t += gap
      expect(w.active()).toEqual([])
      feed(w, t, t + 5_000, quietRoom, voice) // the other side answers
      t += 5_000
    }
    expect(w.diff().raised).toEqual([])
  })

  it('warns after 180 s of silence when the mic is quiet too', () => {
    const w = liveWatch()
    feed(w, 0, SYSTEM_FLAT_MS - 1_000, quietRoom, silence)
    expect(w.active()).toEqual([])
    feed(w, SYSTEM_FLAT_MS - 1_000, SYSTEM_FLAT_MS + 1_000, quietRoom, silence)
    expect(w.active()).toEqual(['systemFlat'])
  })

  it('warns after 90 s when the mic heard speech most of that time', () => {
    const w = liveWatch()
    feed(w, 0, SYSTEM_FLAT_TALK_MS - 1_000, turns(0.8), silence)
    expect(w.active()).toEqual([])
    feed(w, SYSTEM_FLAT_TALK_MS - 1_000, SYSTEM_FLAT_TALK_MS + 1_000, turns(0.8), silence)
    expect(w.active()).toEqual(['systemFlat'])
  })

  it('waits for 180 s when the mic heard speech only some of the time', () => {
    const w = liveWatch()
    feed(w, 0, 150_000, turns(0.3), silence)
    expect(w.active()).toEqual([])
    feed(w, 150_000, SYSTEM_FLAT_MS + 1_000, turns(0.3), silence)
    expect(w.active()).toEqual(['systemFlat'])
  })

  it('does not take a steady noise on the mic for speech', () => {
    const w = liveWatch()
    const fan = (): number => 0.05 // loud but steady: no syllables
    expect(fan()).toBeGreaterThan(SPEECH_LEVEL)
    feed(w, 0, 150_000, fan, silence)
    expect(w.active()).toEqual([])
  })

  it('stays up while the silence lasts, and clears when the meeting audio returns', () => {
    const w = liveWatch()
    feed(w, 0, SYSTEM_FLAT_TALK_MS + 1_000, speech, silence)
    expect(w.active()).toEqual(['systemFlat'])
    feed(w, SYSTEM_FLAT_TALK_MS + 1_000, 150_000, quietRoom, silence) // you stop talking
    expect(w.active()).toEqual(['systemFlat'])
    w.level(150_120, 0.002, 0.2)
    expect(w.active()).toEqual([])
  })

  it('does not watch a failed system track for silence', () => {
    const w = new TrackWatch()
    w.setTrack('mic', 'live')
    w.setTrack('system', 'failed')
    w.arm()
    feed(w, 0, SYSTEM_FLAT_MS + 1_000, speech, silence)
    expect(w.active()).toEqual(['systemFailed'])
  })
})

describe('TrackWatch: time gaps', () => {
  it('leaves a long gap between events (sleep) out of the silent stretch', () => {
    const w = liveWatch()
    feed(w, 0, 10_000, silence, voice)
    // 10 minutes without level events, then the mic is still flat for a few seconds
    feed(w, 610_000, 613_000, silence, voice)
    expect(w.active()).toEqual([])
    feed(w, 613_000, 616_000, silence, voice)
    expect(w.active()).toEqual(['micFlat']) // 10 s before the gap + 6 s after it
  })

  it('survives a clock that jumps back', () => {
    const w = liveWatch()
    feed(w, 100_000, 110_000, silence, voice)
    feed(w, 50_000, 56_000, silence, voice)
    expect(w.active()).toEqual(['micFlat'])
  })

  it('skips unknown levels', () => {
    const w = liveWatch()
    feed(w, 0, MIC_FLAT_MS + 500, () => Number.NaN, () => Number.NaN)
    expect(w.active()).toEqual([])
    w.level(Number.NaN, 0, 0)
    expect(w.active()).toEqual([])
  })
})

describe('TrackWatch: output split', () => {
  it('shows only once the recording is confirmed', () => {
    const w = new TrackWatch()
    w.setTrack('mic', 'live')
    w.setTrack('system', 'live')
    w.setOutputSplit(true)
    expect(w.diff()).toEqual({ raised: [], cleared: [], notify: [] })
    w.arm()
    expect(w.diff()).toEqual({ raised: ['outputSplit'], cleared: [], notify: ['outputSplit'] })
  })

  it('clears when the outputs match again and notifies once per recording', () => {
    const w = liveWatch()
    w.setOutputSplit(true)
    expect(w.diff().notify).toEqual(['outputSplit'])
    w.setOutputSplit(false)
    expect(w.diff()).toEqual({ raised: [], cleared: ['outputSplit'], notify: [] })
    w.setOutputSplit(true)
    expect(w.diff()).toEqual({ raised: ['outputSplit'], cleared: [], notify: [] })
  })

  it('comes after the track warnings', () => {
    const w = liveWatch()
    w.setOutputSplit(true)
    w.setTrack('system', 'ended')
    expect(w.active()).toEqual(['systemFailed', 'outputSplit'])
  })
})

describe('TrackWatch: all output devices not available', () => {
  it('shows once the recording is confirmed, after the output split, and notifies once', () => {
    const w = new TrackWatch()
    w.setTrack('mic', 'live')
    w.setTrack('system', 'live')
    w.setAllOutputsFallback(true)
    w.setOutputSplit(true)
    expect(w.diff()).toEqual({ raised: [], cleared: [], notify: [] })
    w.arm()
    expect(w.active()).toEqual(['outputSplit', 'allOutputsFallback'])
    expect(w.diff().notify).toEqual(['outputSplit', 'allOutputsFallback'])
  })

  it('clears when a re-open gets all output devices, without a second notification', () => {
    const w = liveWatch()
    w.setAllOutputsFallback(true)
    w.diff()
    w.setAllOutputsFallback(false)
    expect(w.diff()).toEqual({ raised: [], cleared: ['allOutputsFallback'], notify: [] })
    w.setAllOutputsFallback(true)
    expect(w.diff()).toEqual({ raised: ['allOutputsFallback'], cleared: [], notify: [] })
  })

  it('gives way to systemFailed while the system track records nothing', () => {
    const w = liveWatch()
    w.setAllOutputsFallback(true)
    w.setTrack('system', 'ended')
    expect(w.active()).toEqual(['systemFailed'])
  })
})

describe('TrackWatch: a file that can no longer be written', () => {
  it('shows only once the recording is confirmed', () => {
    const w = new TrackWatch()
    w.setTrack('mic', 'live')
    w.setTrack('system', 'live')
    w.setWriteFailed()
    expect(w.diff()).toEqual({ raised: [], cleared: [], notify: [] })
    w.arm()
    expect(w.diff()).toEqual({ raised: ['writeFailed'], cleared: [], notify: ['writeFailed'] })
  })

  it('comes first, and stays up until Stop whatever the devices do', () => {
    const w = liveWatch()
    w.setOutputSplit(true)
    w.setTrack('mic', 'ended')
    w.setWriteFailed()
    expect(w.active()).toEqual(['writeFailed', 'micFailed', 'outputSplit'])
    w.diff()
    w.setTrack('mic', 'live') // the device came back: the file still takes nothing
    feed(w, 0, 10_000, voice, voice)
    expect(w.active()).toEqual(['writeFailed', 'outputSplit'])
    expect(w.diff()).toEqual({ raised: [], cleared: ['micFailed'], notify: [] })
  })
})
