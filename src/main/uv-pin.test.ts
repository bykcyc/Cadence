import { describe, it, expect, afterAll } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { UV_EXE_SHA256, UV_VERSION, fileSha256, pinnedUvProblem } from './uv-pin'

const root = mkdtempSync(join(tmpdir(), 'cadence-uv-pin-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe('pinned uv', () => {
  it('names the same version and sum as the build script', () => {
    const script = readFileSync(join(__dirname, '..', '..', 'scripts', 'fetch-uv.mjs'), 'utf8')
    expect(script).toContain(`UV_VERSION = '${UV_VERSION}'`)
    expect(script).toContain(`UV_EXE_SHA256 = '${UV_EXE_SHA256}'`)
  })

  it('refuses a missing file and any other file', async () => {
    expect(await pinnedUvProblem(join(root, 'none.exe'))).toMatch(/cannot be read \(ENOENT\)/)
    const other = join(root, 'uv.exe')
    writeFileSync(other, 'not uv')
    expect(await fileSha256(other)).toMatch(/^[0-9a-f]{64}$/)
    expect(await pinnedUvProblem(other)).toMatch(/not the pinned uv/)
  })
})
