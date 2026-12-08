import type { AppSettings, NotesProvider, PublicSettings } from './types'

/** A secret (API key, token) as it is sent: printable ASCII only, which every key is. A key pasted
 *  from a web page often carries a stray space, line break or invisible character: the provider
 *  rejects it (401), and Node refuses the request header with an error that quotes the whole header,
 *  key included, which would end up in main.log. */
export function cleanSecret(v: unknown): string {
  return typeof v === 'string' ? v.replace(/[^\x21-\x7E]/g, '') : ''
}

/** The API key for the currently-selected LLM provider (per-provider storage), cleaned (cleanSecret);
 *  null when none is set. */
export function currentApiKey(s: AppSettings): string | null {
  const key = cleanSecret(s.notesApiKeys?.[s.notesProvider])
  return key ? key : null
}

/** Whether the currently-selected LLM provider has an API key (the window knows only that). */
export function hasApiKey(s: Pick<PublicSettings, 'notesProvider' | 'notesApiKeyTails'>): boolean {
  return s.notesApiKeyTails?.[s.notesProvider] !== undefined
}

/** Sensible default model per provider (OpenRouter has none — the user fetches & picks). */
export const DEFAULT_MODELS: Record<NotesProvider, string> = {
  deepseek: 'deepseek-flash',
  openrouter: '',
  mistral: 'mistral-large-latest'
}

/** The model for the currently-selected provider (per-provider storage, with a sensible default). */
export function currentModel(s: Pick<AppSettings, 'notesProvider' | 'notesModels'>): string {
  return s.notesModels?.[s.notesProvider] ?? DEFAULT_MODELS[s.notesProvider] ?? ''
}

/** The notes prompt with its {{transcript}}, {{date}}, {{title}} and {{participants}} filled in, in
 *  one pass: a transcript or title that holds "{{title}}" or "$&" is put in as it is (a replace with
 *  a string would expand "$&" and "$'", and a second pass would fill a placeholder inside the
 *  transcript). */
export function fillNotesPrompt(
  template: string,
  values: { transcript: string; date: string; title: string; participants: string }
): string {
  return template.replace(
    /\{\{(transcript|date|title|participants)\}\}/g,
    (_, key: keyof typeof values) => values[key]
  )
}

export const DEFAULT_NOTES_PROMPT = `You are an assistant that writes clear, well-structured notes for a work meeting.

Based on the transcript below, prepare:
1. **Summary** — 2–3 sentences on the gist of the meeting.
2. **Key topics and decisions** — a bulleted list.
3. **Action items** — who / what / due date (if mentioned).
4. **Open questions** — what was left unresolved.

Be concise and to the point. Do not invent facts that are not in the transcript.
Write the notes in the same language as the transcript (Russian transcript → Russian notes, English → English, etc.).

Date: {{date}}
Meeting title: {{title}}

Transcript:
{{transcript}}`
