import { app } from 'electron'
import { basename, dirname, join, resolve } from 'node:path'
import { readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import type { ArtifactState, AudioFormat, Meeting, MeetingAudio } from '@shared/types'
import { getMeeting, listMeetings, meetingFolder, updateMeeting } from '../meetings'
import { parseMeetingJson } from '../meeting-file'
import { isBusy, jobRecoveryDone, recoveryWaitExpired } from './busy'
import { getRecordsDir, getSettings } from '../settings'
import { log } from '../logger'
import { mt } from '../i18n'
import { isEncodeTemp, repairTimeoutMs, transcodeToFlac } from '../audio/ffmpeg'
import {
  FLAC_MATCH_TOLERANCE_SEC,
  flacMatches,
  patchWavHeader,
  readFlacInfo,
  readWavMeasure,
  syncFile,
  type WavMeasure
} from '../audio/audio-files'

const JOB_ARTIFACTS = ['transcript', 'diarizedTranscript', 'notes'] as const

/** Temp files a transcription job deletes when it finishes — left behind if the app was killed. */
const STALE_TEMPS = ['_asr16.wav', '_asr16.enh.wav']

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

async function previousResultIsValid(folder: string, a: ArtifactState): Promise<boolean> {
  if (!a.path || a.path.includes('/') || a.path.includes('\\') || a.path.includes('..')) return false
  try {
    const raw = await readFile(join(folder, a.path), 'utf8')
    if (a.path.endsWith('.json')) JSON.parse(raw)
    return raw.length > 0
  } catch {
    return false
  }
}

/**
 * Called once at startup. Jobs live in memory, so a status of "queued"/"running" in meeting.json can
 * only be left over from a run that was cut short (app closed or crashed mid-job). Left as-is, the
 * meeting shows a spinner forever and its buttons stay disabled. Each such artifact goes back to its
 * previous result if one is intact on disk ("Again" was interrupted), otherwise to an error that says
 * to run it again. Stale temp audio is removed. A job the window starts meanwhile waits until this is
 * over (waitForJobRecovery), so nothing here can be a job of this run; only if that wait ran out
 * (recoveryWaitExpired) are meetings with a job left alone.
 */
export async function recoverInterruptedJobs(): Promise<boolean> {
  try {
    return await recoverAll()
  } finally {
    jobRecoveryDone()
  }
}

/** Returns true when a meeting.json was changed (the list in the window is out of date then). */
async function recoverAll(): Promise<boolean> {
  let meetings: Meeting[]
  try {
    meetings = await listMeetings({ strict: true })
  } catch (e) {
    log('warn', 'job recovery: could not list meetings:', e instanceof Error ? e.message : String(e))
    return false
  }
  let changedAny = false
  const stuck = (m: Meeting): boolean =>
    JOB_ARTIFACTS.some((k) => m.artifacts[k]?.status === 'running' || m.artifacts[k]?.status === 'queued')
  const ownJob = (id: string): boolean => recoveryWaitExpired() && isBusy(id)
  for (const m of meetings) {
    const folder = meetingFolder(m.id)
    try {
      // Read again under the meeting's lock; a meeting.json that cannot be read is left as it is.
      if (stuck(m) && !ownJob(m.id)) {
        let changed = false
        await updateMeeting(m.id, async (meeting) => {
          if (ownJob(m.id)) return false
          for (const k of JOB_ARTIFACTS) {
            const a = meeting.artifacts[k]
            if (!a || (a.status !== 'running' && a.status !== 'queued')) continue
            if (await previousResultIsValid(folder, a)) {
              meeting.artifacts[k] = { ...a, status: 'done', error: null }
            } else {
              meeting.artifacts[k] = { ...a, status: 'error', error: mt('job.interrupted') }
            }
            changed = true
            log('info', `job recovery: ${m.id} ${k} was "${a.status}" → ${meeting.artifacts[k].status}`)
          }
          return changed ? undefined : false
        })
        if (changed) changedAny = true
      }
      if (!ownJob(m.id)) {
        for (const t of STALE_TEMPS) await rm(join(folder, t), { force: true }).catch(() => {})
      }
    } catch (e) {
      log('warn', `job recovery failed for ${m.id}:`, e instanceof Error ? e.message : String(e))
    }
  }
  return changedAny
}

// ---- Unfinished recordings ----------------------------------------------------------------------
//
// A recording cut off while it ran (taskkill, crash, power loss) still says durationSec 0 in its
// meeting.json, and the startup repair finds it by that. Once a duration is written the folder no
// longer looks unfinished, so whoever writes it before the folder is final (finalize, the quick
// save at quit) first lists the folder here, and the folder is dropped once it is final (FLAC
// checked, WAVs deleted). The list lives in userData, not in the meeting folders: the folder
// contract for other tools stays as it is.

const JOURNAL_FILE = 'unfinished-recordings.json'
let journalQueue: Promise<void> = Promise.resolve()

function journalPath(): string {
  return join(app.getPath('userData'), JOURNAL_FILE)
}

/** Same folder? Windows paths are case-insensitive. */
export function samePath(a: string, b: string): boolean {
  const ra = resolve(a)
  const rb = resolve(b)
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb
}

async function readJournal(): Promise<string[]> {
  let raw: string
  try {
    raw = await readFile(journalPath(), 'utf8')
  } catch {
    return [] // no list: nothing was left unfinished
  }
  try {
    const parsed = JSON.parse(raw) as { folders?: unknown }
    const folders = Array.isArray(parsed.folders) ? parsed.folders : []
    return folders.filter((f): f is string => typeof f === 'string' && f.length > 0)
  } catch (e) {
    log('warn', `recording repair: ${JOURNAL_FILE} is unreadable, ignoring it:`, errText(e))
    return []
  }
}

async function writeJournal(folders: string[]): Promise<void> {
  const file = journalPath()
  if (folders.length === 0) {
    await rm(file, { force: true })
    return
  }
  const tmp = `${file}.tmp`
  await writeFile(tmp, JSON.stringify({ folders }, null, 2), 'utf8')
  await rename(tmp, file)
}

/** One change of the list at a time (read, change, write). Never rejects: a failure is logged. */
function updateJournal(change: (folders: string[]) => string[], what: string): Promise<void> {
  const run = journalQueue.then(async () => {
    try {
      const before = await readJournal()
      const after = change(before)
      if (after.length !== before.length || after.some((f, i) => f !== before[i])) await writeJournal(after)
    } catch (e) {
      log('warn', `recording repair: could not ${what}:`, errText(e))
    }
  })
  journalQueue = run
  return run
}

/** List a recording folder as not final yet: the startup repair finishes it if this run does not. */
export function markUnfinished(folder: string): Promise<void> {
  const abs = resolve(folder)
  return updateJournal(
    (list) => (list.some((f) => samePath(f, abs)) ? list : [...list, abs]),
    `list ${basename(folder)} as unfinished`
  )
}

/** The folder is final: the startup repair has nothing left to do in it. */
export function clearUnfinished(folder: string): Promise<void> {
  return updateJournal(
    (list) => list.filter((f) => !samePath(f, folder)),
    `drop ${basename(folder)} from the unfinished recordings`
  )
}

/**
 * The last step for a recording whose tracks became FLAC (finalize and the startup repair): deletes
 * the WAVs. Only while meeting.json, read again now, names the FLAC of each of these tracks (another
 * writer may have put the WAV names back meanwhile), and only once meeting.json is flushed to the
 * disk (each FLAC was flushed before it got its name). Returns how many WAVs are left: the folder
 * must then stay in the list of unfinished recordings.
 */
export async function deleteWavsNamedAsFlac(
  folder: string,
  id: string,
  wavs: Array<{ track: 'mic' | 'system'; file: string }>,
  logPrefix: string
): Promise<number> {
  const meeting = await getMeeting(id, folder).catch(() => null)
  if (
    !meeting ||
    meeting.readError !== undefined ||
    !wavs.every((w) => meeting.audio[w.track]?.toLowerCase() === `${w.track}.flac`)
  ) {
    log('warn', `${logPrefix}: meeting.json does not name the FLACs (changed meanwhile?), keeping the WAVs`)
    return wavs.length
  }
  try {
    await syncFile(join(folder, 'meeting.json'))
  } catch (e) {
    log('warn', `${logPrefix}: could not flush meeting.json to the disk, keeping the WAVs:`, errText(e))
    return wavs.length
  }
  let left = 0
  for (const { file } of wavs) {
    try {
      // Retries: on Windows a file that was just read can stay locked for a moment.
      await rm(file, { force: true, maxRetries: 5, retryDelay: 200 })
    } catch (e) {
      left++
      log('warn', `${logPrefix}: could not delete ${basename(file)}:`, errText(e))
    }
  }
  return left
}

// ---- Startup repair -----------------------------------------------------------------------------

/** A meeting folder name (YYYY-MM-DD_HH-MM-SS): other folders in Records are never repaired. */
const MEETING_ID = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}$/
const TRACKS = ['mic', 'system'] as const
type Track = (typeof TRACKS)[number]

/** A WAV modified this recently may still be growing (another Cadence recording into the same
 *  folder): the repair then looks again after GROWTH_CHECK_MS and leaves the folder alone if it grew. */
const RECENT_WRITE_MS = 15_000
const GROWTH_CHECK_MS = 2_000

export interface FolderFacts {
  /** The folder holds mic.wav and/or system.wav. */
  hasWav: boolean
  /** durationSec from meeting.json; null when there is no meeting.json (or no such field). */
  durationSec: number | null
  /** meeting.json exists but cannot be parsed: never overwritten by the repair. */
  meetingUnreadable: boolean
  /** In the list of unfinished recordings. */
  listed: boolean
  /** The folder of a recording that is running (or still being written). */
  live: boolean
  /** A WAV starts with a RIFF/WAVE header the repair cannot read: not the recorder's file (a crash
   *  leaves sizes of 0 or no header at all), so it is never rewritten or deleted. */
  wavUnsupported: boolean
}

export type RepairDecision = 'repair' | 'skip-live' | 'skip-unreadable' | 'skip-unsupported' | 'nothing-to-do'

/**
 * Whether the startup repair works on a folder. Only folders with WAV audio: a meeting whose audio
 * files are gone is not its business. Never the folder of a live recording.
 */
export function decideRepair(f: FolderFacts): RepairDecision {
  if (f.live) return 'skip-live'
  if (!f.hasWav) return 'nothing-to-do'
  if (f.meetingUnreadable) return 'skip-unreadable'
  const saved = f.durationSec
  if (!f.listed && saved !== null && saved > 0) return 'nothing-to-do'
  return f.wavUnsupported ? 'skip-unsupported' : 'repair'
}

/** The meeting's length after the repair: the longer track, never less than a duration already
 *  saved (finalize also counts the time the capture took to start). */
export function repairedDurationSec(trackSecs: number[], saved: number | null): number {
  const longest = trackSecs.reduce((a, b) => Math.max(a, b), 0)
  const kept = saved !== null && Number.isFinite(saved) && saved > 0 ? saved : 0
  return Math.round(Math.max(longest, kept))
}

export interface RepairOptions {
  /** 'flac' turns the WAVs into FLAC (as finalize does); 'wav' keeps them, with fixed headers. */
  audioFormat: AudioFormat
  /** Sample rate for a WAV with an unreadable header when meeting.json does not give one. */
  fallbackSampleRate: number
}

export interface FolderRepairResult {
  /** Nothing is left to do in the folder: it can leave the list of unfinished recordings. */
  final: boolean
  /** One line for main.log. */
  summary: string
}

/** The file of `track` in a folder listing, matched case-insensitively (Windows). */
function findFile(names: string[], file: string): string | null {
  return names.find((n) => n.toLowerCase() === file) ?? null
}

/**
 * Brings one unfinished meeting folder to its final state, from what is on disk:
 *  1. removes temp files of an encode that was cut short;
 *  2. measures each WAV (format from its header; a size-0 or broken header gets the length from
 *     the file size) and writes the correct header;
 *  3. with FLAC wanted, encodes each WAV to FLAC (temp name, then rename), reusing a FLAC that
 *     already holds the whole WAV, and checks each FLAC's length against its WAV;
 *  4. writes meeting.json once, re-read just before: only durationSec and audio change (a finished
 *     mix that meeting.json does not name yet is named too);
 *  5. deletes the WAVs, last (see deleteWavsNamedAsFlac).
 * Every step can be cut off (app killed): run again, it picks up from what is on disk, as long as
 * the folder is in the list of unfinished recordings from step 4 on (the caller sees to that).
 * meeting.json is read and written in `folder`, wherever the records folder is now.
 */
export async function repairFolder(folder: string, opts: RepairOptions): Promise<FolderRepairResult> {
  const id = basename(folder)
  const names = await readdir(folder)

  for (const n of names.filter(isEncodeTemp)) {
    await rm(join(folder, n), { force: true })
    log('info', `recording repair: ${id}: removed ${n} (an encode that was cut short)`)
  }

  const before = await getMeeting(id, folder)
  const fallbackRate = before?.audio.sampleRate || opts.fallbackSampleRate
  const wavs = new Map<Track, { file: string; m: WavMeasure }>()
  for (const t of TRACKS) {
    const name = findFile(names, `${t}.wav`)
    if (!name) continue
    const file = join(folder, name)
    wavs.set(t, { file, m: await readWavMeasure(file, fallbackRate) })
  }
  if (wavs.size === 0) return { final: true, summary: 'no WAV left' }
  // The decision skips such a folder; this guards the rewrite and the delete below all the same.
  for (const [t, { m }] of wavs) {
    if (m.unsupported) throw new Error(`${t}.wav has a WAV header the recorder does not write, left as it is`)
  }

  const notes: string[] = []
  for (const [t, { file, m }] of wavs) {
    if (m.sizesOk) continue
    await patchWavHeader(file, m)
    notes.push(m.headerOk ? `${t} header sizes written` : `${t} header rebuilt (${m.sampleRate} Hz assumed)`)
  }

  // FLAC per track: all or nothing, so the meeting never names a FLAC for one track and a WAV for
  // the other while the format says one of them.
  const final: Partial<Record<Track, string>> = {}
  let format: AudioFormat = 'wav'
  if (opts.audioFormat === 'flac') {
    const made: string[] = []
    const failed: string[] = []
    await Promise.all(
      [...wavs].map(async ([t, { file, m }]) => {
        const flacName = `${t}.flac`
        const flac = join(folder, flacName)
        if (findFile(names, flacName)) {
          const info = await readFlacInfo(flac).catch(() => null)
          if (flacMatches(info, m.durationSec)) return // a full copy from an earlier run
        }
        try {
          await transcodeToFlac(file, flac, {
            expectSec: m.durationSec,
            // Start stays disabled until the repair is done: a hung ffmpeg must not hold it for long.
            timeoutMs: repairTimeoutMs(m.durationSec)
          })
          made.push(flac)
        } catch (e) {
          failed.push(t)
          log('error', `recording repair: ${id}: FLAC of ${t} failed, keeping the WAV:`, errText(e))
        }
      })
    )
    if (failed.length === 0) {
      format = 'flac'
      for (const t of wavs.keys()) final[t] = `${t}.flac`
      notes.push('FLAC done')
    } else {
      for (const f of made) await rm(f, { force: true }).catch(() => {})
      notes.push('FLAC failed, kept WAV')
    }
  }
  for (const [t, { file }] of wavs) final[t] ??= basename(file)

  // Read again right before the write, under the meeting's lock: a rename or a "processed" mark made
  // meanwhile stays. A meeting.json that cannot be read is never written (updateMeeting throws).
  let written: string | null = null
  const after = await updateMeeting(
    id,
    async (meeting) => {
      const tracks: Record<Track, string | null> = { mic: null, system: null }
      for (const t of TRACKS) {
        const kept = final[t] ?? meeting.audio[t] ?? findFile(names, `${t}.flac`)
        tracks[t] = kept && (await exists(join(folder, kept))) ? kept : null
      }
      const named = [tracks.mic, tracks.system].filter((n): n is string => n !== null)
      const longestSec = Math.max(...[...wavs.values()].map((w) => w.m.durationSec))
      const mixed =
        (meeting.audio.mixed && (await exists(join(folder, meeting.audio.mixed))) ? meeting.audio.mixed : null) ??
        (await finishedMix(folder, names, longestSec))
      const audio: MeetingAudio = {
        mic: tracks.mic,
        system: tracks.system,
        mixed,
        format: named.length > 0 && named.every((n) => n.toLowerCase().endsWith('.flac')) ? 'flac' : format,
        sampleRate: [...wavs.values()][0].m.sampleRate,
        // Track health from the recorder's own save (item 1.3) is kept: the repair only finishes files.
        ...(meeting.audio.tracks ? { tracks: meeting.audio.tracks } : {})
      }
      const saved = typeof meeting.durationSec === 'number' ? meeting.durationSec : null
      const durationSec = repairedDurationSec(
        [...wavs.values()].map((w) => w.m.durationSec),
        saved
      )
      if (meeting.durationSec === durationSec && JSON.stringify(meeting.audio) === JSON.stringify(audio)) return false
      meeting.durationSec = durationSec
      meeting.audio = audio
      written = `meeting.json: ${durationSec} s${mixed && mixed !== before?.audio.mixed ? `, ${mixed} named` : ''}`
    },
    { folder }
  )
  if (!after) throw new Error('meeting folder vanished')
  if (written) notes.push(written)

  // Last: the WAVs, now that meeting.json names the FLACs.
  let left = 0
  if (format === 'flac') {
    const files = [...wavs].map(([track, { file }]) => ({ track, file }))
    left = await deleteWavsNamedAsFlac(folder, id, files, `recording repair: ${id}`)
    if (!left) notes.push('WAVs deleted')
  }
  const lengths = [...wavs].map(([t, { m }]) => `${t} ${m.durationSec.toFixed(1)} s`).join(', ')
  return { final: left === 0, summary: `${lengths}; ${notes.join(', ')}` }
}

/**
 * A mixed.flac or mixed.wav in the folder that holds the whole recording (the longest track, within
 * FLAC_MATCH_TOLERANCE_SEC). An encode gets its final name only once it is complete, so this is a
 * mix that finalize made before it was cut off, ahead of the meeting.json write that names it.
 */
async function finishedMix(folder: string, names: string[], longestSec: number): Promise<string | null> {
  for (const file of ['mixed.flac', 'mixed.wav']) {
    const name = findFile(names, file)
    if (!name) continue
    const path = join(folder, name)
    const sec = file.endsWith('.flac')
      ? (await readFlacInfo(path).catch(() => null))?.durationSec
      : await readWavMeasure(path, 48_000).then(
          (m) => (m.headerOk ? m.durationSec : undefined),
          () => undefined
        )
    if (sec !== undefined && Math.abs(sec - longestSec) <= FLAC_MATCH_TOLERANCE_SEC) return name
  }
  return null
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/** What the repair needs to know about a folder before deciding (see decideRepair). */
async function folderFacts(
  folder: string,
  listed: boolean,
  isLive: (folder: string) => boolean
): Promise<FolderFacts & { wavFiles: string[] }> {
  const names = await readdir(folder)
  const wavFiles = TRACKS.map((t) => findFile(names, `${t}.wav`))
    .filter((n): n is string => n !== null)
    .map((n) => join(folder, n))
  let durationSec: number | null = null
  let meetingUnreadable = false
  const metaName = findFile(names, 'meeting.json')
  if (metaName) {
    try {
      const parsed = parseMeetingJson(await readFile(join(folder, metaName)))
      durationSec = typeof parsed.durationSec === 'number' ? parsed.durationSec : null
    } catch {
      meetingUnreadable = true
    }
  }
  const facts: FolderFacts = {
    hasWav: wavFiles.length > 0,
    durationSec,
    meetingUnreadable,
    listed,
    live: isLive(folder),
    wavUnsupported: false
  }
  // The WAV headers (a few KB each) only of a folder the repair would work on: never of a live
  // recording, and not of every finished WAV meeting at each start. A WAV that cannot be read here
  // is left to repairFolder, which fails on it.
  if (decideRepair(facts) === 'repair') {
    const measures = await Promise.all(wavFiles.map((f) => readWavMeasure(f, 48_000).catch(() => null)))
    facts.wavUnsupported = measures.some((m) => m?.unsupported === true)
  }
  return { ...facts, wavFiles }
}

/** True when a WAV of the folder was written very recently and is still growing. */
async function stillGrowing(wavFiles: string[]): Promise<boolean> {
  const first = await Promise.all(wavFiles.map((f) => stat(f).catch(() => null)))
  if (!first.some((s) => s && Date.now() - s.mtimeMs < RECENT_WRITE_MS)) return false
  await new Promise((r) => setTimeout(r, GROWTH_CHECK_MS))
  const second = await Promise.all(wavFiles.map((f) => stat(f).catch(() => null)))
  return second.some((s, i) => s && first[i] && s.size !== first[i].size)
}

/**
 * Startup repair of recordings an earlier run left unfinished: killed while recording (taskkill,
 * crash, power loss: Windows sends no before-quit at shutdown), quit while saving, or a finalize
 * that failed. Runs before a new recording can start and before the folder watcher, and never
 * touches the folder of a live recording. Each folder is repaired on its own; a failure is logged
 * and the folder is tried again at the next start. Never throws.
 */
export async function repairUnfinishedRecordings(isLive: (folder: string) => boolean): Promise<void> {
  const t0 = Date.now()
  let dir: string
  let opts: RepairOptions
  try {
    dir = getRecordsDir()
    const s = getSettings()
    opts = { audioFormat: s.audioFormat, fallbackSampleRate: s.captureSampleRate }
  } catch (e) {
    log('error', 'recording repair: settings unavailable, skipped:', errText(e))
    return
  }

  // id -> listed as unfinished
  const folders = new Map<string, boolean>()
  try {
    for (const d of await readdir(dir, { withFileTypes: true })) {
      if (d.isDirectory() && MEETING_ID.test(d.name)) folders.set(d.name, false)
    }
  } catch (e) {
    log('warn', 'recording repair: could not list the records folder:', errText(e))
  }
  for (const f of await readJournal()) {
    if (!samePath(dirname(f), dir)) {
      log('warn', `recording repair: ${basename(f)} is not in the records folder anymore, left as it is`)
      await clearUnfinished(f)
      continue
    }
    folders.set(basename(f), true)
  }

  let repaired = 0
  let failed = 0
  let skipped = 0
  for (const [id, listed] of folders) {
    const folder = join(dir, id)
    try {
      const facts = await folderFacts(folder, listed, isLive)
      let decision = decideRepair(facts)
      if (decision === 'repair' && (await stillGrowing(facts.wavFiles))) decision = 'skip-live'
      if (decision === 'nothing-to-do') {
        if (listed) await clearUnfinished(folder)
        continue
      }
      if (decision !== 'repair') {
        skipped++
        const why =
          decision === 'skip-live'
            ? 'still being recorded'
            : decision === 'skip-unsupported'
              ? 'a WAV has a header the recorder does not write'
              : 'meeting.json is unreadable'
        log('warn', `recording repair: ${id} skipped (${why})`)
        continue
      }
      log('info', `recording repair: ${id} (${listed ? 'saving did not complete' : 'cut off while recording'}), repairing`)
      // Listed before the repair writes the duration, as finalize does: from then on only the list
      // makes the next start finish the folder (delete the WAVs) if this run is cut off.
      if (!listed) await markUnfinished(folder)
      const t1 = Date.now()
      const result = await repairFolder(folder, opts)
      repaired++
      log('info', `recording repair: ${id} done in ${Date.now() - t1} ms: ${result.summary}`)
      if (result.final) await clearUnfinished(folder)
      else await markUnfinished(folder)
    } catch (e) {
      if (!(await exists(folder))) {
        // Deleted meanwhile (also since it was listed).
        await clearUnfinished(folder)
        continue
      }
      failed++
      log('error', `recording repair: ${id} failed, will retry at the next start:`, errText(e))
      // Listed, so that the next start retries it even if its duration was written meanwhile.
      await markUnfinished(folder)
    }
  }
  log(
    'info',
    `recording repair: ${repaired} repaired, ${failed} failed, ${skipped} skipped, ${folders.size} folders checked in ${Date.now() - t0} ms`
  )
}
