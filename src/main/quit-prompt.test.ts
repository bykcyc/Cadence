import { describe, it, expect } from 'vitest'
import { quitPromptKeys } from './quit-prompt'
import { messages } from '@shared/i18n'

describe('quitPromptKeys (the quit confirmation)', () => {
  it('keeps the meeting texts when only a recording runs or is saved', () => {
    expect(quitPromptKeys('recording', null)).toEqual({
      button: 'quit.stopAndQuit',
      title: 'quit.recordingTitle',
      detail: ['quit.detail']
    })
    expect(quitPromptKeys('saving', null)).toEqual({
      button: 'tray.quit',
      title: 'quit.savingTitle',
      detail: ['quit.detail']
    })
  })
  it('asks about a dictation without promising that its audio is kept', () => {
    expect(quitPromptKeys(null, 'recording')).toEqual({
      button: 'quit.stopAndQuit',
      title: 'quit.dictationTitle',
      detail: ['quit.dictationDetail']
    })
    expect(quitPromptKeys(null, 'finishing')).toEqual({
      button: 'tray.quit',
      title: 'quit.dictationTitle',
      detail: ['quit.dictationDetail']
    })
  })
  it('names both when a dictation runs during a recording', () => {
    expect(quitPromptKeys('saving', 'recording')).toEqual({
      button: 'quit.stopAndQuit',
      title: 'quit.savingTitle',
      detail: ['quit.detail', 'quit.dictationDetail']
    })
    expect(quitPromptKeys('recording', 'finishing').detail).toEqual(['quit.detail', 'quit.dictationDetail'])
  })
  it('uses only keys every language has', () => {
    const cases = [
      quitPromptKeys('recording', 'recording'),
      quitPromptKeys('saving', null),
      quitPromptKeys(null, 'finishing')
    ]
    for (const c of cases) {
      for (const key of [c.button, c.title, ...c.detail]) {
        for (const [code, dict] of Object.entries(messages)) {
          expect(dict[key], `${code}.${key}`).toBeTruthy()
        }
      }
    }
  })
})
