import { buildPolishSystem } from '@shared/dictation'
import { getSettings } from '../settings'
import { chatComplete } from '../providers/chat'

/** Run the dictation transcript through the DeepSeek "editor" prompt.
 *  The instructions go in a cached system message and only the transcript in the user
 *  message, so the provider can reuse the cached prefix → faster on repeat use.
 *  No max_tokens cap — some models spend tokens on internal reasoning and would otherwise
 *  return empty content if the cap is hit before the final answer. */
export async function runPolish(text: string): Promise<string> {
  return chatComplete(text, { system: buildPolishSystem(getSettings().dictationPolishPrompt), temperature: 0.2 })
}

/** Polish (per the editor prompt) AND translate the result into `lang` (English name). */
export async function runPolishTranslate(text: string, lang: string): Promise<string> {
  const system = buildPolishSystem(getSettings().dictationPolishPrompt, lang || 'English')
  return chatComplete(text, { system, temperature: 0.2 })
}
