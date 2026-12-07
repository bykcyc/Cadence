// System audio for the recorder. Every getDisplayMedia() of the app's own pages that asks for audio is
// answered with a screen (its video track is stopped at once by the page) and 'loopback' audio: what
// Windows plays on the default output device. The handler is registered once at startup and never
// removed, so the capture can re-open the system audio mid-recording (after a device change) with no
// picker, no click and no round-trip to main. It replaces electron-audio-loopback, which set the
// handler before each getDisplayMedia() and removed it afterwards. Any other page (one that got into
// a window some other way, such as a link or file dropped onto it) is denied.

import { desktopCapturer, session } from 'electron'
import { join } from 'node:path'
import { is } from '@electron-toolkit/utils'
import { isAppPageUrl } from './app-page'
import { log } from './logger'

let registered = false

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** The page asking, for main.log: the file path or the origin, never a query or hash. */
function pageText(url: string): string {
  try {
    const u = new URL(url)
    return u.protocol === 'file:' ? decodeURIComponent(u.pathname) : u.origin
  } catch {
    return url ? 'an unparsable URL' : 'no page'
  }
}

/** Whether `url` is a page of the app, loaded as windows.ts loads it. */
function isAppPage(url: string): boolean {
  const devUrl = is.dev ? (process.env['ELECTRON_RENDERER_URL'] ?? null) : null
  return isAppPageUrl(url, devUrl, join(__dirname, '../renderer/index.html'))
}

/** Register the getDisplayMedia handler of the default session. Call once, after app 'ready'. */
export function registerDisplayMediaHandler(): void {
  if (registered) return
  registered = true
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    // A request must always be answered: one left open makes getDisplayMedia() hang. null denies it,
    // and the page gets an error (its track is then recorded as silence).
    const deny = (level: 'warn' | 'error', why: string): void => {
      log(level, `system audio: screen capture request denied: ${why}`)
      try {
        callback(null as unknown as Electron.Streams)
      } catch (e) {
        log('warn', 'system audio: could not deny the request:', errText(e))
      }
    }
    // Only the recorder of the app's own page gets the screen and the system audio.
    let url = ''
    try {
      url = request.frame?.url ?? ''
    } catch {
      // the frame is gone (navigated or closed): there is nothing to answer for
    }
    if (!isAppPage(url)) return deny('warn', `not one of the app's pages (${pageText(url)})`)
    if (!request.audioRequested) return deny('warn', 'no audio asked for')
    // thumbnailSize 0x0: no screen thumbnails are rendered just to pick a source.
    desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }).then(
      (sources) => {
        const screen = sources[0]
        if (!screen) return deny('error', 'no screen source')
        try {
          callback({ video: screen, audio: 'loopback' })
        } catch (e) {
          log('error', 'system audio: could not grant the screen capture request:', errText(e))
        }
      },
      (e: unknown) => deny('error', `could not list the screens (${errText(e)})`)
    )
  })
}
