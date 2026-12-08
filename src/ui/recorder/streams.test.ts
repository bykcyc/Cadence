import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import {
  MicOpenError,
  isSpecificMic,
  mediaErrorInfo,
  namedError,
  openMic,
  openSystemAudio,
  openWithin,
  shouldRetryWithDefaultMic,
  systemModeOf
} from './streams'

/** A DOMException-like failure, as getUserMedia rejects with. */
function failure(name: string, message = '', constraint?: string): Error {
  const e = new Error(message) as Error & { constraint?: string }
  e.name = name
  if (constraint) e.constraint = constraint
  return e
}

const fakeStream = (id: string): MediaStream => ({ id }) as unknown as MediaStream

/** getUserMedia stand-in: `exact` ids fail with `exactError`, the default device answers per
 *  `defaultError` (null = opens). Records the device id of every call (null = default). */
function fakeGum(exactError: Error | null, defaultError: Error | null = null) {
  const calls: (string | null)[] = []
  const gum = async (c: MediaStreamConstraints): Promise<MediaStream> => {
    const audio = c.audio as MediaTrackConstraints
    const id = (audio.deviceId as { exact?: string } | undefined)?.exact ?? null
    calls.push(id)
    if (id !== null) {
      if (exactError) throw exactError
      return fakeStream(`exact:${id}`)
    }
    if (defaultError) throw defaultError
    return fakeStream('default')
  }
  return { gum, calls }
}

describe('shouldRetryWithDefaultMic()', () => {
  it('retries a specific device that is missing, renamed or busy', () => {
    for (const name of ['OverconstrainedError', 'NotFoundError', 'NotReadableError']) {
      expect(shouldRetryWithDefaultMic('abc123', name), name).toBe(true)
    }
    expect(shouldRetryWithDefaultMic('communications', 'OverconstrainedError')).toBe(true)
  })

  it('does not retry a refused permission or other errors', () => {
    for (const name of ['NotAllowedError', 'SecurityError', 'AbortError', 'TypeError', 'Error']) {
      expect(shouldRetryWithDefaultMic('abc123', name), name).toBe(false)
    }
  })

  it('never retries the default device itself', () => {
    expect(shouldRetryWithDefaultMic(null, 'NotFoundError')).toBe(false)
    expect(shouldRetryWithDefaultMic('default', 'NotFoundError')).toBe(false)
    expect(shouldRetryWithDefaultMic('', 'NotReadableError')).toBe(false)
  })

  it('treats only real ids as specific', () => {
    expect(isSpecificMic(null)).toBe(false)
    expect(isSpecificMic('')).toBe(false)
    expect(isSpecificMic('default')).toBe(false)
    expect(isSpecificMic('communications')).toBe(true)
    expect(isSpecificMic('f3a9')).toBe(true)
  })
})

describe('mediaErrorInfo()', () => {
  it('keeps the name and message, and adds the failed constraint', () => {
    expect(mediaErrorInfo(failure('NotFoundError', 'Requested device not found'))).toEqual({
      name: 'NotFoundError',
      message: 'Requested device not found'
    })
    expect(mediaErrorInfo(failure('OverconstrainedError', '', 'deviceId'))).toEqual({
      name: 'OverconstrainedError',
      message: '(constraint: deviceId)'
    })
  })

  it('copes with non-errors', () => {
    expect(mediaErrorInfo('boom')).toEqual({ name: 'Error', message: 'boom' })
    expect(mediaErrorInfo({})).toEqual({ name: 'Error', message: '' })
  })
})

describe('openMic()', () => {
  it('opens the chosen device with { exact } when it works', async () => {
    const { gum, calls } = fakeGum(null)
    const r = await openMic('abc', gum)
    expect(r.fallback).toBeNull()
    expect(r.stream.id).toBe('exact:abc')
    expect(calls).toEqual(['abc'])
  })

  it('opens the default device without a device constraint', async () => {
    for (const id of [null, 'default']) {
      const { gum, calls } = fakeGum(null)
      const r = await openMic(id, gum)
      expect(r.fallback).toBeNull()
      expect(calls).toEqual([null])
    }
  })

  it('falls back to the default mic once, reporting the original error', async () => {
    const { gum, calls } = fakeGum(failure('OverconstrainedError', '', 'deviceId'))
    const r = await openMic('communications', gum)
    expect(r.stream.id).toBe('default')
    expect(r.fallback).toEqual({
      requested: 'communications',
      name: 'OverconstrainedError',
      message: '(constraint: deviceId)'
    })
    expect(calls).toEqual(['communications', null])
  })

  it('does not fall back when permission is refused', async () => {
    const { gum, calls } = fakeGum(failure('NotAllowedError', 'Permission denied'))
    await expect(openMic('abc', gum)).rejects.toMatchObject({ name: 'NotAllowedError' })
    expect(calls).toEqual(['abc'])
  })

  it('does not retry when the default mic itself fails', async () => {
    const { gum, calls } = fakeGum(null, failure('NotFoundError', 'Requested device not found'))
    await expect(openMic(null, gum)).rejects.toMatchObject({ name: 'NotFoundError' })
    expect(calls).toEqual([null])
  })

  it('reports both errors when the fallback fails too', async () => {
    const { gum } = fakeGum(
      failure('NotReadableError', 'Could not start audio source'),
      failure('NotFoundError', 'Requested device not found')
    )
    const err = await openMic('abc', gum).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(MicOpenError)
    const e = err as MicOpenError
    expect(e.name).toBe('NotFoundError')
    expect(e.first).toEqual({ name: 'NotReadableError', message: 'Could not start audio source' })
    expect(e.message).toContain('Requested device not found')
    expect(e.message).toContain('NotReadableError')
    expect(mediaErrorInfo(e).name).toBe('NotFoundError')
  })
})

describe('openWithin()', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  /** A device open the test settles by hand. */
  function pending<T>() {
    let resolve!: (v: T) => void
    let reject!: (e: unknown) => void
    const promise = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }

  it('passes through a device that opens in time, and releases nothing', async () => {
    const dev = pending<string>()
    const released: string[] = []
    const p = openWithin(dev.promise, 10_000, 'microphone', (late) => released.push(late))
    await vi.advanceTimersByTimeAsync(3_000)
    dev.resolve('mic stream')
    await expect(p).resolves.toBe('mic stream')
    await vi.advanceTimersByTimeAsync(20_000)
    expect(released).toEqual([])
  })

  it('passes through a failure', async () => {
    const dev = pending<string>()
    const p = openWithin(dev.promise, 10_000, 'microphone', () => {})
    dev.reject(namedError('NotFoundError', 'Requested device not found'))
    await expect(p).rejects.toMatchObject({ name: 'NotFoundError' })
  })

  it('gives up after the timeout, and releases a stream that opens later', async () => {
    const dev = pending<string>()
    const released: string[] = []
    const p = openWithin(dev.promise, 10_000, 'system audio', (late) => released.push(late))
    const outcome = p.catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(10_000)
    const err = (await outcome) as Error
    expect(err.name).toBe('TimeoutError')
    expect(err.message).toContain('system audio')
    expect(mediaErrorInfo(err)).toEqual({ name: 'TimeoutError', message: err.message })
    dev.resolve('late stream')
    await vi.advanceTimersByTimeAsync(0)
    expect(released).toEqual(['late stream'])
  })

  it('ignores a failure that comes after the timeout', async () => {
    const dev = pending<string>()
    const p = openWithin(dev.promise, 1_000, 'microphone', () => {})
    const outcome = p.catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(((await outcome) as Error).name).toBe('TimeoutError')
    dev.reject(namedError('NotReadableError', 'Could not start audio source'))
    await vi.advanceTimersByTimeAsync(0) // no unhandled rejection
  })
})

/** A getDisplayMedia answer: a screen video track and a loopback audio track reporting `deviceId`. */
function displayStream(deviceId: string | null) {
  const video = { kind: 'video', stopped: false, stop() { this.stopped = true } }
  const audio = { kind: 'audio', getSettings: () => (deviceId === null ? {} : { deviceId }) }
  const tracks: Array<typeof video | typeof audio> = deviceId === undefined ? [video] : [video, audio]
  const stream = {
    getVideoTracks: () => tracks.filter((t) => t.kind === 'video'),
    getAudioTracks: () => tracks.filter((t) => t.kind === 'audio'),
    removeTrack: (t: unknown) => tracks.splice(tracks.indexOf(t as typeof video), 1)
  }
  return { stream: stream as unknown as MediaStream, video }
}

/** getDisplayMedia stand-in: answers per call (an Error rejects), records the audio constraints. */
function fakeGdm(...answers: Array<ReturnType<typeof displayStream> | Error>) {
  const calls: unknown[] = []
  const gdm = async (c: DisplayMediaStreamOptions): Promise<MediaStream> => {
    calls.push(c.audio)
    const a = answers.shift()
    if (!a) throw new Error('unexpected call')
    if (a instanceof Error) throw a
    return a.stream
  }
  return { gdm, calls }
}

describe('systemModeOf()', () => {
  it('is all output devices only when Chromium reports process loopback', () => {
    expect(systemModeOf({ deviceId: 'loopbackWithoutChrome' })).toBe('allOutputs')
    expect(systemModeOf({ deviceId: 'loopback' })).toBe('defaultOutput')
    expect(systemModeOf({})).toBe('defaultOutput')
    expect(systemModeOf(undefined)).toBe('defaultOutput')
  })
})

describe('openSystemAudio()', () => {
  it('asks for the default output without restrictOwnAudio, and drops the screen video', async () => {
    const d = displayStream('loopback')
    const { gdm, calls } = fakeGdm(d)
    const r = await openSystemAudio(false, gdm)
    expect(calls).toEqual([true])
    expect(r).toMatchObject({ mode: 'defaultOutput', modeFallback: null })
    expect(r.stream.getVideoTracks()).toEqual([])
    expect(d.video.stopped).toBe(true)
  })

  it('asks for all output devices with restrictOwnAudio and confirms it from the settings', async () => {
    const { gdm, calls } = fakeGdm(displayStream('loopbackWithoutChrome'))
    const r = await openSystemAudio(true, gdm)
    expect(calls).toEqual([{ restrictOwnAudio: true }])
    expect(r).toMatchObject({ mode: 'allOutputs', modeFallback: null })
  })

  it('keeps the default output, with the reason, when the constraint is ignored', async () => {
    const { gdm, calls } = fakeGdm(displayStream('loopback'))
    const r = await openSystemAudio(true, gdm)
    expect(calls).toHaveLength(1)
    expect(r.mode).toBe('defaultOutput')
    expect(r.modeFallback).toContain('"loopback"')
  })

  it('asks again without the constraint when it makes the request fail', async () => {
    const { gdm, calls } = fakeGdm(failure('NotSupportedError', 'process loopback unavailable'), displayStream('loopback'))
    const r = await openSystemAudio(true, gdm)
    expect(calls).toEqual([{ restrictOwnAudio: true }, true])
    expect(r.mode).toBe('defaultOutput')
    expect(r.modeFallback).toContain('NotSupportedError: process loopback unavailable')
  })

  it('fails with the second error when the default output does not open either', async () => {
    const { gdm } = fakeGdm(failure('NotSupportedError'), failure('NotReadableError', 'busy'))
    await expect(openSystemAudio(true, gdm)).rejects.toMatchObject({ name: 'NotReadableError' })
  })

  it('does not retry a failing default-output request', async () => {
    const { gdm, calls } = fakeGdm(failure('NotAllowedError'))
    await expect(openSystemAudio(false, gdm)).rejects.toMatchObject({ name: 'NotAllowedError' })
    expect(calls).toHaveLength(1)
  })
})
