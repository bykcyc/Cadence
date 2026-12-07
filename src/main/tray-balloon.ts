// What the tray icon's next notification balloon says (pure: no Electron, time passed in). On
// Windows each balloon comes from the same tray icon, and a second one shown while the first is still
// up can replace it: the low-disk warning at Start was lost that way to a capture alert a second
// later. So a message raised within a few seconds of the last balloon is shown together with it.

/** A balloon that went up: its text, whether it is a warning, and when (ms). */
export interface Balloon {
  text: string
  warning: boolean
  at: number
}

/** A Windows balloon banner stays up about 5 s: a message within this time of the last one joins it. */
export const BALLOON_JOIN_MS = 6_000

/** A Windows balloon holds at most 255 characters. */
export const BALLOON_MAX_CHARS = 250

/** `text` in at most `max` characters: cut, with an ellipsis, when longer. */
function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** The balloon to show for `text` at `now`: alone, or after the text of the last balloon (`prev`)
 *  when that went up less than BALLOON_JOIN_MS ago (a line already in it is not repeated). Cut to
 *  BALLOON_MAX_CHARS so that neither part pushes the other out: the new message, not seen yet, comes
 *  first for room, but the earlier text keeps at least a third of it (all of it when shorter, as the
 *  low-disk warning is). A warning if either part is one. */
export function nextBalloon(prev: Balloon | null, text: string, warning: boolean, now: number): Balloon {
  const since = prev ? now - prev.at : Number.POSITIVE_INFINITY
  const join = prev !== null && since >= 0 && since < BALLOON_JOIN_MS
  const earlier = join ? prev.text : ''
  const shown = earlier.split('\n')
  const added = join ? text.split('\n').filter((line) => !shown.includes(line)).join('\n') : text
  let merged: string
  if (earlier && added) {
    const room = BALLOON_MAX_CHARS - 1 // the line break between the two
    const fresh = cut(added, room - Math.min(earlier.length, Math.floor(room / 3)))
    merged = `${cut(earlier, room - fresh.length)}\n${fresh}`
  } else {
    merged = cut(earlier || added, BALLOON_MAX_CHARS)
  }
  return { text: merged, warning: warning || (join && prev.warning), at: now }
}
