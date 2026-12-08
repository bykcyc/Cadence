import { describe, it, expect } from 'vitest'
import { ipcErrorText } from './errors'

describe('ipcErrorText', () => {
  it('drops what Electron puts in front of a handler error', () => {
    expect(ipcErrorText(new Error("Error invoking remote method 'title:run': Error: No API key is set."))).toBe(
      'No API key is set.'
    )
    expect(ipcErrorText(new Error("Error invoking remote method 'title:backfill': TypeError: x is not a function"))).toBe(
      'x is not a function'
    )
  })

  it('keeps any other message as it is', () => {
    expect(ipcErrorText(new Error('Plain message'))).toBe('Plain message')
    expect(ipcErrorText('a string')).toBe('a string')
  })
})
