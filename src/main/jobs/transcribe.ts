import { join } from 'node:path'
import { writeFile, rm, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { IPC } from '@shared/ipc'
import type {
  ArtifactStatus,
  JobKind,
  Meeting,
  TranscriptFile,
  TranscriptPartial,
  TranscriptSegment
} from '@shared/types'
import { getMeeting, updateMeeting, meetingErrorText, meetingFolder } from '../meetings'
import { getSettings } from '../settings'
import { toMono16kWav, mixToMono16kWav, ffmpegPath, ffmpegTimeoutMs } from '../audio/ffmpeg'
import { filePowers } from '../audio/track-energy'
import { splitByTracks, type TrackLabel } from '../track-speakers'
import {
  transcribeAudio,
  diarizeAudio,
  isShuttingDown,
  workerTail
} from '../ml-manager'
import {
  assignSpeaker,
  formatRangesSec,
  groupTaggedWords,
  groupWords,
  normalizeDiarSegments,
  normalizePartial,
  partialFromAsr,
  segmentsToText,
  type Word
} from '../transcript'
import { broadcast } from '../broadcast'
import { log } from '../logger'
import { mt } from '../i18n'
import { markBusy, waitForJobRecovery } from './busy'
import { maybeAutoTitle } from './title'
import { detectLanguage } from '../language'

/** Format of asr-words.json. Version 2 records failed chunks (`partial`). Version 1 (written
 *  before that) did not, so a gap in it can't be told from a complete result. */
const WORDS_CACHE_VERSION = 2

/** Error code (EBUSY, EPERM, ...) for a log line, or the message when there is none. */
function errCode(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : e instanceof Error ? e.message : String(e)
}

/** Jobs queued or running, keyed by jobKey — a second click on the same job is a no-op. */
const inFlight = new Set<string>()

function jobKey(id: string, diarize: boolean): string {
  return `${id}:${diarize}`
}

// ML jobs run ONE AT A TIME. Starting many at once (e.g. clicking "Transcribe" on a dozen
// recordings) used to send them all to the single worker in parallel: every request loaded its whole
// audio into memory and fought for the GPU, the worker died, and every job then failed or hung. Jobs
// for the same meeting also shared the `_asr16.wav` temp file. A simple promise chain serializes
// them; waiting jobs show "queued".
let mlQueue: Promise<void> = Promise.resolve()

function enqueue(fn: () => Promise<void>): Promise<void> {
  const run = mlQueue.then(fn, fn)
  mlQueue = run.catch(() => {})
  return run
}

function progress(
  meetingId: string,
  kind: JobKind,
  status: ArtifactStatus,
  message: string,
  percent?: number
): void {
  broadcast(IPC.jobProgressEvent, { meetingId, kind, status, message, percent })
}

type ArtifactPatch = Partial<Meeting['artifacts']['transcript']>

/** Changes the status of one artifact in meeting.json (read again under the meeting's lock, so a
 *  change made meanwhile, such as the "queued" mark of another job, is kept). `also` changes other
 *  fields in the same write. */
async function setArtifact(
  meetingId: string,
  kind: 'transcript' | 'diarizedTranscript',
  patch: ArtifactPatch | ((current: Meeting['artifacts']['transcript']) => ArtifactPatch | null),
  also?: (meeting: Meeting) => void
): Promise<void> {
  await updateMeeting(meetingId, (meeting) => {
    const p = typeof patch === 'function' ? patch(meeting.artifacts[kind]) : patch
    if (!p) return false
    meeting.artifacts[kind] = { ...meeting.artifacts[kind], ...p }
    also?.(meeting)
  })
  broadcast(IPC.meetingsChangedEvent)
}

function defaultLabel(speaker: string): string {
  if (speaker === 'me') return mt('speaker.me')
  if (speaker === 'them') return mt('speaker.them')
  if (speaker === 'speaker') return mt('speaker.one') // single neutral stream (bleed)
  const m = speaker.match(/^spk_(\d+)$/)
  return m ? mt('speaker.n', { n: m[1] }) : speaker
}

async function ensureSpeakerLabels(meetingId: string, speakers: string[]): Promise<void> {
  await updateMeeting(meetingId, (meeting) => {
    let changed = false
    for (const s of speakers) {
      if (!meeting.speakers[s]) {
        meeting.speakers[s] = defaultLabel(s)
        changed = true
      }
    }
    return changed ? undefined : false
  })
}

export interface TranscriptionOptions {
  numSpeakers?: number
  /** Started by the user (not by the steps after a recording, which make the title themselves at
   *  their end): once the transcript is done, an automatic title is made if that is on. */
  autoTitle?: boolean
}

/** Queue transcription (and optional diarization) for one meeting; resolves when it has finished. */
export async function runTranscription(
  meetingId: string,
  diarize: boolean,
  opts: TranscriptionOptions = {}
): Promise<void> {
  const key = jobKey(meetingId, diarize)
  if (inFlight.has(key)) return
  inFlight.add(key)
  const release = markBusy(meetingId)
  const kind = diarize ? 'diarizedTranscript' : 'transcript'
  let done = false
  try {
    // Statuses left over from a run that was cut short are fixed first (busy.ts, recover.ts).
    progress(meetingId, kind, 'queued', mt('job.queued'))
    await waitForJobRecovery()
    try {
      // An existing result stays visible (and usable for Notes) while a re-run waits its turn — the
      // live "queued" job event is what disables the button. Otherwise persist "queued".
      await setArtifact(meetingId, kind, (cur) =>
        cur.status === 'done' ? null : { status: 'queued', error: null }
      )
    } catch (e) {
      log('warn', `could not mark ${meetingId} as queued:`, e instanceof Error ? e.message : String(e))
    }
    await enqueue(async () => {
      done = await transcribeNow(meetingId, diarize, opts.numSpeakers)
    })
  } finally {
    inFlight.delete(key)
    release()
  }
  if (done && opts.autoTitle) await maybeAutoTitle(meetingId)
}

/** "Me / Others" for the words from the loudness of the two tracks (track-speakers.ts): the words
 *  said into the microphone louder than the echo of the meeting sound are "me". null when it cannot
 *  be told (a live meeting with a silent meeting track, a silent microphone, no reliable echo
 *  estimate, a track ffmpeg cannot read): the transcript is then one stream, as without it, and
 *  main.log says why. */
async function splitMeOthers(
  meetingId: string,
  folder: string,
  mic: string,
  system: string,
  words: Word[],
  durationSec: number
): Promise<TrackLabel[] | null> {
  try {
    const timeout = ffmpegTimeoutMs(durationSec)
    const [micPowers, sysPowers] = await Promise.all([
      filePowers(ffmpegPath(), join(folder, mic), timeout),
      filePowers(ffmpegPath(), join(folder, system), timeout)
    ])
    const r = splitByTracks(words, micPowers, sysPowers)
    if (!r.ok) {
      log('info', `transcription for ${meetingId}: no me/others split from the tracks (${r.reason})`)
      return null
    }
    const me = r.labels.filter((l) => l === 'me').length
    log(
      'info',
      `transcription for ${meetingId}: me/others from the tracks, ${me} of ${words.length} words "me" ` +
        `(echo gain ${r.echo.gain.toExponential(2)}, lag ${r.echo.lag} frames, from ${r.echo.frames} frames)`
    )
    return r.labels
  } catch (e) {
    log('warn', `transcription for ${meetingId}: no me/others split, the tracks cannot be read:`, e instanceof Error ? e.message : String(e))
    return null
  }
}

/** Runs one transcription; true when it finished with a transcript. */
async function transcribeNow(
  meetingId: string,
  diarize: boolean,
  numSpeakers?: number
): Promise<boolean> {
  const kind: JobKind = diarize ? 'diarizedTranscript' : 'transcript'
  const artifactKey = diarize ? 'diarizedTranscript' : 'transcript'
  const folder = meetingFolder(meetingId)
  const temps: string[] = []

  try {
    const meeting = await getMeeting(meetingId)
    if (!meeting) throw new Error('meeting not found')

    await setArtifact(meetingId, artifactKey, { status: 'running', error: null })
    progress(meetingId, kind, 'running', mt('job.prepAudio'))

    const settings = getSettings()
    const { mic, system, mixed } = meeting.audio
    const language: string | null = meeting.language

    // ASR is the slow part. Its word-level result is cached per meeting so that "By speakers"
    // (diarize) can reuse it and skip a second ASR pass — that's the only place the cache is read.
    // The plain "Transcript" (incl. "Redo") ALWAYS re-runs ASR (so Redo does real, visible work)
    // and refreshes the cache for any later diarization.
    const wordsCache = join(folder, 'asr-words.json')
    let cachedWords: Word[] | null = null
    // Gaps in the ASR result (chunks that failed). Kept in the cache too, so a diarized transcript
    // built from a partial ASR result is marked partial as well.
    let partial: TranscriptPartial | undefined
    if (diarize && existsSync(wordsCache)) {
      try {
        const cache = JSON.parse(await readFile(wordsCache, 'utf8'))
        const w = cache?.words
        if (cache?.v !== WORDS_CACHE_VERSION) {
          // An older cache can't say whether chunks failed: reusing it could produce a transcript
          // with unmarked gaps. Recognizing again costs one full pass; the new cache is reused after.
          log('info', `transcription (${kind}) for ${meetingId}: the cached recognition is from an older version, recognizing again`)
        } else if (Array.isArray(w) && w.length) {
          cachedWords = w as Word[]
          partial = normalizePartial(cache.partial)
        }
      } catch {
        /* corrupt cache → just re-transcribe below */
      }
    }

    // The 16 kHz mono WAV is needed when ASR hasn't run yet, or when diarizing (pyannote reads it).
    // ONE stream — the whole conversation on one timeline: prefer the saved mix; else mix the two
    // tracks; else the lone track. (Per-track me/them only worked with headphones; the mix is robust.)
    let asrWav: string | null = null
    if (!cachedWords || diarize) {
      asrWav = join(folder, '_asr16.wav')
      temps.push(asrWav)
      if (mixed) {
        await toMono16kWav(join(folder, mixed), asrWav)
      } else if (mic && system) {
        await mixToMono16kWav(join(folder, mic), join(folder, system), asrWav)
      } else if (mic || system) {
        await toMono16kWav(join(folder, (mic ?? system) as string), asrWav)
      } else {
        throw new Error('meeting has no audio')
      }
    }

    let words: Word[]
    if (cachedWords) {
      words = cachedWords
    } else {
      const asrInput = asrWav as string
      const msg = mt('job.recognize')
      progress(meetingId, kind, 'running', msg, 0)
      const r = await transcribeAudio(asrInput, (v) => progress(meetingId, kind, 'running', msg, v))
      words = r.words
      partial = partialFromAsr(r)
      if (partial) {
        // Counts and time ranges only; the worker output has the per-chunk error.
        log(
          'warn',
          `transcription (${kind}) for ${meetingId} is partial: ${partial.failedChunks} of ` +
            `${partial.totalChunks} chunks failed, at ${formatRangesSec(partial.failedRanges) || '?'} s; ` +
            'recent worker output:',
          workerTail('onnx', 10) || '(none)'
        )
      }
      try {
        await writeFile(
          wordsCache,
          JSON.stringify({ v: WORDS_CACHE_VERSION, words, ...(partial ? { partial } : {}) }),
          'utf8'
        )
      } catch (e) {
        // Not fatal (the cache only spares "By speakers" a second recognition), but an older cache
        // left in place would be reused with the words and gaps of an earlier run.
        log('warn', `transcription (${kind}) for ${meetingId}: could not write asr-words.json (${errCode(e)}), removing it`)
        await rm(wordsCache, { force: true }).catch((e2) =>
          log('warn', `transcription (${kind}) for ${meetingId}: could not remove asr-words.json either (${errCode(e2)})`)
        )
      }
    }

    // Nothing recognized and nothing failed: the audio is empty or silent (e.g. a dead mic and no
    // meeting sound). Fail with that instead of saving an empty transcript as done. (A partial
    // result with no words keeps its own notice. Dictation does not come through here.)
    if (words.length === 0 && !partial) {
      log(
        'warn',
        `transcription (${kind}) for ${meetingId}: no speech recognized (recording ${meeting.durationSec} s)`
      )
      throw new Error(mt('job.noSpeech'))
    }

    let segments: TranscriptSegment[]
    const usedSpeakers = new Set<string>()
    let tracksSplit = false

    if (diarize) {
      // Separate speakers by voice (pyannote) on the SAME mixed stream → who-said-what.
      // No hard token requirement — once the gated model is cached it loads without one.
      if (!asrWav) throw new Error('no audio for diarization')
      const hfToken = settings.hfToken
      const dmsg = mt('job.diarizing')
      progress(meetingId, kind, 'running', dmsg, 0)
      const diar = await diarizeAudio(asrWav, hfToken ?? '', { numSpeakers }, (v) =>
        progress(meetingId, kind, 'running', dmsg, v)
      )
      const { segments: normSegs, speakers } = normalizeDiarSegments(diar.segments)
      if (speakers.length > 0) {
        const tagged = words.map((w) => ({ ...w, speaker: assignSpeaker(w, normSegs) }))
        segments = groupTaggedWords(tagged)
        speakers.forEach((s) => usedSpeakers.add(s))
      } else {
        // Diarization found no speakers — fall back to a single chronological stream.
        segments = groupWords(words, 'speaker')
        usedSpeakers.add('speaker')
      }
    } else {
      // Plain transcript: one chronological stream with a single neutral speaker, or "Me / Others"
      // from the two tracks when that is on and can be told (splitMeOthers).
      const labels =
        settings.speakersFromTracks && mic && system && words.length > 0
          ? await splitMeOthers(meetingId, folder, mic, system, words, meeting.durationSec)
          : null
      if (labels) {
        segments = groupTaggedWords(words.map((w, i) => ({ ...w, speaker: labels[i] })))
        segments.forEach((s) => usedSpeakers.add(s.speaker))
        tracksSplit = true
      } else {
        segments = groupWords(words, 'speaker')
        usedSpeakers.add('speaker')
      }
    }

    await ensureSpeakerLabels(meetingId, [...usedSpeakers])

    const labelsMeeting = await getMeeting(meetingId)
    const labels = labelsMeeting?.speakers ?? {}

    // The language of the meeting: meeting.json's, else told from the words (the speech engine does
    // not say). From the spoken text only: the speaker labels are in the language of the window.
    const spoken = language ?? detectLanguage(segments.map((s) => s.text).join(' '))
    const file: TranscriptFile = {
      language: spoken,
      durationSec: meeting.durationSec,
      diarized: diarize,
      engine: diarize
        ? 'parakeet-v3 + pyannote (local)'
        : tracksSplit
          ? 'parakeet-v3 + two tracks (local)'
          : 'parakeet-v3 (local)',
      createdAt: new Date().toISOString(),
      ...(partial ? { partial } : {}),
      segments,
      text: segmentsToText(segments, labels)
    }

    const relPath = diarize ? 'transcript.diarized.json' : 'transcript.json'
    await writeFile(join(folder, relPath), JSON.stringify(file, null, 2), 'utf8')

    await setArtifact(
      meetingId,
      artifactKey,
      {
        status: 'done',
        path: relPath,
        engine: file.engine,
        completedAt: new Date().toISOString(),
        error: null,
        // undefined drops a stale `partial: true` from an earlier run (JSON.stringify skips it)
        partial: partial ? true : undefined
      },
      (m) => {
        if (!m.language && spoken) m.language = spoken
      }
    )
    progress(meetingId, kind, 'done', mt('job.done'))
    return true
  } catch (e) {
    const message = meetingErrorText(e)
    if (isShuttingDown()) {
      // The app is quitting and killed the engine under this job. Leave the status as it is: the next
      // start's recovery restores the previous result or marks it "interrupted" (localized).
      log('info', `transcription (${kind}) for ${meetingId} interrupted by app quit`)
      return false
    }
    log('error', `transcription (${kind}) failed for ${meetingId}:`, message)
    // Never let a failed status write leave the job looking "running" forever.
    await setArtifact(meetingId, artifactKey, { status: 'error', error: message }).catch((err) =>
      log('error', `could not record failure for ${meetingId}:`, String(err))
    )
    progress(meetingId, kind, 'error', message)
    return false
  } finally {
    for (const t of temps) await rm(t, { force: true }).catch(() => {})
  }
}
