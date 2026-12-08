import { open, stat } from 'node:fs/promises'
import { extname } from 'node:path'

// Byte ranges for the tmedia protocol (media-protocol.ts): an <audio> element can only seek in a
// file whose server answers Range requests with 206 and Content-Range. Without that, any jump in
// the player went back to the start.

const TYPES: Record<string, string> = {
  '.flac': 'audio/flac',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.webm': 'audio/webm',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json'
}

/** The Content-Type of a meeting file, by its extension. */
export function mediaType(file: string): string {
  return TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream'
}

/**
 * The bytes a Range header asks for in a file of `size` bytes: null when there is no header or it
 * cannot be read (the whole file is sent then, as HTTP allows), 'unsatisfiable' when the range lies
 * past the end (416). One range only (`bytes=a-b`, `bytes=a-`, `bytes=-n`): that is all a media
 * element sends.
 */
export function parseRange(header: string | null, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  if (!header) return null
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!m || (m[1] === '' && m[2] === '')) return null
  if (m[1] === '') {
    const suffix = Number(m[2])
    if (suffix === 0 || size === 0) return 'unsatisfiable'
    return { start: Math.max(0, size - suffix), end: size - 1 }
  }
  const start = Number(m[1])
  if (m[2] !== '' && Number(m[2]) < start) return null // invalid: ignored
  if (start >= size) return 'unsatisfiable'
  const end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1)
  return { start, end }
}

const CHUNK = 512 * 1024

/** Bytes start..end of a file as a stream. The file is opened for each chunk and closed right after,
 *  so a request the player drops halfway (a seek, another track, leaving the meeting) never keeps
 *  it open: Windows would refuse to delete the meeting while it is. */
export function fileRangeStream(path: string, start: number, end: number): ReadableStream<Uint8Array> {
  let pos = start
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (pos > end) {
        controller.close()
        return
      }
      const want = Math.min(CHUNK, end - pos + 1)
      const buf = new Uint8Array(want)
      const fh = await open(path, 'r')
      let read: number
      try {
        read = (await fh.read(buf, 0, want, pos)).bytesRead
      } finally {
        await fh.close()
      }
      if (read === 0) {
        controller.close() // the file got shorter meanwhile
        return
      }
      pos += read
      controller.enqueue(read < want ? buf.subarray(0, read) : buf)
    }
  })
}

/** The response for the file at `path` (named `file`, for its type): all of it (200), the part a
 *  Range header asks for (206), 416 for a range past its end, or 404 when there is no such file. */
export async function fileResponse(path: string, file: string, rangeHeader: string | null): Promise<Response> {
  let size: number
  try {
    const st = await stat(path)
    if (!st.isFile()) return new Response('Not found', { status: 404 })
    size = st.size
  } catch {
    return new Response('Not found', { status: 404 })
  }
  const headers: Record<string, string> = { 'Content-Type': mediaType(file), 'Accept-Ranges': 'bytes' }
  const range = parseRange(rangeHeader, size)
  if (range === 'unsatisfiable') {
    return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${size}` } })
  }
  if (!range) {
    return new Response(fileRangeStream(path, 0, size - 1), {
      status: 200,
      headers: { ...headers, 'Content-Length': String(size) }
    })
  }
  return new Response(fileRangeStream(path, range.start, range.end), {
    status: 206,
    headers: {
      ...headers,
      'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
      'Content-Length': String(range.end - range.start + 1)
    }
  })
}
