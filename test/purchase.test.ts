import { COLORS, crossChance, freshForUses, type PurchaseMount, purchasePlan } from '@dd/core'
import { describe, expect, it } from 'vitest'

const upTo = (g: number) => COLORS.filter((c) => c.gen <= g).map((c) => c.name)
const m = (
  color: string,
  sex: 'M' | 'F',
  status: PurchaseMount['status'] = 'feconde',
  keeper = false
): PurchaseMount => ({
  color,
  sex,
  status,
  keeper
})
const base = { level: 60, optimakina: false }

describe('purchasePlan', () => {
  it('plans only the lowest step with a missing colour', () => {
    const p = purchasePlan('dragodinde', {
      ...base,
      mounts: [],
      achievements: [...upTo(6), 'Ivoire']
    })
    expect(p.gen).toBe(7)
    expect(p.missing).toEqual(['Turquoise'])
    expect(p.done).toBe(1)
    expect(p.total).toBe(2)
  })

  it('buying the colour itself needs no cross and no set sex', () => {
    const p = purchasePlan('dragodinde', {
      ...base,
      mounts: [],
      achievements: [...upTo(6), 'Ivoire']
    })
    const direct = p.options[0]
    expect(direct.depth).toBe(0)
    expect(direct.buys).toEqual([
      { color: 'Turquoise', gen: 7, qty: 1, male: 0, female: 0, either: 1 }
    ])
    expect(direct.crosses).toEqual([])
  })

  it('buying the parents pairs them with stock by sex, and counts misses and clonage', () => {
    const mounts = [m('Ebène et Orchidée', 'F'), m('Ebène et Orchidée', 'M')]
    const p = purchasePlan('dragodinde', { ...base, mounts, achievements: [...upTo(6), 'Ivoire'] })
    const parents = p.options.find((o) => o.depth === 1)!
    const chance = crossChance(
      'dragodinde',
      'Orchidée et Pourpre',
      'Ebène et Orchidée',
      'Turquoise',
      60,
      false
    )
    const uses = Math.ceil(1 / chance)
    expect(parents.crosses[0].expected).toBeCloseTo(1 / chance)
    // The stock covers two of the Ebène et Orchidée uses; the rest is bought, opposite sex to it.
    const op = parents.buys.find((b) => b.color === 'Orchidée et Pourpre')!
    expect(op.qty).toBe(freshForUses(uses))
    expect(op.male + op.female).toBe(op.qty)
    expect(parents.fromStock['Ebène et Orchidée']).toBe(2)
  })

  it('sterile and keeper mounts are not stock', () => {
    const mounts = [
      m('Ebène et Orchidée', 'F', 'sterile'),
      m('Ebène et Orchidée', 'M', 'fertile', true)
    ]
    const p = purchasePlan('dragodinde', { ...base, mounts, achievements: [...upTo(6), 'Ivoire'] })
    const parents = p.options.find((o) => o.depth === 1)!
    expect(parents.fromStock).toEqual({})
    expect(parents.buys.map((b) => b.color).sort()).toEqual([
      'Ebène et Orchidée',
      'Orchidée et Pourpre'
    ])
  })

  it('gen-1 bases are captured, never bought', () => {
    // Gen 2 missing: Amande et Rousse = Amande × Rousse, both bases.
    const p = purchasePlan('dragodinde', { ...base, mounts: [], achievements: upTo(1) })
    expect(p.gen).toBe(2)
    for (const o of p.options.filter((o) => o.depth !== 0)) {
      expect(o.buys).toEqual([])
      expect(o.captures.length).toBeGreaterThan(0)
      expect(o.captures.every((c) => c.gen === 1)).toBe(true)
    }
  })

  it('a colour owned (not only the succès) counts as obtained', () => {
    const p = purchasePlan('dragodinde', {
      ...base,
      mounts: [m('Turquoise', 'M', 'sterile')],
      achievements: [...upTo(6), 'Ivoire']
    })
    expect(p.gen).toBe(8)
  })

  it('everything obtained → nothing to plan', () => {
    const p = purchasePlan('dragodinde', {
      ...base,
      mounts: [],
      achievements: COLORS.map((c) => c.name)
    })
    expect(p.gen).toBeNull()
    expect(p.options).toEqual([])
  })
})

describe('freshForUses', () => {
  it('recycles two steriles into one fertile', () => {
    expect([0, 1, 2, 3, 4, 5].map(freshForUses)).toEqual([0, 1, 2, 2, 3, 3])
  })
})
