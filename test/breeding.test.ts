import { describe, expect, it } from 'vitest'
import { type BreedAction, type BreedMount, breedPairKey, pickBreed } from '@dd/core'

const now = 1_000_000
const mount = (id: number, over: Partial<BreedMount> = {}): BreedMount => ({
  id,
  gameUuid: `u${id}`,
  status: 'feconde',
  keeper: false,
  enclosId: null,
  seenAt: now - 1000,
  ...over
})
const br = (aId: number, bId: number): BreedAction => ({
  aId,
  bId,
  aLabel: '',
  bLabel: '',
  targetGen: 6,
  top: [],
  intended: 'Orchidée',
  score: 1,
  rationale: ''
})

describe('pickBreed', () => {
  it('carries the planner\'s child sex (Animakina) into the pick', () => {
    const out = pickBreed([{ ...br(1, 2), sex: 'M', sexWhy: 'why' }], [mount(1), mount(2)], { now })
    expect(out.pick).toMatchObject({ aId: 1, bId: 2, sex: 'M', sexWhy: 'why' })
  })

  it('takes the first ranked pair the game can do now', () => {
    const out = pickBreed([br(1, 2), br(3, 4)], [mount(1), mount(2), mount(3), mount(4)], { now })
    expect(out.pick).toEqual({ aId: 1, bId: 2, a: 'u1', b: 'u2', intended: 'Orchidée' })
  })

  it('passes over pairs with an unidentified, stale, keeper or non-féconde parent', () => {
    const mounts = [
      mount(1, { gameUuid: null }),
      mount(2),
      mount(3, { seenAt: now - 600_000 }),
      mount(4),
      mount(5, { keeper: true }),
      mount(6),
      mount(7, { status: 'sterile' }),
      mount(8),
      mount(9),
      mount(10)
    ]
    const out = pickBreed([br(1, 2), br(3, 4), br(5, 6), br(7, 8), br(9, 10)], mounts, { now })
    expect(out.pick?.aId).toBe(9)
    expect(out.passed.map((p) => p.why)).toEqual([
      'mount 1 not identified in the game',
      'mount 3 not seen in a recent read',
      'mount 5 is a keeper',
      'mount 7 is not féconde'
    ])
  })

  it('skips pairs that failed in this run', () => {
    const out = pickBreed([br(1, 2), br(3, 4)], [mount(1), mount(2), mount(3), mount(4)], {
      now,
      skip: new Set([breedPairKey(2, 1)])
    })
    expect(out.pick?.aId).toBe(3)
  })

  it('takes parents back to the étable before crossing them', () => {
    const out = pickBreed([br(1, 2)], [mount(1, { enclosId: 3 }), mount(2)], { now })
    expect(out.pick).toBeUndefined()
    expect(out.withdraw).toEqual([1])
  })

  it('says nothing is left when no pair is usable', () => {
    const out = pickBreed([br(1, 2)], [mount(1, { status: 'fertile' }), mount(2)], { now })
    expect(out.pick).toBeUndefined()
    expect(out.withdraw).toBeUndefined()
  })
})
