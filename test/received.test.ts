import {
  assistantPlan,
  cheptelAccounting,
  colorsOf,
  extractionCandidates,
  purchasePlan
} from '@dd/core'
import { describe, expect, it } from 'vitest'

const TOP = 'Améthyste et Ivoire'
const parents = (c: string) => [...colorsOf('volkorne').find((x) => x.name === c)!.parents!]
const herd = (sexes: string, color = TOP, status: 'fertile' | 'feconde' = 'feconde') =>
  [...sexes].map((sex, i) => ({
    id: i + 1,
    name: `m${i + 1}`,
    color,
    sex: sex as 'M' | 'F',
    status,
    keeper: false,
    enclosId: null,
    grandparents: parents(color),
    received: true
  }))
const settings = { targetGen: 10, level: 39 }
const plan = (mounts: ReturnType<typeof herd>, achievements: string[] = []) =>
  assistantPlan('volkorne', {
    ...settings,
    mounts,
    enclos: [{ id: 1, name: 'e', focus: [], count: 0 }],
    optimakina: false,
    achievements
  })

describe('mounts received from another player', () => {
  it('do not obtain their colour, which its own birth does', () => {
    const obtained = (mounts: ReturnType<typeof herd>, achievements: string[] = []) =>
      plan(mounts, achievements).roadmap.obtainedColors
    expect(obtained(herd('MF'))).toBe(0)
    expect(obtained(herd('MF'), [TOP])).toBe(1)
    expect(obtained(herd('MF').map((m) => ({ ...m, received: false })))).toBe(1)
  })

  it('of one colour are crossed together for its birth, until it is born', () => {
    const [cross] = plan(herd('MF')).nextStep.breed
    expect(cross).toMatchObject({ aId: 1, bId: 2, intended: TOP })
    // Born: the same pair now aims at what its misses give, the generations below.
    const [next] = plan(herd('MF'), [TOP]).nextStep.breed
    expect(parents(TOP)).toContain(next!.intended)
  })

  it('give their birth from the pair when there is one, else from the recipe', () => {
    const owed = (sexes: string) =>
      cheptelAccounting('volkorne', { ...settings, mounts: herd(sexes), optima: false }).plan
    expect(owed('MF').reborn.has(TOP)).toBe(true)
    expect(owed('MM').reborn.has(TOP)).toBe(false)
    expect(owed('MM').demand[TOP]).toBe(1)
  })

  it('are raised past what the plan crosses, while they can still give a missing colour', () => {
    const raised = (achievements: string[]) =>
      plan(herd('MFMFMF', TOP, 'fertile'), achievements).nextStep.raise.flatMap((r) => r.mountIds)
    expect(raised([]).sort()).toEqual([1, 2, 3, 4, 5, 6])
    expect(raised([TOP])).toHaveLength(6)
  })

  it('are not offered for extraction while they can', () => {
    const offered = (mounts: ReturnType<typeof herd>) =>
      extractionCandidates(
        'volkorne',
        mounts,
        cheptelAccounting('volkorne', { ...settings, mounts, achievements: [TOP], optima: false })
      )
    expect(offered(herd('MF'))).toEqual([])
    expect(offered(herd('MF').map((m) => ({ ...m, received: false })))).toHaveLength(1)
  })

  it('leave their generation on the purchase list', () => {
    const color = 'Pourpre et Orchidée'
    const missing = (received: boolean) =>
      purchasePlan('volkorne', {
        mounts: herd('M', color).map((m) => ({ ...m, received })),
        achievements: ['Ebène', 'Indigo', 'Pourpre', 'Orchidée'],
        level: 39,
        optimakina: false
      }).missing
    expect(missing(true)).toContain(color)
    expect(missing(false)).not.toContain(color)
  })
})
