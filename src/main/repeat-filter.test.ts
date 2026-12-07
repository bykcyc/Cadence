import { describe, it, expect } from 'vitest'
import { RepeatFilter } from './repeat-filter'

describe('RepeatFilter', () => {
  it('drops exact repeats inside the window and reports them on the next pass', () => {
    const f = new RepeatFilter(10_000, 100)
    expect(f.check('boom', 0)).toEqual({ repeats: 0, rateDropped: 0 })
    expect(f.check('boom', 1_000)).toBeNull()
    expect(f.check('boom', 9_999)).toBeNull()
    expect(f.check('other', 5_000)).toEqual({ repeats: 0, rateDropped: 0 })
    expect(f.check('boom', 10_000)).toEqual({ repeats: 2, rateDropped: 0 })
    expect(f.check('boom', 12_000)).toBeNull()
  })

  it('caps how many lines pass per window and reports the drops', () => {
    const f = new RepeatFilter(10_000, 2)
    expect(f.check('a', 0)).not.toBeNull()
    expect(f.check('b', 1)).not.toBeNull()
    expect(f.check('c', 2)).toBeNull()
    expect(f.check('d', 3)).toBeNull()
    expect(f.check('e', 10_000)).toEqual({ repeats: 0, rateDropped: 2 })
  })

  it('backs off a text that keeps repeating, and starts over once it stayed away', () => {
    const f = new RepeatFilter(10_000, 100, 500, 3_600_000)
    const passed: number[] = []
    // the same error 10 times a second for 3 hours
    for (let t = 0; t < 3 * 3_600_000; t += 100) if (f.check('boom', t)) passed.push(t)
    expect(passed.slice(0, 5)).toEqual([0, 10_000, 30_000, 70_000, 150_000])
    expect(passed).toHaveLength(11)
    expect(passed.filter((t) => t >= 2 * 3_600_000)).toEqual([8_710_000]) // one line in the 3rd hour
    // not seen for an hour: it passes at once and is back to the 10 s window
    const back = 4 * 3_600_000
    expect(f.check('boom', back)).toEqual({ repeats: 20_899, rateDropped: 0 })
    expect(f.check('boom', back + 5_000)).toBeNull()
    expect(f.check('boom', back + 10_000)).toEqual({ repeats: 1, rateDropped: 0 })
  })

  it('stays bounded with many distinct lines', () => {
    const f = new RepeatFilter(10, 1_000_000, 50)
    for (let i = 0; i < 1_000; i++) expect(f.check(`line ${i}`, i * 20)).not.toBeNull()
    // a line seen long ago may pass again
    expect(f.check('line 0', 100_000)).not.toBeNull()
  })
})
