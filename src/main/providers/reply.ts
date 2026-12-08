// Reading an OpenAI-style chat reply without side effects, so it is unit-tested: the text of a
// message or a streamed delta, and one line of a streamed reply ("data: {json}" lines, ending with
// "data: [DONE]"). chat.ts and jobs/notes.ts do the I/O around it.
import { incompleteText, isCutOff, replyFailure, truncatedText, type ReplyFailure } from './llm-errors'

/** The text of a message's or a delta's `content`: a string as it is, or, for a list of chunks
 *  (Mistral's reasoning models: [{type:'thinking', ...}, {type:'text', text}]), the text of its
 *  'text' chunks joined; the model's thinking is left out. '' for anything else. */
export function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((c) => {
      const chunk = c && typeof c === 'object' ? (c as { type?: unknown; text?: unknown }) : null
      return chunk?.type === 'text' && typeof chunk.text === 'string' ? chunk.text : ''
    })
    .join('')
}

/** How many characters of thinking a streamed delta carries: `reasoning` (OpenRouter),
 *  `reasoning_content` (DeepSeek, llama.cpp, vLLM; counted only when there is no `reasoning`, as a
 *  provider may send both), and Mistral's thinking chunks in a content list. 0 for anything else. */
export function reasoningLength(delta: unknown): number {
  if (!delta || typeof delta !== 'object') return 0
  const d = delta as { reasoning?: unknown; reasoning_content?: unknown; content?: unknown }
  let n = 0
  if (typeof d.reasoning === 'string') n += d.reasoning.length
  else if (typeof d.reasoning_content === 'string') n += d.reasoning_content.length
  if (Array.isArray(d.content)) {
    for (const c of d.content) {
      const chunk = c && typeof c === 'object' ? (c as { type?: unknown; thinking?: unknown }) : null
      if (chunk?.type !== 'thinking') continue
      if (typeof chunk.thinking === 'string') n += chunk.thinking.length
      else n += contentText(chunk.thinking).length // a list of {type:'text', text}
    }
  }
  return n
}

/** The answer without the thinking a local model may put in front of it as text: a leading
 *  <think>...</think> block (Qwen 3, DeepSeek R1 and their kin on a server that does not split it
 *  off), or everything up to a lone </think> (templates that open the block in the prompt). A reply
 *  still inside an unclosed <think> has no answer yet: ''. */
export function stripThinking(text: string): string {
  const open = /^\s*<think>/i.exec(text)
  const close = /<\/think>/i.exec(text)
  if (close && (open || !/<think>/i.test(text.slice(0, close.index)))) return text.slice(close.index + close[0].length)
  if (open) return ''
  return text
}

export type SseLine =
  /** A blank line, a comment such as OpenRouter's ": OPENROUTER PROCESSING" keep-alive, a line that
   *  is not JSON, or a chunk without answer text (the first one often carries only the role; a
   *  reasoning model's thinking chunks carry no answer text either). */
  | { kind: 'skip' }
  /** "data: [DONE]": the reply is complete. */
  | { kind: 'done' }
  | { kind: 'text'; text: string }
  /** A chunk of the model's thinking and no answer text: `chars` characters of it. */
  | { kind: 'reasoning'; chars: number }
  /** A chunk with a finish_reason (and maybe the last piece of text): the model has stopped. */
  | { kind: 'finish'; text: string; finish: string }
  /** The provider reported a failure inside the stream; the text received so far is cut off. */
  | { kind: 'failure'; failure: ReplyFailure }

export function readSseLine(provider: string, raw: string): SseLine {
  const line = raw.trim()
  if (!line || line.startsWith(':') || !line.startsWith('data:')) return { kind: 'skip' }
  const payload = line.slice(5).trim()
  if (payload === '[DONE]') return { kind: 'done' }
  let chunk: unknown
  try {
    chunk = JSON.parse(payload)
  } catch {
    return { kind: 'skip' } // keep-alive or a JSON object split across chunks: ignore
  }
  const failure = replyFailure(provider, chunk)
  if (failure) return { kind: 'failure', failure }
  const choice = (chunk as { choices?: { delta?: { content?: unknown }; finish_reason?: unknown }[] } | null)?.choices?.[0]
  const text = contentText(choice?.delta?.content)
  const finish = choice?.finish_reason
  if (typeof finish === 'string' && finish) return { kind: 'finish', text, finish }
  if (text) return { kind: 'text', text }
  const chars = reasoningLength(choice?.delta)
  return chars ? { kind: 'reasoning', chars } : { kind: 'skip' }
}

/** How a streamed reply ended. 'complete': with [DONE] or a finish_reason such as "stop" (a few
 *  servers send no [DONE]); 'truncated': the model stopped at its output limit (finish_reason
 *  "length"), the text is real but its end is missing; 'incomplete': the stream ended with neither,
 *  so the connection or the server broke off in the middle of the answer. */
export type StreamEnd = 'complete' | 'truncated' | 'incomplete'

/**
 * Reads a streamed reply piece by piece, as the network gives it: lines split anywhere, "data:"
 * lines with JSON deltas, ending with "data: [DONE]". It keeps the answer text, the finish_reason
 * and whether [DONE] came, so the end of the stream can tell a finished reply from a cut-off one.
 */
export class SseReader {
  /** The answer text so far. */
  text = ''
  /** The finish_reason of the reply, once a chunk has carried one. */
  finish: string | null = null
  /** "data: [DONE]" has come: nothing after it is read. */
  done = false
  /** Characters of thinking the provider streamed apart from the answer (reasoningLength). */
  reasoningChars = 0
  private buffer = ''

  constructor(private readonly provider: string) {}

  /** Reads decoded text from the stream. Returns the failure the provider reported in it (the text
   *  so far is cut off then, and must not be used), else null. */
  push(piece: string): ReplyFailure | null {
    if (this.done) return null
    this.buffer += piece
    const lines = this.buffer.split('\n')
    this.buffer = lines.pop() ?? '' // the last, possibly partial line waits for the next piece
    return this.readLines(lines)
  }

  /** The stream has ended: reads a last line that had no line break, then says how it ended. */
  end(): { failure: ReplyFailure | null; end: StreamEnd } {
    const rest = this.buffer
    this.buffer = ''
    const failure = rest && !this.done ? this.readLines([rest]) : null
    if (failure) return { failure, end: 'incomplete' }
    if (isCutOff(this.finish)) return { failure: null, end: 'truncated' }
    return { failure: null, end: this.done || this.finish ? 'complete' : 'incomplete' }
  }

  /** The error for an end that is not 'complete'. */
  endError(end: Exclude<StreamEnd, 'complete'>): ReplyFailure {
    return end === 'truncated'
      ? { text: truncatedText(this.provider), detail: `finish_reason=${this.finish}` }
      : { text: incompleteText(this.provider), detail: this.finish ? `finish_reason=${this.finish}` : 'stream ended without [DONE]' }
  }

  private readLines(lines: string[]): ReplyFailure | null {
    for (const raw of lines) {
      const item = readSseLine(this.provider, raw)
      if (item.kind === 'done') {
        this.done = true
        return null
      }
      if (item.kind === 'failure') return item.failure
      if (item.kind === 'reasoning') this.reasoningChars += item.chars
      if (item.kind === 'text' || item.kind === 'finish') this.text += item.text
      if (item.kind === 'finish') this.finish = item.finish
    }
    return null
  }
}
