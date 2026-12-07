import { join } from 'node:path'
import { readFile, rm } from 'node:fs/promises'
import type { ArtifactState, Meeting } from '@shared/types'
import { listMeetings, meetingFolder, writeMeeting } from '../meetings'
import { log } from '../logger'
import { mt } from '../i18n'

const JOB_ARTIFACTS = ['transcript', 'diarizedTranscript', 'notes'] as const

/** Temp files a transcription job deletes when it finishes — left behind if the app was killed. */
const STALE_TEMPS = ['_asr16.wav', '_asr16.enh.wav']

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
 * Called once at startup, BEFORE any job can start. Jobs live in memory, so a status of
 * "queued"/"running" in meeting.json can only be left over from a run that was cut short (app closed
 * or crashed mid-job). Left as-is, the meeting shows a spinner forever and its buttons stay disabled.
 * Each such artifact goes back to its previous result if one is intact on disk ("Again" was
 * interrupted), otherwise to an error that says to run it again. Stale temp audio is removed.
 */
export async function recoverInterruptedJobs(): Promise<void> {
  let meetings: Meeting[]
  try {
    meetings = await listMeetings()
  } catch (e) {
    log('warn', 'job recovery: could not list meetings:', e instanceof Error ? e.message : String(e))
    return
  }
  for (const m of meetings) {
    const folder = meetingFolder(m.id)
    try {
      let changed = false
      for (const k of JOB_ARTIFACTS) {
        const a = m.artifacts[k]
        if (!a || (a.status !== 'running' && a.status !== 'queued')) continue
        if (await previousResultIsValid(folder, a)) {
          m.artifacts[k] = { ...a, status: 'done', error: null }
        } else {
          m.artifacts[k] = { ...a, status: 'error', error: mt('job.interrupted') }
        }
        changed = true
        log('info', `job recovery: ${m.id} ${k} was "${a.status}" → ${m.artifacts[k].status}`)
      }
      if (changed) await writeMeeting(m)
      for (const t of STALE_TEMPS) await rm(join(folder, t), { force: true }).catch(() => {})
    } catch (e) {
      log('warn', `job recovery failed for ${m.id}:`, e instanceof Error ? e.message : String(e))
    }
  }
}
