import { describe, expect, it } from 'vitest'
import { assistantPlan, childSexFor, type SexMount } from '@dd/core'

let n = 0
const m = (color: string, sex: 'M' | 'F', status: SexMount['status'] = 'fertile'): SexMount => ({
  id: ++n,
  color,
  sex,
  status,
  keeper: false
})
const usefulOnly = (...cs: string[]) => (c: string) => cs.includes(c)

describe('childSexFor', () => {
  it('asks the sex its future partners lack the other side of', () => {
    // A Dorée child will be crossed with Rousse (for Dorée et Rousse): 3 Rousse ♀, no Rousse ♂.
    const herd = [m('Rousse', 'F'), m('Rousse', 'F'), m('Rousse', 'F')]
    const c = childSexFor('dragodinde', [{ race: 'Dorée', prob: 1 }], herd, [], usefulOnly('Dorée et Rousse'))
    expect(c.sex).toBe('M')
    // The other way round: Rousse ♂ waiting → a Dorée ♀.
    const males = [m('Rousse', 'M'), m('Rousse', 'M')]
    expect(childSexFor('dragodinde', [{ race: 'Dorée', prob: 1 }], males, [], usefulOnly('Dorée et Rousse')).sex).toBe('F')
  })

  it('counts competition from its own colour and sex', () => {
    // Partners balanced (1♂ 1♀ Rousse), but two Dorée ♂ already wait: a ♀ is worth more.
    const herd = [m('Rousse', 'F'), m('Rousse', 'M'), m('Dorée', 'M'), m('Dorée', 'M')]
    expect(childSexFor('dragodinde', [{ race: 'Dorée', prob: 1 }], herd, [], usefulOnly('Dorée et Rousse')).sex).toBe('F')
  })

  it('leaves the two parents and stériles out', () => {
    const p1 = m('Rousse', 'M')
    const herd = [p1, m('Rousse', 'M', 'sterile'), m('Rousse', 'F')]
    // only the Rousse ♀ counts → a ♂ child
    expect(childSexFor('dragodinde', [{ race: 'Dorée', prob: 1 }], herd, [p1.id], usefulOnly('Dorée et Rousse')).sex).toBe('M')
  })

  it('a terminal colour balances the herd, which drifted female', () => {
    const herd = [m('Amande', 'F'), m('Amande', 'F'), m('Ebène', 'F'), m('Ebène', 'M')]
    const c = childSexFor('dragodinde', [{ race: 'Dorée', prob: 1 }], herd, [], () => false)
    expect(c.sex).toBe('M')
  })

  it('weights outcomes by their odds', () => {
    const herd = [m('Rousse', 'F'), m('Rousse', 'F'), m('Indigo', 'M'), m('Indigo', 'M'), m('Indigo', 'M')]
    const useful = usefulOnly('Dorée et Rousse', 'Amande et Indigo')
    // 80% Dorée (wants ♂ for the Rousse ♀) vs 20% Amande (wants ♀ for the Indigo ♂)
    expect(childSexFor('dragodinde', [{ race: 'Dorée', prob: 0.8 }, { race: 'Amande', prob: 0.2 }], herd, [], useful).sex).toBe('M')
    expect(childSexFor('dragodinde', [{ race: 'Dorée', prob: 0.2 }, { race: 'Amande', prob: 0.8 }], herd, [], useful).sex).toBe('F')
  })
})

describe('assistantPlan with an Animakina', () => {
  const mounts = [
    { id: 1, name: 'd-m', enclosId: null, color: 'Dorée', sex: 'M' as const, status: 'feconde' as const, keeper: false, grandparents: [] },
    { id: 2, name: 'r-f', enclosId: null, color: 'Rousse', sex: 'F' as const, status: 'feconde' as const, keeper: false, grandparents: [] }
  ]
  const plan = (animakina: boolean) =>
    assistantPlan('dragodinde', { mounts, enclos: [], targetGen: 10, level: 60, optimakina: false, animakina })
  it('gives every cross a sex only when asked', () => {
    expect(plan(false).nextStep.breed[0]?.sex).toBeUndefined()
    const b = plan(true).nextStep.breed[0]
    expect(b?.sex === 'M' || b?.sex === 'F').toBe(true)
    expect(b?.sexWhy).toBeTruthy()
  })
})
