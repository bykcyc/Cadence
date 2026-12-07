import { describe, it, expect } from 'vitest'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isAppPageUrl } from './app-page'

// The bundled page as windows.ts loads it: join(__dirname, '../renderer/index.html').
const page = join(process.cwd(), 'Юра Test', 'resources', 'app.asar', 'out', 'renderer', 'index.html')
const pageUrl = pathToFileURL(page).href

describe('isAppPageUrl()', () => {
  it('accepts the bundled page, with any hash or query', () => {
    expect(isAppPageUrl(pageUrl, null, page)).toBe(true)
    expect(isAppPageUrl(`${pageUrl}#overlay`, null, page)).toBe(true)
    expect(isAppPageUrl(`${pageUrl}?x=1#meeting/2026-12-07_10-00-00`, null, page)).toBe(true)
  })

  it('compares paths without case on Windows only', () => {
    const upper = pathToFileURL(page.toUpperCase()).href
    expect(isAppPageUrl(upper, null, page, 'win32')).toBe(true)
    expect(isAppPageUrl(upper, null, page, 'linux')).toBe(page.toUpperCase() === page)
  })

  it('rejects another file, a web page and junk', () => {
    const dropped = pathToFileURL(join(process.cwd(), 'Downloads', 'index.html')).href
    expect(isAppPageUrl(dropped, null, page)).toBe(false)
    expect(isAppPageUrl('https://example.com/out/renderer/index.html', null, page)).toBe(false)
    expect(isAppPageUrl('', null, page)).toBe(false)
    expect(isAppPageUrl('not a url', null, page)).toBe(false)
    expect(isAppPageUrl('about:blank', null, page)).toBe(false)
  })

  it('in development, accepts only the dev server', () => {
    const dev = 'http://localhost:5173'
    expect(isAppPageUrl('http://localhost:5173/', dev, page)).toBe(true)
    expect(isAppPageUrl('http://localhost:5173/#overlay', dev, page)).toBe(true)
    expect(isAppPageUrl('http://localhost:5174/', dev, page)).toBe(false)
    expect(isAppPageUrl('https://localhost:5173/', dev, page)).toBe(false)
    expect(isAppPageUrl(pageUrl, dev, page)).toBe(false)
  })
})
