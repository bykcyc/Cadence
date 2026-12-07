// Whether a page is one of this app's own (pure, unit-tested): the windows load the renderer from the
// dev server in development, else the bundled index.html (with a #hash for the overlay and routes).

import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** `url` is a page of the app's renderer: same origin as `devUrl` (the dev server, when the windows
 *  load from it), else the file `pageFile` (the bundled index.html), whatever its #hash or ?query.
 *  Paths compare without case on Windows. Anything that cannot be parsed is not the app's. */
export function isAppPageUrl(
  url: string,
  devUrl: string | null,
  pageFile: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  try {
    const page = new URL(url)
    if (devUrl) return page.origin === new URL(devUrl).origin
    if (page.protocol !== 'file:') return false
    const norm = (p: string): string => (platform === 'win32' ? resolve(p).toLowerCase() : resolve(p))
    return norm(fileURLToPath(page)) === norm(pageFile)
  } catch {
    return false
  }
}
