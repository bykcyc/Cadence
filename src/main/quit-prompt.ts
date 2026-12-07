// The text of the quit confirmation in index.ts, as i18n keys (no Electron imports, so it is
// unit-tested).

/** A quit while a meeting is being recorded or saved, a dictation is recording or being finished
 *  (recognized, processed, pasted), or both: what the dialog says. The meeting comes first in the
 *  title (the bigger loss). The detail says what is kept of each: the audio of the recording, the
 *  recognized text of the dictation (which has no audio that a later start could finish). */
export function quitPromptKeys(
  recorder: 'recording' | 'saving' | null,
  dictation: 'recording' | 'finishing' | null
): { button: string; title: string; detail: string[] } {
  return {
    button: recorder === 'recording' || dictation === 'recording' ? 'quit.stopAndQuit' : 'tray.quit',
    title:
      recorder === 'recording'
        ? 'quit.recordingTitle'
        : recorder === 'saving'
          ? 'quit.savingTitle'
          : 'quit.dictationTitle',
    detail: [recorder ? 'quit.detail' : '', dictation ? 'quit.dictationDetail' : ''].filter(Boolean)
  }
}
