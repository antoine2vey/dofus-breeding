import { describe, expect, it } from 'vitest'
import { acrossAllowed, cloneSurvivor } from '../packages/core/src/cloning.js'
import { type ReserveMount, reservePlan } from '../packages/core/src/reserve.js'
import { colorsOf } from '../packages/core/src/species.js'

let id = 0
const some = (
  n: number,
  color: string,
  sex: 'M' | 'F',
  over: Partial<ReserveMount> = {}
): ReserveMount[] =>
  Array.from({ length: n }, () => ({
    id: ++id,
    color,
    sex,
    status: 'feconde' as const,
    keeper: false,
    grandparents: [],
    enclosId: null,
    ...over
  }))
const all = colorsOf('muldo').map((c) => c.name)
const plan = (
  mounts: ReadonlyArray<ReserveMount>,
  missing: ReadonlyArray<string>,
  more: Partial<Parameters<typeof reservePlan>[1]> = {}
) =>
  reservePlan('muldo', {
    mounts,
    obtained: new Set(all.filter((c) => !missing.includes(c))),
    targetGen: 10,
    level: 39,
    room: 10,
    ...more
  })
const coloursOf = (ms: ReadonlyArray<ReserveMount>, ids: ReadonlyArray<number>) =>
  ids.map((i) => ms.find((m) => m.id === i)!.color)

describe('reservePlan: crosses', () => {
  it('crosses the parents of the missing colour, for that colour, each mount once', () => {
    const ms = [...some(6, 'Doré', 'M'), ...some(6, 'Indigo', 'F'), ...some(6, 'Pourpre', 'F')]
    const { breed } = plan(ms, ['Doré et Indigo'])
    expect(breed[0]!.intended).toBe('Doré et Indigo')
    expect(coloursOf(ms, [breed[0]!.aId, breed[0]!.bId])).toEqual(['Doré', 'Indigo'])
    const used = breed.flatMap((b) => [b.aId, b.bId])
    expect(new Set(used).size).toBe(used.length)
  })

  it('never uses a keeper nor a mount that is not féconde', () => {
    const ms = [
      ...some(2, 'Doré', 'M', { keeper: true }),
      ...some(2, 'Doré', 'M', { status: 'fertile' }),
      ...some(2, 'Indigo', 'F')
    ]
    expect(plan(ms, ['Doré et Indigo']).breed).toEqual([])
  })

  it('goes first for the missing colour whose parent is about to die out', () => {
    const ms = [...some(8, 'Ambre', 'M'), ...some(8, 'Indigo', 'F'), ...some(1, 'Doré', 'F')]
    const missing = ['Ambre et Doré', 'Ambre et Indigo']
    expect(plan(ms, missing).breed[0]!.intended).toBe('Ambre et Doré')
  })

  it('turns to another missing colour once crosses already aim at the first', () => {
    const ms = [...some(8, 'Doré', 'M'), ...some(8, 'Indigo', 'F'), ...some(8, 'Pourpre', 'F')]
    const missing = ['Doré et Indigo', 'Doré et Pourpre']
    const first = plan(ms, missing).breed[0]!.intended
    const next = plan(ms, missing, { aimed: [first, first] }).breed[0]!.intended
    expect([first, next].sort()).toEqual(missing)
  })
})

describe('reservePlan: raising', () => {
  it('raises fertile mounts of the étable only, no more than there is room for', () => {
    const ms = [
      ...some(8, 'Doré', 'M', { status: 'fertile' }),
      ...some(8, 'Indigo', 'F', { status: 'fertile' }),
      ...some(2, 'Indigo', 'F', { status: 'fertile', enclosId: 3 }),
      ...some(2, 'Doré', 'M', { status: 'sterile' })
    ]
    const { raise } = plan(ms, ['Doré et Indigo'])
    expect(raise).toHaveLength(10)
    const picked = ms.filter((m) => raise.includes(m.id))
    expect(picked.every((m) => m.status === 'fertile' && m.enclosId === null)).toBe(true)
    expect(plan(ms, ['Doré et Indigo'], { room: 0 }).raise).toEqual([])
  })
})

describe('reservePlan: clonings', () => {
  const sterile = { status: 'sterile' as const }
  const stock = [...some(9, 'Doré', 'M'), ...some(9, 'Indigo', 'F'), ...some(9, 'Pourpre', 'F')]
  it('clones two of a colour, and the odd ones by generation only when allowed', () => {
    const ms = [...stock, ...some(3, 'Doré', 'M', sterile), ...some(1, 'Indigo', 'F', sterile)]
    expect(plan(ms, ['Doré et Indigo']).clone.map((c) => c.otherColor)).toEqual([undefined])
    const across = plan(ms, ['Doré et Indigo'], { acrossColours: true }).clone
    expect(across).toHaveLength(2)
    expect([across[1]!.color, across[1]!.otherColor].sort()).toEqual(['Doré', 'Indigo'])
  })

  it('never stakes a needed colour about to die out on a cloning of two colours', () => {
    const ms = [
      ...some(9, 'Indigo', 'F'),
      ...some(1, 'Doré', 'M', sterile),
      ...some(1, 'Indigo', 'F', sterile)
    ]
    expect(plan(ms, ['Doré et Indigo'], { acrossColours: true }).clone).toEqual([])
    // Not needed any more, it may go.
    expect(plan(ms, [], { acrossColours: true }).clone).toHaveLength(1)
  })
})

describe('clonings of two colours', () => {
  it('stop for a day after two refusals, never once one worked', () => {
    const now = 1_000_000_000
    expect(acrossAllowed(null, now)).toBe(true)
    expect(acrossAllowed({ failedAt: [now - 1] }, now)).toBe(true)
    expect(acrossAllowed({ failedAt: [now - 2, now - 1] }, now)).toBe(false)
    expect(acrossAllowed({ failedAt: [now - 2, now - 1] }, now + 25 * 3600_000)).toBe(true)
    expect(acrossAllowed({ works: true }, now)).toBe(true)
  })

  it('the ride kept is told by its colour first', () => {
    const facts = { sex: 'F' as const, level: 1, xp: 0, name: 'x' }
    expect(
      cloneSurvivor(
        { aId: 1, bId: 2, a: 'ua', b: 'ub' },
        {
          listed: [],
          result: { uuid: 'new', name: 'x', sex: 'F', level: 1, xp: 0, color: 'Indigo' }
        },
        { a: { ...facts, color: 'Doré' }, b: { ...facts, sex: 'M', color: 'Indigo' } }
      )
    ).toMatchObject({ survivorId: 2, consumedId: 1 })
  })
})
