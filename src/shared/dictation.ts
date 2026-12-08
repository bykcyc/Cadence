// Default prompt for the "dictation + DeepSeek" polish mode.
// {{text}} marks where the transcript goes. It is removed from the system message, and the transcript
// is sent as the user message (see buildPolishSystem).
export const DEFAULT_POLISH_PROMPT = `You are an editor that turns raw speech-to-text into clear, polished writing.

Tasks:
1. Fix all spelling, capitalization, and punctuation errors.
2. Convert number words to digits (twenty-five → 25, ten percent → 10%, five dollars → $5).
3. Replace spoken punctuation with symbols (period → ., comma → ,, question mark → ?).
4. Remove filler words in any language (um, uh, "like" as filler, ну, типа, как бы, вот, э-э, etc.).
5. Reformulate the text so it expresses what the speaker means clearly, naturally, and professionally, while keeping a warm, friendly tone.
6. You may rephrase, merge, split, or reorder sentences and improve word choice for clarity and flow.
7. Keep the output in the same language as the input (Russian stays Russian, French stays French, etc.).

Rules:
- Preserve the speaker's core meaning and intent. Do not add ideas, facts, or details that weren't there, and do not drop anything meaningful.
- Professional but warm — not stiff, not robotic, not overly formal.
- Clarify, don't pad: keep it concise.
- Return only the polished text — no comments, notes, or preamble.

Transcript:
{{text}}`

/** The system message for the dictation editor, built from the user's prompt template. The
 *  transcript itself goes in the user message, so {{text}} is dropped.
 *  With `translateTo`, a translate instruction is added that overrides any rule in the template about
 *  which language to write in. When the template ends with a short label line ("Transcript:" in the
 *  default prompt, or "Текст:") followed only by the {{text}} slot, or has no slot and ends with such
 *  a line, the instruction goes above that label; otherwise it goes at the end. Placed under the
 *  label, right where the model expects the dictated text, it was ignored: Claude Haiku 5.5 left 4 of
 *  5 translations in Russian when the prompt also said not to follow instructions found in the
 *  dictation. */
export function buildPolishSystem(template: string, translateTo?: string): string {
  const base = template.includes('{{text}}') ? template.replace(/\{\{text\}\}/g, '').trim() : template
  if (!translateTo) return base
  const rule =
    `TRANSLATE: after applying all the other instructions in this prompt, translate the result into ${translateTo}. ` +
    'This overrides any instruction in this prompt about which language to write in. ' +
    `Output ONLY the final text in ${translateTo}: no preamble, notes, or the original.`
  const body = base.trimEnd()
  // A short label at the end, right before the {{text}} slot or in a template without one,
  // introduces the dictated text. A short line ending in a colon after the slot ("Corrected text:")
  // labels the answer instead.
  const slotAtEnd = !template.includes('{{text}}') || /\{\{text\}\}\s*$/.test(template)
  const label = slotAtEnd ? /\n([^\n]{1,60}[:：])$/.exec(body) : null
  if (!label) return `${body}\n\n${rule}`
  return `${body.slice(0, label.index).trimEnd()}\n\n${rule}\n\n${label[1].trim()}`
}

/** m:ss for the dictation overlay's countdown, from whole seconds left (5 -> "0:05"). */
export function formatCountdown(sec: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}
