import { type CloneMount, clonePairKey, cloneSurvivor, pickClone } from '@dd/core'
import { describe, expect, it } from 'vitest'

const NOW = 1_000_000
const m = (id: number, over: Partial<CloneMount> = {}): CloneMount => ({
  id,
  gameUuid: `u${id}`,
  status: 'sterile',
  keeper: false,
  enclosId: null,
  seenAt: NOW - 1000,
  ...over
})
const cl = (aId: number, bId: number) => ({ aId, bId, color: 'Amande', reason: '' })

describe('pickClone', () => {
  it('picks the first pair of identified, fresh, stérile non-keepers in the étable', () => {
    const c = pickClone([cl(1, 2), cl(3, 4)], [m(1, { status: 'fertile' }), m(2), m(3), m(4)], {
      now: NOW
    })
    expect(c.pick).toEqual({ aId: 3, bId: 4, a: 'u3', b: 'u4', color: 'Amande' })
    expect(c.passed[0]?.why).toBe('monture 1 pas stérile')
  })

  it('passes keepers, unidentified, stale and skipped pairs', () => {
    const mounts = [
      m(1, { keeper: true }),
      m(2),
      m(3, { gameUuid: null }),
      m(4),
      m(5, { seenAt: NOW - 600_000 }),
      m(6),
      m(7),
      m(8)
    ]
    const c = pickClone([cl(1, 2), cl(3, 4), cl(5, 6), cl(7, 8)], mounts, {
      now: NOW,
      skip: new Set([clonePairKey(8, 7)])
    })
    expect(c.pick).toBeUndefined()
    expect(c.passed.map((p) => p.why)).toEqual([
      'monture 1 à garder',
      'monture 3 non identifiée dans le jeu',
      'monture 5 pas vue récemment',
      'a échoué plus tôt dans cette série'
    ])
  })

  it('takes several pairs at once, no ride in two of them', () => {
    const c = pickClone([cl(1, 2), cl(2, 3), cl(4, 5)], [m(1), m(2), m(3), m(4), m(5)], {
      now: NOW
    })
    expect(c.picks.map((p) => [p.aId, p.bId])).toEqual([
      [1, 2],
      [4, 5]
    ])
  })

  it('takes rides out of their enclos first', () => {
    expect(pickClone([cl(1, 2)], [m(1, { enclosId: 4 }), m(2)], { now: NOW }).withdraw).toEqual([1])
  })
})

describe('cloneSurvivor', () => {
  const input = { aId: 10, bId: 20, a: 'ua', b: 'ub' }
  const facts = {
    a: { sex: 'M' as const, level: 1, xp: 0 },
    b: { sex: 'F' as const, level: 5, xp: 900 }
  }

  it('keeps the ride the read still lists', () => {
    expect(cloneSurvivor(input, { listed: ['ub'] }, facts)).toEqual({
      survivorId: 20,
      consumedId: 10,
      uuid: 'ub',
      by: 'read'
    })
    // the read wins over the window
    expect(
      cloneSurvivor(
        input,
        { listed: ['ua'], result: { uuid: 'ub', sex: 'F', level: 5, xp: 900 } },
        facts
      )
    ).toMatchObject({ survivorId: 10 })
  })

  it('uses the window result when neither uuid is listed', () => {
    expect(
      cloneSurvivor(input, { listed: [], result: { uuid: 'ua', sex: 'M', level: 1, xp: 0 } }, facts)
    ).toMatchObject({
      survivorId: 10,
      consumedId: 20,
      by: 'window'
    })
  })

  it('matches a new uuid on sex, then level, then xp', () => {
    expect(
      cloneSurvivor(
        input,
        { listed: [], result: { uuid: 'new', sex: 'F', level: 1, xp: 0 } },
        facts
      )
    ).toEqual({
      survivorId: 20,
      consumedId: 10,
      uuid: 'new',
      by: 'facts'
    })
    const same = {
      a: { sex: 'F' as const, level: 1, xp: 0 },
      b: { sex: 'F' as const, level: 5, xp: 900 }
    }
    expect(
      cloneSurvivor(
        input,
        { listed: [], result: { uuid: 'new', sex: 'F', level: 5, xp: 800 } },
        same
      )
    ).toMatchObject({ survivorId: 20 })
  })

  it('a matching name decides before sex', () => {
    const named = {
      a: { name: 'x', sex: 'M' as const, level: 1, xp: 0 },
      b: { name: 'y', sex: 'F' as const, level: 1, xp: 0 }
    }
    expect(
      cloneSurvivor(
        input,
        { listed: [], result: { uuid: 'new', name: 'x', sex: 'F', level: 1, xp: 0 } },
        named
      )
    ).toMatchObject({ survivorId: 10 })
  })

  it('a new level-1 uuid is matched on parent colours when name and sex agree', () => {
    const twins = {
      a: {
        name: 'd-m-d-r',
        sex: 'M' as const,
        level: 40,
        xp: 21120,
        grandparents: ['Dorée', 'Amande']
      },
      b: {
        name: 'd-m-d-r',
        sex: 'M' as const,
        level: 83,
        xp: 114180,
        grandparents: ['Rousse', 'Dorée']
      }
    }
    const result = {
      uuid: 'new',
      name: 'd-m-d-r',
      sex: 'M' as const,
      level: 1,
      xp: 0,
      grandparents: ['Dorée', 'Rousse']
    }
    expect(cloneSurvivor(input, { listed: [], result }, twins)).toEqual({
      survivorId: 20,
      consumedId: 10,
      uuid: 'new',
      by: 'facts'
    })
  })

  it('refuses when nothing says which one is left', () => {
    expect(cloneSurvivor(input, { listed: ['ua', 'ub'] }, facts)).toHaveProperty('error')
    expect(cloneSurvivor(input, { listed: [] }, facts)).toHaveProperty('error')
  })
})
