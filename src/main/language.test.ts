import { describe, it, expect } from 'vitest'
import { detectLanguage } from './language'

// Synthetic sentences, written for these tests.
const RU =
  'Ну вот, мы сегодня обсуждаем план на следующую неделю. Я думаю, что это важно, и мы уже начали, ' +
  'но так ещё не всё понятно. Если они готовы, то мы сделаем это вместе, а вы скажете, когда есть время. ' +
  'Там было много вопросов, да, и только часть уже закрыта.'
const EN =
  'So yeah, we have to look at the plan for next week. I think that it is important and we are not done yet, ' +
  'but there was just a lot to do. Okay, what they want is to be with you in the end, so this is for them.'
const DE =
  'Ja, also wir haben das heute nicht geschafft, aber ich denke, dass es noch geht. Wir müssen mit den ' +
  'Kollegen reden, und die Zahlen sind auch noch nicht da. Wenn sie das haben, dann ist es so weit.'
const PL =
  'No to jest tak, że nie wiem, czy już mamy wszystko. Ale jeszcze trzeba to zrobić, bo tylko wtedy będzie ' +
  'dobrze. Co mi powiesz na to, jak się spotkamy jutro i jak to jeszcze ustalimy?'

describe('detectLanguage', () => {
  it('tells the language of a transcript from its common words', () => {
    expect(detectLanguage(RU)).toBe('ru')
    expect(detectLanguage(EN)).toBe('en')
    expect(detectLanguage(DE)).toBe('de')
    expect(detectLanguage(PL)).toBe('pl')
  })

  it('does not guess from a few words', () => {
    expect(detectLanguage('Ну вот, мы начали.')).toBeNull()
    expect(detectLanguage('')).toBeNull()
  })

  it('does not guess when two scripts are mixed half and half', () => {
    expect(detectLanguage(`${RU} ${EN}`)).toBeNull()
  })

  it('does not guess for a script or words it does not know', () => {
    expect(detectLanguage('我们 今天 讨论 下周 的 计划 '.repeat(10))).toBeNull()
    expect(detectLanguage('Lorem ipsum dolor sit amet consectetur adipiscing elit sed '.repeat(4))).toBeNull()
  })
})
