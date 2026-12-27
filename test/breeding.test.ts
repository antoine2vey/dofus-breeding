import {
  type BreedAction,
  type BreedMount,
  breedPairKey,
  countBreeds,
  pickBreed,
  wrongSex
} from '@dd/core'
import { describe, expect, it } from 'vitest'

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

describe('wrongSex', () => {
  it('compares the child with the sex chosen, only when an Animakina chose it', () => {
    const makina = [{ optimakina: 'none' }, { makina: 11, sex: 'F' }]
    expect(wrongSex({ asked: 'F', makina, sexes: ['M'] })).toEqual({ asked: 'F', got: 'M' })
    expect(wrongSex({ asked: 'F', makina, sexes: ['F'] })).toBeUndefined()
    expect(
      wrongSex({ asked: 'F', makina: { makina: 'none in the inventory' }, sexes: ['M'] })
    ).toBeUndefined()
  })
})

it('countBreeds: those the game could make, each mount once, one still in an enclos included', () => {
  const mounts = [
    mount(1),
    mount(2),
    mount(3),
    mount(4, { enclosId: 9 }),
    mount(5),
    mount(6, { status: 'sterile' })
  ]
  expect(countBreeds([br(1, 2), br(2, 3), br(3, 4), br(5, 6)], mounts, { now })).toBe(2)
  expect(
    countBreeds([br(1, 2), br(3, 4)], mounts, { now, skip: new Set([breedPairKey(1, 2)]) })
  ).toBe(1)
})

describe('pickBreed', () => {
  it("carries the planner's child sex (Animakina) into the pick", () => {
    const out = pickBreed([{ ...br(1, 2), sex: 'M', sexWhy: 'why' }], [mount(1), mount(2)], { now })
    expect(out.pick).toMatchObject({ aId: 1, bId: 2, sex: 'M', sexWhy: 'why' })
  })

  it('takes the first ranked pair the game can do now', () => {
    const out = pickBreed([br(1, 2), br(3, 4)], [mount(1), mount(2), mount(3), mount(4)], { now })
    expect(out.pick).toEqual({
      aId: 1,
      bId: 2,
      a: 'u1',
      b: 'u2',
      intended: 'Orchidée',
      targetGen: 6
    })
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
      'monture 1 non identifiée dans le jeu',
      'monture 3 pas vue récemment',
      'monture 5 à garder',
      'monture 7 pas féconde'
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
