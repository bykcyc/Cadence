// Bounded, cleaned tails of child-process output (ML workers, setup commands), so a failure can be
// explained in main.log: in a packaged build console output is lost. Pure (no Electron), unit-tested.

/** Longest partial (not yet newline-terminated) line kept per stream before it is cut. */
const MAX_PARTIAL = 8192

// eslint-disable-next-line no-control-regex
const ANSI_CSI = /\x1b\[[0-?]*[ -\/]*[@-~]/g
// eslint-disable-next-line no-control-regex
const ANSI_OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/g

/**
 * One raw output line made fit for a log: NUL chars (onnxruntime writes some warnings as UTF-16),
 * ANSI color/cursor escapes and other control chars removed; for a line redrawn with "\r" (progress
 * bars) only its last visible state is kept; trimmed and capped at `maxLength` chars.
 */
export function cleanOutputLine(raw: string, maxLength = 300): string {
  let s = raw.replace(/\u0000/g, '').replace(ANSI_OSC, '').replace(ANSI_CSI, '')
  if (s.includes('\r')) {
    const parts = s.split('\r').filter((p) => p.trim())
    s = parts.length ? parts[parts.length - 1] : ''
  }
  s = s.replace(/\t/g, ' ').replace(CONTROL, '').trim()
  return s.length > maxLength ? `${s.slice(0, Math.max(0, maxLength - 1))}…` : s
}

export interface OutputTailOptions {
  /** Lines kept (the oldest are dropped). */
  maxLines?: number
  /** Each line is cut to this many chars. */
  maxLineLength?: number
  /** Lines matching this replace the previous line when it matched too (e.g. per-chunk progress),
   *  so a long run of progress lines can't push the interesting output out of the tail. */
  collapse?: RegExp
}

/**
 * The last N lines a process printed, stdout and stderr combined. Feed raw chunks with `write`;
 * chunk boundaries may split lines (each stream keeps its own unfinished line).
 */
export class OutputTail {
  private readonly lines: string[] = []
  private readonly partial = new Map<string, string>()
  private readonly maxLines: number
  private readonly maxLineLength: number
  private readonly collapse: RegExp | null

  constructor(opts: OutputTailOptions = {}) {
    this.maxLines = Math.max(1, opts.maxLines ?? 40)
    this.maxLineLength = Math.max(1, opts.maxLineLength ?? 300)
    // A copy without the g/y flags: test() on those is stateful.
    this.collapse = opts.collapse
      ? new RegExp(opts.collapse.source, opts.collapse.flags.replace(/[gy]/g, ''))
      : null
  }

  /** Add a raw chunk from `stream`. Returns the complete, cleaned, non-empty lines it finished. */
  write(chunk: string, stream = 'out'): string[] {
    const parts = ((this.partial.get(stream) ?? '') + chunk).split('\n')
    let rest = parts.pop() ?? ''
    if (rest.length > MAX_PARTIAL) {
      // A huge line with no newline (e.g. a progress bar redrawn with "\r" only): treat it as a line.
      parts.push(rest)
      rest = ''
    }
    this.partial.set(stream, rest)
    return this.take(parts)
  }

  /** Flush unfinished lines (the process exited). Returns the lines it added. */
  end(): string[] {
    const rest = [...this.partial.values()]
    this.partial.clear()
    return this.take(rest)
  }

  /** Add one already complete line. */
  push(line: string): void {
    const l = cleanOutputLine(line, this.maxLineLength)
    if (l) this.add(l)
  }

  /** The last `n` lines, oldest first. */
  last(n = this.maxLines): string[] {
    return n <= 0 ? [] : this.lines.slice(-n)
  }

  get size(): number {
    return this.lines.length
  }

  private take(raw: string[]): string[] {
    const out: string[] = []
    for (const r of raw) {
      const l = cleanOutputLine(r, this.maxLineLength)
      if (!l) continue
      this.add(l)
      out.push(l)
    }
    return out
  }

  private add(line: string): void {
    const prev = this.lines[this.lines.length - 1]
    if (this.collapse && prev !== undefined && this.collapse.test(line) && this.collapse.test(prev)) {
      this.lines[this.lines.length - 1] = line
      return
    }
    this.lines.push(line)
    if (this.lines.length > this.maxLines) this.lines.splice(0, this.lines.length - this.maxLines)
  }
}

/**
 * Lines joined with " | " for a single log line or error message. With `maxChars`, the most recent
 * lines that fit are kept (a single line longer than that is cut).
 */
export function joinTail(lines: string[], maxChars = Infinity): string {
  let out = ''
  for (let i = lines.length - 1; i >= 0; i--) {
    const next = out ? `${lines[i]} | ${out}` : lines[i]
    if (next.length > maxChars) {
      if (!out) out = `${lines[i].slice(0, Math.max(0, maxChars - 1))}…`
      break
    }
    out = next
  }
  return out
}
