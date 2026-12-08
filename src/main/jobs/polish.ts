import { buildPolishSystem } from '@shared/dictation'
import { getSettings } from '../settings'
import { chatComplete } from '../providers/chat'

/** Polish and translate ask a model on the user's own server not to think first: a dictation waits
 *  for the answer. The cloud models answer directly. */
const OPTS = { temperature: 0.2, noReasoning: true } as const

/** Run the dictation transcript through the DeepSeek "editor" prompt.
 *  The instructions go in a cached system message and only the transcript in the user
 *  message, so the provider can reuse the cached prefix → faster on repeat use.
 *  No max_tokens cap — some models spend tokens on internal reasoning and would otherwise
 *  return empty content if the cap is hit before the final answer. */
export async function runPolish(text: string): Promise<string> {
  return chatComplete(text, { system: buildPolishSystem(getSettings().dictationPolishPrompt), ...OPTS })
}

/** Polish (per the editor prompt) AND translate the result into `lang` (English name). */
export async function runPolishTranslate(text: string, lang: string): Promise<string> {
  const system = buildPolishSystem(getSettings().dictationPolishPrompt, lang || 'English')
  return chatComplete(text, { system, ...OPTS })
}
