// Puts the pinned uv.exe into resources/uv.exe for the installer and the portable build, checked
// against fixed SHA-256 sums: the zip as published on the uv release page, and uv.exe in it. The app
// sets up its Python engines with this uv instead of downloading an installer script at run time.
// Run by `npm run build:win` and `npm run pack:dir`; does nothing when resources/uv.exe is already
// the pinned one. Keep UV_VERSION and UV_EXE_SHA256 in step with src/main/uv-pin.ts.

import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const UV_VERSION = '0.12.12'
const ZIP_NAME = 'uv-x86_64-pc-windows-msvc.zip'
const ZIP_SHA256 = '3d54912924c36e862c14f427d04f2ed70a99e8001d1c30caa101f6d5711626d5'
export const UV_EXE_SHA256 = 'efb9599543b26b3ea5adc1649bef69788633d9cc25c6cfd97b799e4dfa0c2cfb'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const target = join(root, 'resources', 'uv.exe')

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

if (existsSync(target) && sha256(readFileSync(target)) === UV_EXE_SHA256) {
  console.log(`fetch-uv: resources/uv.exe is uv ${UV_VERSION} already`)
  process.exit(0)
}

const url = `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${ZIP_NAME}`
console.log(`fetch-uv: downloading ${url}`)
const res = await fetch(url)
if (!res.ok) throw new Error(`fetch-uv: download failed, HTTP ${res.status}`)
const zip = Buffer.from(await res.arrayBuffer())
if (sha256(zip) !== ZIP_SHA256) throw new Error('fetch-uv: the zip does not match the pinned SHA-256, not used')

// The zip is untrusted until checked: unpacked in its own empty folder, uv.exe checked again.
const work = mkdtempSync(join(tmpdir(), 'cadence-uv-'))
try {
  const zipPath = join(work, ZIP_NAME)
  writeFileSync(zipPath, zip)
  const tar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
  execFileSync(tar, ['-xf', zipPath, '-C', work, 'uv.exe'])
  const exe = join(work, 'uv.exe')
  if (sha256(readFileSync(exe)) !== UV_EXE_SHA256) throw new Error('fetch-uv: uv.exe does not match the pinned SHA-256, not used')
  copyFileSync(exe, target)
  console.log(`fetch-uv: resources/uv.exe is uv ${UV_VERSION}`)
} finally {
  rmSync(work, { recursive: true, force: true })
}
