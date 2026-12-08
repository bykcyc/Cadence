import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'

/** The uv shipped with the app (resources/uv.exe, put there by scripts/fetch-uv.mjs at build time).
 *  Keep both in step with that script; a test checks they match. */
export const UV_VERSION = '0.12.12'
export const UV_EXE_SHA256 = 'efb9599543b26b3ea5adc1649bef69788633d9cc25c6cfd97b799e4dfa0c2cfb'

/** SHA-256 of a file, hex. */
export function fileSha256(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    createReadStream(path)
      .on('error', reject)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
  })
}

/** Null when `path` is the pinned uv.exe, else why it is not used (missing, or another file). */
export async function pinnedUvProblem(path: string): Promise<string | null> {
  let sum: string
  try {
    sum = await fileSha256(path)
  } catch (e) {
    return `the bundled uv.exe cannot be read (${(e as NodeJS.ErrnoException).code ?? 'error'})`
  }
  return sum === UV_EXE_SHA256 ? null : 'the bundled uv.exe is not the pinned uv ' + UV_VERSION
}
