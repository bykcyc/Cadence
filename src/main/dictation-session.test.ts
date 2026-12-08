import { describe, it, expect } from 'vitest'
import {
  asSentence,
  audioVerdict,
  captureLossAction,
  captureUnavailable,
  countdownSeconds,
  groupForLlm,
  joinSegmentTexts,
  mapLimit,
  quitPhase,
  recognizedSoFar,
  sessionCaptionKey,
  wavSeconds,
  withinAutoStopGuard
} from './dictation-session'
import { messages, translate } from '@shared/i18n'

describe('audioVerdict (a late result never lands in a newer session)', () => {
  const current = (segments: number[] = [], accepting = true) => ({
    id: 7,
    accepting,
    hasSegment: (n: number) => segments.includes(n)
  })

  it('accepts a new segment of the running session', () => {
    expect(audioVerdict(current(), { sessionId: 7, segment: 0 })).toBe('accept')
    expect(audioVerdict(current([0]), { sessionId: 7, segment: 1 })).toBe('accept')
  })

  it('drops audio of another (older) session', () => {
    expect(audioVerdict(current(), { sessionId: 6, segment: 0 })).toBe('stale')
  })

  it('drops audio when no session runs, or once the session is producing its result', () => {
    expect(audioVerdict(null, { sessionId: 7, segment: 0 })).toBe('stale')
    expect(audioVerdict(current([], false), { sessionId: 7, segment: 1 })).toBe('stale')
  })

  it('drops a segment that already arrived', () => {
    expect(audioVerdict(current([0]), { sessionId: 7, segment: 0 })).toBe('duplicate')
  })

  it('drops audio without a valid session id or segment (an old recorder build)', () => {
    expect(audioVerdict(current(), undefined)).toBe('stale')
    expect(audioVerdict(current(), null)).toBe('stale')
    expect(audioVerdict(current(), { sessionId: '7', segment: 0 })).toBe('stale')
    expect(audioVerdict(current(), { sessionId: 7 })).toBe('stale')
  })
})

describe('captureUnavailable (a press the capture page cannot take is refused at once)', () => {
  it('lets a press through once the page has registered its capture bridge', () => {
    expect(captureUnavailable({ crashed: false, ready: true })).toBeNull()
  })
  it('refuses a press while the page is still loading (launch, or the reload after a crash)', () => {
    expect(captureUnavailable({ crashed: false, ready: false })).toBe('loading')
  })
  it('refuses a press on a crashed page, also one that was ready before', () => {
    expect(captureUnavailable({ crashed: true, ready: true })).toBe('crashed')
    expect(captureUnavailable({ crashed: true, ready: false })).toBe('crashed')
  })
})

describe('captureLossAction (a crashed or reloaded capture page ends the dictation at once)', () => {
  it('delivers the segments that arrived, the rest counted as lost', () => {
    expect(captureLossAction('recording', true, 2)).toBe('deliver')
    expect(captureLossAction('stopping', true, 1)).toBe('deliver')
  })
  it('is an error when no segment arrived yet (hold mode, or before the first cut)', () => {
    expect(captureLossAction('recording', true, 0)).toBe('fail')
    expect(captureLossAction('stopping', true, 0)).toBe('fail')
  })
  it('leaves a dictation alone once all its audio is in main', () => {
    expect(captureLossAction('finishing', true, 3)).toBe('none')
    expect(captureLossAction('finishing', true, 0)).toBe('none')
  })
  it('leaves a press alone whose capture never started (it shows its own error)', () => {
    expect(captureLossAction('recording', false, 0)).toBe('none')
  })
})

describe('quitPhase (what a quit would cut short)', () => {
  it('names a recording dictation, and one still being finished', () => {
    expect(quitPhase('recording', false, true)).toBe('recording')
    expect(quitPhase('stopping', false, true)).toBe('finishing')
    expect(quitPhase('finishing', false, true)).toBe('finishing')
  })
  it('is null once the text is in the history, or when the capture never started', () => {
    expect(quitPhase('finishing', true, true)).toBeNull()
    expect(quitPhase('recording', false, false)).toBeNull()
  })
})

describe('recognizedSoFar (what a quit keeps of a dictation that could not finish)', () => {
  it('joins the recognized segments in order and counts those without a result', () => {
    const texts = new Map([
      [2, 'third'],
      [0, 'first'],
      [1, ' second ']
    ])
    expect(recognizedSoFar(texts, 3)).toEqual({ text: 'first second third', missing: 1 })
  })
  it('skips a segment still being recognized and an empty result', () => {
    const texts = new Map([
      [0, 'first'],
      [2, ''],
      [3, 'fourth']
    ])
    expect(recognizedSoFar(texts, 3)).toEqual({ text: 'first fourth', missing: 1 })
  })
  it('is empty while nothing is recognized yet', () => {
    expect(recognizedSoFar(new Map(), 0)).toEqual({ text: '', missing: 1 })
  })
})

describe('sessionCaptionKey (the line under the overlay icon)', () => {
  it('says that the default microphone is recorded when the selected one did not open', () => {
    expect(sessionCaptionKey(false, true)).toBe('dictation.capDefaultMic')
  })

  it('puts the loading model first: the dictation waits for it', () => {
    expect(sessionCaptionKey(true, true)).toBe('dictation.modelLoading')
    expect(sessionCaptionKey(true, false)).toBe('dictation.modelLoading')
  })

  it('tells to speak while it records and the model loads: the audio is kept from the press', () => {
    expect(sessionCaptionKey(true, false, true)).toBe('dictation.modelLoadingSpeak')
    expect(sessionCaptionKey(true, true, true)).toBe('dictation.modelLoadingSpeak')
    expect(sessionCaptionKey(false, true, true)).toBe('dictation.capDefaultMic')
    expect(sessionCaptionKey(false, false, true)).toBeNull()
  })

  it('shows nothing for a dictation with the selected mic and a loaded model', () => {
    expect(sessionCaptionKey(false, false)).toBeNull()
  })

  it('uses keys that every language has', () => {
    for (const key of ['dictation.capDefaultMic', 'dictation.modelLoading', 'alert.micFallback']) {
      for (const [lang, dict] of Object.entries(messages)) expect(dict, `${lang} ${key}`).toHaveProperty(key)
    }
  })
})

describe('countdownSeconds', () => {
  const deadline = 300_000
  it('is null before the last 30 s', () => {
    expect(countdownSeconds(deadline, 0, 30_000)).toBeNull()
    expect(countdownSeconds(deadline, 269_999, 30_000)).toBeNull()
  })
  it('counts whole seconds down from 30 to 0', () => {
    expect(countdownSeconds(deadline, 270_000, 30_000)).toBe(30)
    expect(countdownSeconds(deadline, 270_001, 30_000)).toBe(30)
    expect(countdownSeconds(deadline, 290_500, 30_000)).toBe(10)
    expect(countdownSeconds(deadline, 299_100, 30_000)).toBe(1)
    expect(countdownSeconds(deadline, 300_000, 30_000)).toBe(0)
    expect(countdownSeconds(deadline, 305_000, 30_000)).toBe(0)
  })
})

describe('withinAutoStopGuard', () => {
  it('is false when nothing stopped by itself yet', () => {
    expect(withinAutoStopGuard(0, 1_000, 3_000)).toBe(false)
  })
  it('is true for 3 s after an auto-stop, then false', () => {
    expect(withinAutoStopGuard(10_000, 10_000, 3_000)).toBe(true)
    expect(withinAutoStopGuard(10_000, 12_999, 3_000)).toBe(true)
    expect(withinAutoStopGuard(10_000, 13_000, 3_000)).toBe(false)
  })
  it('is false if the clock went backwards', () => {
    expect(withinAutoStopGuard(10_000, 9_000, 3_000)).toBe(false)
  })
})

describe('joinSegmentTexts', () => {
  it('joins the segments in order with one space and skips empty ones', () => {
    expect(joinSegmentTexts(['  first part ', '', 'second part', '   ', 'third'])).toBe(
      'first part second part third'
    )
  })
  it('is empty when nothing was recognized', () => {
    expect(joinSegmentTexts([])).toBe('')
    expect(joinSegmentTexts(['', ' '])).toBe('')
  })
})

describe('groupForLlm (a long dictation goes to the LLM in parts)', () => {
  it('keeps a short dictation as one part, the same text as the join', () => {
    const texts = [' first part ', '', 'second part']
    expect(groupForLlm(texts, 4000)).toEqual([joinSegmentTexts(texts)])
    expect(groupForLlm(['only one'], 4000)).toEqual(['only one'])
  })
  it('groups whole segments in order, up to the limit', () => {
    const a = 'a'.repeat(1500)
    const b = 'b'.repeat(1500)
    const c = 'c'.repeat(1500)
    expect(groupForLlm([a, b, c], 4000)).toEqual([`${a} ${b}`, c])
    expect(groupForLlm([a, b, c], 3001)).toEqual([`${a} ${b}`, c])
    expect(groupForLlm([a, b, c], 3000)).toEqual([a, b, c])
  })
  it('never splits a segment: a long one is a part of its own', () => {
    const long = 'x'.repeat(5000)
    expect(groupForLlm(['short', long, 'tail'], 4000)).toEqual(['short', long, 'tail'])
  })
  it('is empty when nothing was recognized', () => {
    expect(groupForLlm(['', '  '], 4000)).toEqual([])
  })
})

describe('mapLimit', () => {
  it('keeps the order of the items and runs at most `limit` calls at once', async () => {
    let running = 0
    let most = 0
    const out = await mapLimit([30, 5, 20, 1, 10], 2, async (ms, i) => {
      running++
      most = Math.max(most, running)
      await new Promise((r) => setTimeout(r, ms))
      running--
      return `${i}:${ms}`
    })
    expect(out).toEqual(['0:30', '1:5', '2:20', '3:1', '4:10'])
    expect(most).toBe(2)
  })
  it('handles an empty list', async () => {
    expect(await mapLimit([], 3, async (x: number) => x)).toEqual([])
  })
})

describe('asSentence', () => {
  it('adds a full stop when the text has no end punctuation', () => {
    expect(asSentence('Empty response from the model')).toBe('Empty response from the model.')
    expect(asSentence('  trailing space  ')).toBe('trailing space.')
  })
  it('keeps text that already ends a sentence', () => {
    expect(asSentence('Try again.')).toBe('Try again.')
    expect(asSentence('Why?')).toBe('Why?')
    expect(asSentence('请重试。')).toBe('请重试。')
    expect(asSentence('पुनः प्रयास करें।')).toBe('पुनः प्रयास करें।')
  })
  it('uses the full stop of the script', () => {
    expect(asSentence('模型返回了空响应')).toBe('模型返回了空响应。')
    expect(asSentence('モデルの応答が空です')).toBe('モデルの応答が空です。')
    expect(asSentence('खाली जवाब')).toBe('खाली जवाब।')
  })
  it('leaves an empty text empty', () => {
    expect(asSentence('')).toBe('')
  })
})

describe('wavSeconds', () => {
  function wav(rate: number, channels: number, dataBytes: number): ArrayBuffer {
    const buf = new ArrayBuffer(44 + dataBytes)
    const v = new DataView(buf)
    v.setUint16(22, channels, true)
    v.setUint32(24, rate, true)
    return buf
  }
  it('reads the length of a 16-bit PCM WAV', () => {
    expect(wavSeconds(wav(16000, 1, 32000))).toBe(1)
    expect(wavSeconds(wav(16000, 1, 16000 * 2 * 90))).toBe(90)
    expect(wavSeconds(wav(48000, 2, 48000 * 4))).toBe(1)
  })
  it('is 0 for an empty WAV or a broken header', () => {
    expect(wavSeconds(wav(16000, 1, 0))).toBe(0)
    expect(wavSeconds(new ArrayBuffer(10))).toBe(0)
    expect(wavSeconds(wav(0, 1, 100))).toBe(0)
  })
})

describe('the notice when the AI step fails', () => {
  it('reads as one message: the reason, then what happened to the text', () => {
    const reason = translate('en', 'llm.errBalance', { provider: 'DeepSeek', status: 402 })
    const out = translate('en', 'dictation.rawPasted', { reason: asSentence(reason) })
    expect(out).toBe(
      'DeepSeek: insufficient balance (402). Top up the account or choose another provider in Settings → LLM provider. The text was pasted without AI processing.'
    )
    const ru = translate('ru', 'dictation.rawCopied', {
      reason: asSentence(translate('ru', 'llm.errEmpty'))
    })
    expect(ru).toBe('Пустой ответ модели. Текст скопирован в буфер обмена без обработки ИИ.')
  })
})
