// Test support, not used by the app: an fs for createWriteStream (its `fs` option) whose writes fail
// with ENOSPC from a chosen one on, as on a disk that fills up. A failing write, and the stream's
// close of its file, can be held until the test lets them go, so that a failure comes out when the
// test says. Everything else goes to the real fs.

import { close, open, write, type createWriteStream } from 'node:fs'

/** The options of createWriteStream, as an object. */
export type WriteStreamOptions = Exclude<Parameters<typeof createWriteStream>[1], string | undefined>

type WriteCallback = (err: NodeJS.ErrnoException | null, written?: number) => void

export const ENOSPC_MESSAGE = 'ENOSPC: no space left on device, write'

/** The error of a write to a full disk. */
function enospc(): NodeJS.ErrnoException {
  return Object.assign(new Error(ENOSPC_MESSAGE), { code: 'ENOSPC', syscall: 'write' })
}

export interface FaultyFs {
  /** For createWriteStream's `fs` option. */
  fs: NonNullable<WriteStreamOptions['fs']>
  /** Resolves once the first write or close is held: from then on the stream waits on it. A test
   *  awaits this instead of a fixed delay, which a slow or busy disk can outlast. */
  whenHeld: Promise<void>
  /** Lets what is held go, in order: a held write fails, a held close is done. For good: a write
   *  or close that comes later is not held any more, so nothing can wait forever. */
  release(): void
}

/**
 * The writes of a stream before the `failFrom`-th (0: the WAV header) reach the disk; that one and
 * every later one fail: at once, or only at release() with `holdWrites`. With `holdClose`, the
 * stream's close of its file waits for release() too, and with it the 'error' that the stream
 * emits after a failed write.
 */
export function faultyFs({
  failFrom,
  holdWrites = false,
  holdClose = false
}: {
  failFrom: number
  holdWrites?: boolean
  holdClose?: boolean
}): FaultyFs {
  let writes = 0
  let released = false
  const held: Array<() => void> = []
  let onHeld = (): void => {}
  const whenHeld = new Promise<void>((resolve) => {
    onHeld = resolve
  })
  const hold = (go: () => void): void => {
    held.push(go)
    onHeld()
  }
  return {
    fs: {
      open,
      write: (
        fd: number,
        buffer: Buffer,
        offset: number,
        length: number,
        position: number | null,
        cb: WriteCallback
      ): void => {
        if (writes++ < failFrom) {
          write(fd, buffer, offset, length, position, cb)
          return
        }
        const fail = (): void => cb(enospc())
        if (holdWrites && !released) hold(fail)
        else setImmediate(fail)
      },
      close: (fd: number, cb: (err: NodeJS.ErrnoException | null) => void): void => {
        if (holdClose && !released) hold(() => close(fd, cb))
        else close(fd, cb)
      }
    },
    whenHeld,
    release: () => {
      released = true
      for (const go of held.splice(0)) go()
    }
  }
}
