// The audio device list as Chromium shows it on Windows (navigator.mediaDevices.enumerateDevices),
// and what the meeting capture and Settings read from it (item 1.5). Pure: no DOM access, so it is
// unit-tested.
//
// Besides the devices themselves, Chromium lists two role entries per kind: deviceId 'default' (the
// Windows "Default Device") and 'communications' (the "Default Communications Device"). A role entry
// has the groupId of the device it points to and a label like "Default - Speakers (USB Audio)"; the
// prefix may be translated or missing. System audio is the loopback of the default output, which
// Chromium binds once, when the stream opens: when Windows moves that role to another device, the
// role entry's label or groupId changes, and the capture has to open the stream again.

import type { OutputSplit, RecorderTrack } from '@shared/types'
import { isSpecificMic } from './streams'

export type AudioKind = 'audioinput' | 'audiooutput'

/** One audio entry of the device list. */
export interface DeviceEntry {
  deviceId: string
  kind: AudioKind
  /** Blank while the page may not see device names. */
  label: string
  groupId: string
}

export type RoleId = 'default' | 'communications'

const ROLES: readonly RoleId[] = ['default', 'communications']
const KINDS: readonly AudioKind[] = ['audiooutput', 'audioinput']

export function isRoleId(deviceId: string): deviceId is RoleId {
  return deviceId === 'default' || deviceId === 'communications'
}

/** The audio entries of an enumerateDevices() result as plain objects (cameras are dropped). */
export function audioEntries(
  list: ReadonlyArray<{ deviceId: string; kind: string; label: string; groupId: string }>
): DeviceEntry[] {
  const out: DeviceEntry[] = []
  for (const d of list) {
    if (d.kind !== 'audioinput' && d.kind !== 'audiooutput') continue
    out.push({ deviceId: d.deviceId, kind: d.kind, label: d.label ?? '', groupId: d.groupId ?? '' })
  }
  return out
}

function find(list: readonly DeviceEntry[], kind: AudioKind, deviceId: string): DeviceEntry | undefined {
  return list.find((d) => d.kind === kind && d.deviceId === deviceId)
}

/** The real devices of a kind, without the role entries. */
export function realDevices(list: readonly DeviceEntry[], kind: AudioKind): DeviceEntry[] {
  return list.filter((d) => d.kind === kind && !isRoleId(d.deviceId))
}

/** A role label without its "Default - " prefix; '' for a bare role name. */
function strippedRoleLabel(label: string): string {
  const i = label.indexOf(' - ')
  return i >= 0 ? label.slice(i + 3).trim() : ''
}

/** The device a role entry points to: the device whose label ends the role's label (preferring one of
 *  the same group, then the longest label), or without labels, the only device of the role's group.
 *  null when there is no such role entry or the device cannot be told. */
export function resolveRole(list: readonly DeviceEntry[], kind: AudioKind, role: RoleId): DeviceEntry | null {
  const entry = find(list, kind, role)
  if (!entry) return null
  const devices = realDevices(list, kind)
  const byLabel = entry.label
    ? devices.filter((d) => d.label !== '' && (entry.label === d.label || entry.label.endsWith(` - ${d.label}`)))
    : []
  if (byLabel.length > 0) {
    const sameGroup = byLabel.filter((d) => entry.groupId !== '' && d.groupId === entry.groupId)
    const pool = sameGroup.length > 0 ? sameGroup : byLabel
    return pool.reduce((best, d) => (d.label.length > best.label.length ? d : best))
  }
  if (entry.groupId) {
    const group = devices.filter((d) => d.groupId === entry.groupId)
    if (group.length === 1) return group[0]
  }
  return null
}

/** The name of the device a role points to ('' when unknown). */
export function roleName(list: readonly DeviceEntry[], kind: AudioKind, role: RoleId): string {
  const entry = find(list, kind, role)
  if (!entry) return ''
  return resolveRole(list, kind, role)?.label || strippedRoleLabel(entry.label)
}

/** The name of an entry: a device's own label, or for a role, the device it points to. */
function entryName(list: readonly DeviceEntry[], entry: DeviceEntry): string {
  if (!isRoleId(entry.deviceId)) return entry.label
  return roleName(list, entry.kind, entry.deviceId) || entry.label
}

/** Whether an entry now names another device than before. A label or group id that is blank on either
 *  side is not compared (names can be hidden until a device has been opened). */
function moved(
  before: { label: string; groupId: string },
  now: { label: string; groupId: string }
): boolean {
  const label = before.label !== '' && now.label !== '' && before.label !== now.label
  const group = before.groupId !== '' && now.groupId !== '' && before.groupId !== now.groupId
  return label || group
}

/** Whether Windows plays calls somewhere else than Cadence records: the default output (recorded) and
 *  the default communications output (where call apps often play) are different devices. Their names,
 *  or null when they are the same device or that cannot be told. */
export function outputSplit(list: readonly DeviceEntry[]): OutputSplit | null {
  const def = find(list, 'audiooutput', 'default')
  const comm = find(list, 'audiooutput', 'communications')
  if (!def || !comm) return null
  const defDevice = resolveRole(list, 'audiooutput', 'default')
  const commDevice = resolveRole(list, 'audiooutput', 'communications')
  const differ =
    defDevice && commDevice
      ? defDevice.deviceId !== commDevice.deviceId
      : moved(
          { label: strippedRoleLabel(def.label), groupId: def.groupId },
          { label: strippedRoleLabel(comm.label), groupId: comm.groupId }
        )
  if (!differ) return null
  return {
    call: roleName(list, 'audiooutput', 'communications') || comm.label,
    recorded: roleName(list, 'audiooutput', 'default') || def.label
  }
}

export function sameSplit(a: OutputSplit | null, b: OutputSplit | null): boolean {
  if (!a || !b) return a === b
  return a.call === b.call && a.recorded === b.recorded
}

/** A device-list entry that a track follows. */
export interface DeviceKey {
  kind: AudioKind
  deviceId: string
}

/** The entries a track follows. System audio: the default output. Mic: the chosen device, or the
 *  default one when none is chosen; while the default mic stands in for the chosen one (a fallback,
 *  or no mic at all), the default one too, so that the chosen mic coming back and the default one
 *  changing are both noticed. */
export function trackDeviceKeys(
  track: RecorderTrack,
  micDeviceId: string | null,
  onDefaultMic: boolean
): DeviceKey[] {
  if (track === 'system') return [{ kind: 'audiooutput', deviceId: 'default' }]
  if (!isSpecificMic(micDeviceId)) return [{ kind: 'audioinput', deviceId: 'default' }]
  const keys: DeviceKey[] = [{ kind: 'audioinput', deviceId: micDeviceId as string }]
  if (onDefaultMic) keys.push({ kind: 'audioinput', deviceId: 'default' })
  return keys
}

/** A followed entry as it was when the track's device was opened (null: not in the list then). */
export interface SeenEntry extends DeviceKey {
  seen: { label: string; groupId: string; name: string } | null
}

/** The followed entries of a track as they were when its device was opened; later lists are compared
 *  with it. */
export type TrackBasis = SeenEntry[]

export function takeBasis(keys: readonly DeviceKey[], list: readonly DeviceEntry[]): TrackBasis {
  return keys.map((k) => {
    const e = find(list, k.kind, k.deviceId)
    return { ...k, seen: e ? { label: e.label, groupId: e.groupId, name: entryName(list, e) } : null }
  })
}

/** "default output", "communications input", "selected input": a followed entry in the log. */
function keyText(k: DeviceKey): string {
  const kind = k.kind === 'audiooutput' ? 'output' : 'input'
  return isRoleId(k.deviceId) ? `${k.deviceId} ${kind}` : `selected ${kind}`
}

/** What changed in a track's followed entries since its basis was taken: an entry that appeared or
 *  went away, or a role (default, communications) that Windows moved to another device. null when
 *  nothing changed, so neither silence nor an unrelated device ever re-opens a track. */
export function basisChange(basis: TrackBasis, list: readonly DeviceEntry[]): string | null {
  const changes: string[] = []
  for (const b of basis) {
    const now = find(list, b.kind, b.deviceId)
    if (!b.seen) {
      if (now) changes.push(`${keyText(b)} appeared: "${entryName(list, now)}"`)
    } else if (!now) {
      changes.push(`${keyText(b)} went away (was "${b.seen.name}")`)
    } else if (moved(b.seen, now)) {
      changes.push(`${keyText(b)} "${b.seen.name}" -> "${entryName(list, now)}"`)
    }
  }
  return changes.length > 0 ? changes.join('; ') : null
}

/** The roles and devices in a list, for main.log at the start of a recording. */
export function describeDevices(list: readonly DeviceEntry[]): string {
  return KINDS.map((kind) => {
    const roles = ROLES.filter((r) => find(list, kind, r)).map((r) => `${r} "${roleName(list, kind, r)}"`)
    const devices = realDevices(list, kind).map((d) => `"${d.label}"`)
    const parts = [...roles, devices.length ? `devices ${devices.join(', ')}` : 'no devices']
    return `${kind === 'audiooutput' ? 'output' : 'input'}: ${parts.join(', ')}`
  }).join('; ')
}

/** What changed between two lists: roles that moved to another device, devices added or removed.
 *  '' when nothing did (a camera, or names that became visible). */
export function describeDeviceChange(before: readonly DeviceEntry[], after: readonly DeviceEntry[]): string {
  const out: string[] = []
  for (const kind of KINDS) {
    const word = kind === 'audiooutput' ? 'output' : 'input'
    for (const role of ROLES) {
      const a = find(before, kind, role)
      const b = find(after, kind, role)
      if (!a && !b) continue
      if (a && b && !moved(a, b)) continue
      const was = a ? `"${roleName(before, kind, role)}"` : 'none'
      const now = b ? `"${roleName(after, kind, role)}"` : 'none'
      out.push(`${role} ${word} ${was} -> ${now}`)
    }
    const ids = (list: readonly DeviceEntry[]): Set<string> =>
      new Set(realDevices(list, kind).map((d) => d.deviceId))
    const was = ids(before)
    const now = ids(after)
    for (const d of realDevices(after, kind)) if (!was.has(d.deviceId)) out.push(`${word} added: "${d.label}"`)
    for (const d of realDevices(before, kind)) if (!now.has(d.deviceId)) out.push(`${word} removed: "${d.label}"`)
  }
  return out.join('; ')
}
