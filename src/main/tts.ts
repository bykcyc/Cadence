import { app, ipcMain } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import { writeFile, readFile, rm, mkdir } from 'node:fs/promises'
import { IPC } from '@shared/ipc'
import type { HotkeyMode } from '@shared/types'
import { getSettings } from './settings'
import { ensureTtsPython } from './ml-manager'
import { resolveVoice } from '@shared/tts-voices'
import { copySelection } from './inject'
import { getMainWindow } from './windows'
import { flashOverlayError } from './overlay'
import { log } from './logger'

// Read-aloud of the selected text via Edge online voices (the `edge-tts` CLI from the venv).
// Mirrors RuReader: hotkey copies the selection, speaks it, re-press stops.
let speaking = false
let proc: ChildProcess | null = null
let registered = false
// Bumped on every stop/new-start so a slow in-flight startTts (first run can take seconds while
// the edge-tts venv is created) knows it's been superseded and bails instead of spawning a second
// edge_tts child that would orphan the first (overwriting the single `proc`, leaving it unkillable).
let gen = 0

function speedToRate(speed: number): string {
  const percent = Math.round((speed - 1) * 100)
  return `${percent >= 0 ? '+' : ''}${percent}%`
}

function send(channel: string, ...args: unknown[]): void {
  getMainWindow()?.webContents.send(channel, ...args)
}

export function stopTts(): void {
  speaking = false
  gen++ // invalidate any in-flight startTts
  if (proc) {
    try {
      proc.kill()
    } catch {
      /* ignore */
    }
    proc = null
  }
  send(IPC.ttsStop)
}

async function startTts(): Promise<void> {
  if (speaking) return
  speaking = true
  const myGen = ++gen // this run's token; any stop/new-start bumps `gen` and supersedes us
  let inTxt = ''
  let outMp3 = ''
  try {
    const text = await copySelection()
    if (gen !== myGen) return // stopped / superseded during copy
    if (!text) {
      log('info', 'tts: no selected text')
      speaking = false
      return
    }
    const py = await ensureTtsPython() // light edge-tts env (created on first use)
    if (gen !== myGen) return // stopped / superseded while preparing the engine
    const dir = join(app.getPath('userData'), 'tts-tmp')
    await mkdir(dir, { recursive: true })
    const stamp = String(Date.now())
    inTxt = join(dir, `in-${stamp}.txt`)
    outMp3 = join(dir, `out-${stamp}.mp3`)
    const s = getSettings()
    const voice = resolveVoice(s.ttsLang, text, s.ttsVoice) // chosen voice (if it matches the lang), else the language default
    await writeFile(inTxt, text, 'utf8')

    // Keep the tail of edge_tts's stderr: that's where an HTTP 403 / network error shows up.
    const errTail: string[] = []
    const exitCode = await new Promise<number | null>((resolve) => {
      const child = spawn(
        py,
        [
          '-m',
          'edge_tts',
          '--file',
          inTxt,
          '--voice',
          voice,
          `--rate=${speedToRate(s.ttsSpeed)}`,
          '--write-media',
          outMp3
        ],
        { windowsHide: true }
      )
      proc = child
      child.stderr?.on('data', (b: Buffer) => {
        for (const line of b.toString().split(/\r?\n/)) {
          const t = line.trim()
          if (!t) continue
          errTail.push(t.slice(0, 300))
          if (errTail.length > 6) errTail.shift()
        }
      })
      child.on('close', (code) => {
        if (proc === child) proc = null
        resolve(code)
      })
      child.on('error', (e) => {
        log('warn', 'tts: edge_tts spawn error:', String(e))
        if (proc === child) proc = null
        resolve(null)
      })
    })

    if (gen !== myGen) return // stopped / superseded during synth
    const mp3 = await readFile(outMp3).catch(() => null)
    if (!mp3 || mp3.length === 0) {
      log('warn', `tts: no audio from edge_tts (exit ${exitCode}, voice ${voice}):`, errTail.join(' | ') || '(no stderr)')
      speaking = false
      flashOverlayError('read-aloud failed')
      return
    }
    if (exitCode !== 0) {
      // edge-tts sends long text in several requests; a later one can fail (403/429, dropped
      // connection) after earlier audio was written. Play what we have, but leave the cause in the log.
      log('warn', `tts: edge_tts exited ${exitCode} after ${mp3.length} bytes of audio (voice ${voice}), playback may be cut short:`, errTail.join(' | ') || '(no stderr)')
    }
    // Hand the MP3 bytes to the renderer to play (Chromium decodes MP3 natively).
    send(IPC.ttsPlay, mp3.buffer.slice(mp3.byteOffset, mp3.byteOffset + mp3.byteLength))
    // speaking stays true until the renderer reports playback ended (IPC.ttsEnded)
  } catch (e) {
    log('error', 'tts failed:', e instanceof Error ? e.message : String(e))
    if (gen === myGen) {
      speaking = false // don't clobber a newer run
      flashOverlayError('read-aloud failed')
    }
  } finally {
    if (inTxt) await rm(inTxt, { force: true }).catch(() => {})
    if (outMp3) await rm(outMp3, { force: true }).catch(() => {})
  }
}

/** Hotkey activate: toggle = press to read / press to stop; hold = read while held. */
export function ttsActivate(mode: HotkeyMode): void {
  if (mode === 'hold') void startTts()
  else if (speaking) stopTts()
  else void startTts()
}

export function ttsDeactivate(mode: HotkeyMode): void {
  if (mode === 'hold') stopTts()
}

export function registerTts(): void {
  if (registered) return
  registered = true
  ipcMain.on(IPC.ttsEnded, () => {
    speaking = false
  })
}
