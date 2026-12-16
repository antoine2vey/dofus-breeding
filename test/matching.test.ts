import { maxWeightMatching } from '@dd/core'
import { describe, expect, it } from 'vitest'

describe('maxWeightMatching', () => {
  it('beats best-first: gives up the single best pair when two good pairs are worth more', () => {
    // Best-first takes 0–0 (10) and leaves row 1 alone; the matching takes 0–1 + 1–0 (9 + 8).
    const m = maxWeightMatching(2, 2, [
      { i: 0, j: 0, w: 10 },
      { i: 0, j: 1, w: 9 },
      { i: 1, j: 0, w: 8 }
    ])
    expect([...m.entries()].sort()).toEqual([
      [0, 1],
      [1, 0]
    ])
  })

  it('leaves rows without an edge unmatched, and handles uneven sides', () => {
    expect([...maxWeightMatching(3, 1, [{ i: 2, j: 0, w: 1 }]).entries()]).toEqual([[2, 0]])
    expect(maxWeightMatching(0, 4, []).size).toBe(0)
  })
})
