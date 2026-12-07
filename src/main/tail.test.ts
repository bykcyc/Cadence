import { describe, it, expect } from 'vitest'
import { OutputTail, cleanOutputLine, joinTail } from './tail'

describe('cleanOutputLine', () => {
  it('strips NULs from UTF-16 output and ANSI color escapes', () => {
    const utf16 = 'W\u0000a\u0000r\u0000n\u0000'
    expect(cleanOutputLine(utf16)).toBe('Warn')
    expect(cleanOutputLine('\x1b[1;31m2026 [E:onnxruntime] CUDA failed\x1b[m')).toBe(
      '2026 [E:onnxruntime] CUDA failed'
    )
  })

  it('keeps only the last visible state of a line redrawn with \\r', () => {
    expect(cleanOutputLine('Downloading 10%\rDownloading 55%\rDownloading 100%\r')).toBe(
      'Downloading 100%'
    )
  })

  it('removes other control chars, trims and caps the length', () => {
    expect(cleanOutputLine('  a\tb\x07c  ')).toBe('a bc')
    const long = cleanOutputLine('x'.repeat(500), 300)
    expect(long.length).toBe(300)
    expect(long.endsWith('…')).toBe(true)
  })
})

describe('OutputTail', () => {
  it('keeps only the last maxLines lines', () => {
    const t = new OutputTail({ maxLines: 3 })
    t.write('1\n2\n3\n4\n5\n')
    expect(t.last()).toEqual(['3', '4', '5'])
    expect(t.last(2)).toEqual(['4', '5'])
    expect(t.last(0)).toEqual([])
  })

  it('joins lines split across chunks, separately per stream', () => {
    const t = new OutputTail()
    expect(t.write('[onnx-worker] model lo', 'out')).toEqual([])
    expect(t.write('Traceback (most', 'err')).toEqual([])
    expect(t.write('aded, device=cuda\r\nnext', 'out')).toEqual([
      '[onnx-worker] model loaded, device=cuda'
    ])
    expect(t.write(' recent call last):\n', 'err')).toEqual(['Traceback (most recent call last):'])
    expect(t.end()).toEqual(['next'])
    expect(t.last()).toEqual([
      '[onnx-worker] model loaded, device=cuda',
      'Traceback (most recent call last):',
      'next'
    ])
  })

  it('skips empty lines and returns what it added', () => {
    const t = new OutputTail()
    expect(t.write('\n\n  \nok\n')).toEqual(['ok'])
    expect(t.size).toBe(1)
  })

  it('collapses consecutive progress lines into the latest one', () => {
    const t = new OutputTail({ collapse: /^\[transcribe\] chunk \d+\/\d+$/g })
    t.write('[onnx-worker] starting\n')
    for (let i = 1; i <= 30; i++) t.write(`[transcribe] chunk ${i}/37\n`)
    t.write('WARNING:root:transcribe chunk 31/37 failed: out of memory\n')
    for (let i = 31; i <= 37; i++) t.write(`[transcribe] chunk ${i}/37\n`)
    expect(t.last()).toEqual([
      '[onnx-worker] starting',
      '[transcribe] chunk 30/37',
      'WARNING:root:transcribe chunk 31/37 failed: out of memory',
      '[transcribe] chunk 37/37'
    ])
  })

  it('cuts a huge unterminated line instead of buffering it forever', () => {
    const t = new OutputTail({ maxLineLength: 50 })
    t.write('y'.repeat(10_000))
    expect(t.size).toBe(1)
    expect(t.last()[0].length).toBe(50)
  })

  it('push() adds a complete line', () => {
    const t = new OutputTail({ maxLines: 2 })
    t.push('a')
    t.push('')
    t.push('b')
    t.push('c')
    expect(t.last()).toEqual(['b', 'c'])
  })
})

describe('joinTail', () => {
  it('joins with " | "', () => {
    expect(joinTail(['a', 'b', 'c'])).toBe('a | b | c')
    expect(joinTail([])).toBe('')
  })

  it('keeps the most recent lines that fit in maxChars', () => {
    expect(joinTail(['first line', 'second', 'third'], 16)).toBe('second | third')
    const one = joinTail(['z'.repeat(40)], 10)
    expect(one.length).toBe(10)
    expect(one.endsWith('…')).toBe(true)
  })
})
