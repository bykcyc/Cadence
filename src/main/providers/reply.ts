// Reading an OpenAI-style chat reply without side effects, so it is unit-tested: the text of a
// message or a streamed delta, and one line of a streamed reply ("data: {json}" lines, ending with
// "data: [DONE]"). chat.ts and jobs/notes.ts do the I/O around it.
import { replyFailure, type ReplyFailure } from './llm-errors'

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

export type SseLine =
  /** A blank line, a comment such as OpenRouter's ": OPENROUTER PROCESSING" keep-alive, a line that
   *  is not JSON, or a chunk without answer text (the first one often carries only the role; a
   *  reasoning model's thinking chunks carry no answer text either). */
  | { kind: 'skip' }
  /** "data: [DONE]": the reply is complete. */
  | { kind: 'done' }
  | { kind: 'text'; text: string }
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
  const text = contentText((chunk as { choices?: { delta?: { content?: unknown } }[] } | null)?.choices?.[0]?.delta?.content)
  return text ? { kind: 'text', text } : { kind: 'skip' }
}
