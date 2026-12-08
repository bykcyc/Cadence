import { describe, it, expect } from 'vitest'
import type { AppSettings } from '@shared/types'
import { isValidPort, sanitizeSettingsPatch, secretPatch, secretTail, toPublicSettings } from './settings-public'

// Synthetic values only: none of them is a real key.
const KEY_A = 'sk-test-0000000000000000AAAA'
const KEY_B = 'sk-or-test-00000000000000BBBB'
const HF = 'hf_test_000000000000000000HFHF'

function settings(over: Partial<AppSettings> = {}): AppSettings {
  return {
    notesProvider: 'openrouter',
    notesApiKey: KEY_A,
    notesApiKeys: { deepseek: KEY_A, openrouter: KEY_B },
    hfToken: HF,
    localApiPort: 8765,
    autoTitles: false,
    ...over
  } as AppSettings
}

describe('secretTail', () => {
  it('gives the last 4 characters of a long secret, nothing of a short one', () => {
    expect(secretTail(KEY_A)).toBe('AAAA')
    expect(secretTail(`  ${KEY_B}\n`)).toBe('BBBB')
    expect(secretTail('short-key')).toBe('')
  })

  it('is null when no secret is set', () => {
    for (const v of [undefined, null, '', '   ', 42]) expect(secretTail(v)).toBeNull()
  })
})

describe('toPublicSettings', () => {
  it('sends no secret to the window, only which ones are set', () => {
    const pub = toPublicSettings(settings())
    const text = JSON.stringify(pub)
    for (const secret of [KEY_A, KEY_B, HF]) expect(text).not.toContain(secret)
    expect('notesApiKey' in pub).toBe(false)
    expect('notesApiKeys' in pub).toBe(false)
    expect('hfToken' in pub).toBe(false)
    expect(pub.notesApiKeyTails).toEqual({ deepseek: 'AAAA', openrouter: 'BBBB' })
    expect(pub.hfTokenTail).toBe('HFHF')
    expect(pub.localApiPort).toBe(8765)
  })

  it('says null for a token that is not set', () => {
    const pub = toPublicSettings(settings({ hfToken: null, notesApiKeys: {} }))
    expect(pub.hfTokenTail).toBeNull()
    expect(pub.notesApiKeyTails).toEqual({})
  })
})

describe('isValidPort', () => {
  it('takes 1024-65535 only', () => {
    for (const p of [1024, 8765, 65535]) expect(isValidPort(p)).toBe(true)
    for (const p of [0, 80, 1023, 65536, 8765.5, Number.NaN, '8765', null]) expect(isValidPort(p)).toBe(false)
  })
})

describe('sanitizeSettingsPatch', () => {
  /** Settings as the store has them: every key the window may send exists. */
  function current(): AppSettings {
    return settings({
      recordsDir: 'C:/Records',
      mlPythonPath: null,
      theme: 'system',
      micDeviceId: null,
      outputDeviceId: 'speakers-1',
      overlayOpacity: 0.9,
      dictateHotkey: { keys: [29, 57], mode: 'hold', label: 'Ctrl + Space' },
      notesModels: { openrouter: 'test/model' },
      asrIdleUnloadMin: 0,
      asrModel: 'parakeet-v3',
      asrChunking: 'fixed',
      asrQuant: 'fp32',
      diarEngine: 'pyannote-3.1'
    })
  }

  it('takes only the known experimental speech and speaker engines', () => {
    const ok = { asrModel: 'gigaam-v3-e2e', asrChunking: 'vad', asrQuant: 'int8', diarEngine: 'nemotron' }
    expect(sanitizeSettingsPatch(ok, current()).patch).toEqual(ok)
    const bad = { asrModel: 'whisper', asrChunking: 'blind', asrQuant: 'fp16', diarEngine: 'pyannote-4' }
    expect(sanitizeSettingsPatch(bad, current()).dropped.sort()).toEqual(['asrChunking', 'asrModel', 'asrQuant', 'diarEngine'])
  })

  it('takes only the offered idle times for the speech model', () => {
    for (const ok of [0, 10, 15, 30]) {
      expect(sanitizeSettingsPatch({ asrIdleUnloadMin: ok }, current()).patch).toEqual({ asrIdleUnloadMin: ok })
    }
    for (const bad of [5, -1, 1e9, '10', null]) {
      expect(sanitizeSettingsPatch({ asrIdleUnloadMin: bad }, current()).dropped).toEqual(['asrIdleUnloadMin'])
    }
  })

  it('drops secrets and a bad port, keeps the rest', () => {
    const { patch, dropped } = sanitizeSettingsPatch(
      {
        autoTitles: true,
        notesApiKeys: { deepseek: 'x' },
        notesApiKey: 'x',
        hfToken: 'x',
        localApiPort: 80
      },
      current()
    )
    expect(patch).toEqual({ autoTitles: true })
    expect(dropped.sort()).toEqual(['hfToken', 'localApiPort', 'notesApiKey', 'notesApiKeys'])
    expect(sanitizeSettingsPatch({ localApiPort: 9000 }, current()).patch).toEqual({ localApiPort: 9000 })
  })

  it('never takes a key with a dot: the store would read it as a path into the secrets', () => {
    const { patch, dropped } = sanitizeSettingsPatch(
      { 'notesApiKeys.deepseek': 'x', 'dictateHotkey.label': 'x', theme: 'dark' },
      current()
    )
    expect(patch).toEqual({ theme: 'dark' })
    expect(dropped.sort()).toEqual(['dictateHotkey.label', 'notesApiKeys.deepseek'])
  })

  it('leaves the records folder and the Python path to the main process', () => {
    const { patch, dropped } = sanitizeSettingsPatch(
      { recordsDir: 'C:/Elsewhere', mlPythonPath: 'C:/evil.exe' },
      current()
    )
    expect(patch).toEqual({})
    expect(dropped.sort()).toEqual(['mlPythonPath', 'recordsDir'])
  })

  it('takes only settings that exist, each with a value of its kind', () => {
    const { patch, dropped } = sanitizeSettingsPatch(
      {
        noSuchSetting: true,
        autoTitles: 'yes',
        overlayOpacity: Number.NaN,
        theme: 'neon',
        notesProvider: 'other',
        notesModels: ['x'],
        dictateHotkey: { keys: 'x', mode: 'hold', label: 'x' },
        micDeviceId: 'mic-2',
        outputDeviceId: null
      },
      current()
    )
    expect(patch).toEqual({ micDeviceId: 'mic-2', outputDeviceId: null })
    expect(dropped.sort()).toEqual(
      ['autoTitles', 'dictateHotkey', 'noSuchSetting', 'notesModels', 'notesProvider', 'overlayOpacity', 'theme'].sort()
    )
    expect(
      sanitizeSettingsPatch(
        {
          dictateHotkey: { keys: [29, 30], mode: 'toggle', label: 'Ctrl + A' },
          notesModels: { openrouter: 'other/model' },
          overlayOpacity: 0.5
        },
        current()
      ).dropped
    ).toEqual([])
  })

  it('takes nothing from what is not an object', () => {
    for (const v of [null, undefined, 'x', 5, ['autoTitles']]) {
      expect(sanitizeSettingsPatch(v, current()).patch).toEqual({})
    }
  })
})

describe('secretPatch', () => {
  it('sets one provider’s key, trimmed, and keeps the others', () => {
    expect(secretPatch(settings(), { kind: 'apiKey', provider: 'mistral', value: '  new-key-value-0000\n' })).toEqual({
      notesApiKeys: { deepseek: KEY_A, openrouter: KEY_B, mistral: 'new-key-value-0000' }
    })
  })

  it('removes a key for an empty value', () => {
    expect(secretPatch(settings(), { kind: 'apiKey', provider: 'openrouter', value: '  ' })).toEqual({
      notesApiKeys: { deepseek: KEY_A }
    })
  })

  it('drops the invisible characters a pasted key can carry', () => {
    expect(
      secretPatch(settings(), { kind: 'apiKey', provider: 'mistral', value: '\u200bnew-key\u00a0value-0000\r\n' })
    ).toEqual({
      notesApiKeys: { deepseek: KEY_A, openrouter: KEY_B, mistral: 'new-keyvalue-0000' }
    })
  })

  it('sets and removes the Hugging Face token', () => {
    expect(secretPatch(settings(), { kind: 'hfToken', value: ' hf_new ' })).toEqual({ hfToken: 'hf_new' })
    expect(secretPatch(settings(), { kind: 'hfToken', value: '' })).toEqual({ hfToken: null })
  })

  it('refuses what is not a request it knows', () => {
    for (const u of [
      null,
      'x',
      { kind: 'apiKey', provider: 'other', value: 'x' },
      { kind: 'apiKey', provider: 'deepseek', value: 5 },
      { kind: 'password', value: 'x' }
    ]) {
      expect(secretPatch(settings(), u)).toBeNull()
    }
  })
})

describe('the custom OpenAI-compatible provider', () => {
  it('is a provider the window may choose, with an optional key stored like the others', () => {
    expect(sanitizeSettingsPatch({ notesProvider: 'custom' }, settings()).patch).toEqual({ notesProvider: 'custom' })
    const patch = secretPatch(settings(), { kind: 'apiKey', provider: 'custom', value: ' local-test-key-00000000FFFF ' })
    expect(patch).toEqual({ notesApiKeys: { deepseek: KEY_A, openrouter: KEY_B, custom: 'local-test-key-00000000FFFF' } })
    const pub = toPublicSettings(settings({ notesApiKeys: { custom: 'local-test-key-00000000FFFF' } }))
    expect(pub.notesApiKeyTails).toEqual({ custom: 'FFFF' })
    expect(JSON.stringify(pub)).not.toContain('local-test-key')
  })
  it('takes a server address and a context within its range only', () => {
    const now = settings({ customLlmUrl: '', customLlmContext: 4096 })
    expect(sanitizeSettingsPatch({ customLlmUrl: 'http://localhost:11434/v1', customLlmContext: 32768 }, now).patch).toEqual({
      customLlmUrl: 'http://localhost:11434/v1',
      customLlmContext: 32768
    })
    for (const bad of [512, 4096.5, -1, '8192', 3_000_000]) {
      expect(sanitizeSettingsPatch({ customLlmContext: bad }, now).dropped, String(bad)).toEqual(['customLlmContext'])
    }
    expect(sanitizeSettingsPatch({ customLlmUrl: 'x'.repeat(2001) }, now).dropped).toEqual(['customLlmUrl'])
  })
})
