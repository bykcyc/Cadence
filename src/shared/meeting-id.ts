// Meeting ids: the name of a recording folder, YYYY-MM-DD_HH-MM-SS (local time of the start). The id is
// the stable key of a meeting for the app and for external tools (API.md): the folder is never renamed.

/** A meeting folder name: YYYY-MM-DD_HH-MM-SS. Nothing else in the records folder is a meeting. */
export const MEETING_ID_RE = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}$/

/** True for a meeting id. Anything else (a path, "..", an encoded slash) never reaches the disk as
 *  one: that is what keeps a renderer or a local API client inside the records folder. */
export function isMeetingId(id: unknown): id is string {
  return typeof id === 'string' && MEETING_ID_RE.test(id)
}
