import { app, shell } from 'electron'
import { appendFileSync, mkdirSync, statSync, renameSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const MAX_BYTES = 3 * 1024 * 1024 // 3 MB, then rotate (keep 1 previous)
let logDir = ''
let logFile = ''
let ready = false
// Size of main.log, so a days-long tray session rotates it too, not only the next app start.
let logBytes = 0

type Level = 'info' | 'warn' | 'error'

export function initLogger(): void {
  logDir = join(app.getPath('userData'), 'logs')
  mkdirSync(logDir, { recursive: true })
  logFile = join(logDir, 'main.log')
  try {
    if (existsSync(logFile) && statSync(logFile).size > MAX_BYTES) {
      renameSync(logFile, join(logDir, 'main.prev.log'))
    }
  } catch {
    /* ignore */
  }
  try {
    logBytes = existsSync(logFile) ? statSync(logFile).size : 0
  } catch {
    logBytes = 0
  }
  ready = true
  log('info', `=== app start v${app.getVersion()} ===`)
  process.on('uncaughtException', (e) => log('error', 'uncaughtException', e?.stack ?? String(e)))
  // The stack says where the rejected promise came from; String(e) alone gave only the message.
  process.on('unhandledRejection', (e) =>
    log(
      'error',
      'unhandledRejection',
      e instanceof Error ? (e.stack ?? `${e.name}: ${e.message}`) : String(e)
    )
  )
}

export function log(level: Level, ...args: unknown[]): void {
  const msg = args.map((a) => (typeof a === 'string' ? a : safeJson(a))).join(' ')
  const line = `${new Date().toISOString()} [${level}] ${msg}\n`
  if (level === 'error') console.error(line.trimEnd())
  else console.log(line.trimEnd())
  if (ready) {
    let head = ''
    if (logBytes > MAX_BYTES) {
      logBytes = 0 // also when the rename fails (file in use), so it isn't retried on every line
      try {
        renameSync(logFile, join(logDir, 'main.prev.log'))
        head = `${new Date().toISOString()} [info] === log continued (v${app.getVersion()}): earlier lines are in main.prev.log ===\n`
      } catch {
        /* keep appending to main.log */
      }
    }
    try {
      appendFileSync(logFile, head + line)
      logBytes += Buffer.byteLength(head + line)
    } catch {
      /* ignore */
    }
  }
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v)
  } catch {
    return String(v)
  }
}

export function getLogDir(): string {
  return logDir
}

export async function openLogs(): Promise<void> {
  await shell.openPath(logFile && existsSync(logFile) ? logFile : logDir)
}
