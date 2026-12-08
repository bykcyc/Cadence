import { protocol } from 'electron'
import { join } from 'node:path'
import { isMeetingId } from '@shared/meeting-id'
import { isPlainFileName } from './meeting-file'
import { getRecordsDir } from './settings'
import { fileResponse } from './media-range'

export const MEDIA_SCHEME = 'tmedia'

/** Must run before app is ready. */
export function registerMediaSchemePrivileges(): void {
  protocol.registerSchemesAsPrivileged([
    { scheme: MEDIA_SCHEME, privileges: { secure: true, supportFetchAPI: true, stream: true } }
  ])
}

/** The meeting id and file name of a tmedia URL path ("/<meetingId>/<file>", each part encoded), or
 *  null for anything else: only a file directly in a meeting's own folder is served. */
export function mediaTarget(pathname: string): { meetingId: string; file: string } | null {
  const parts = pathname.split('/').filter(Boolean)
  if (parts.length !== 2) return null
  let meetingId: string
  let file: string
  try {
    meetingId = decodeURIComponent(parts[0])
    file = decodeURIComponent(parts[1])
  } catch {
    return null // a broken %-escape
  }
  if (!isMeetingId(meetingId) || !isPlainFileName(file)) return null
  return { meetingId, file }
}

/** Serves recorded audio (and the notes) to the renderer as tmedia://m/<meetingId>/<file>. */
export function registerMediaProtocol(): void {
  protocol.handle(MEDIA_SCHEME, async (request) => {
    try {
      const target = mediaTarget(new URL(request.url).pathname)
      if (!target) return new Response('Bad request', { status: 400 })
      // Range requests answered (206), so the player can seek in a long recording.
      return await fileResponse(join(getRecordsDir(), target.meetingId, target.file), target.file, request.headers.get('range'))
    } catch {
      return new Response('Not found', { status: 404 })
    }
  })
}
