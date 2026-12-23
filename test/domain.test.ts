import { buildName, resolveColor } from '@dd/core'
import { describe, expect, it } from 'vitest'
import {
  bandRate,
  DEFAULT_FOCUS,
  type Dragodinde,
  type Enclos,
  type FocusKey,
  type FuelKey,
  focusAllMaxed,
  makeDragodinde,
  STAT_MAX,
  tickEnclos
} from '../src/domain.js'

describe('bandRate', () => {
  it('picks the rate from the fuel band', () => {
    expect(bandRate(200000)).toBe(40)
    expect(bandRate(180001)).toBe(40)
    expect(bandRate(180000)).toBe(30) // boundary: steps are inclusive upper bounds
    expect(bandRate(140001)).toBe(30)
    expect(bandRate(140000)).toBe(20)
    expect(bandRate(80001)).toBe(20)
    expect(bandRate(80000)).toBe(10)
    expect(bandRate(1)).toBe(10)
    expect(bandRate(0)).toBe(0)
  })
})

const enclos = (
  fuel: Partial<Record<FuelKey, number>>,
  mounts: Dragodinde[],
  focus: ReadonlyArray<FocusKey> = DEFAULT_FOCUS
): Enclos => ({
  id: 1,
  name: 'Enclos 1',
  fuel: { serenityMinus: 0, serenityPlus: 0, endurance: 0, maturite: 0, amour: 0, xp: 0, ...fuel },
  focus,
  mounts
})

describe('tickEnclos', () => {
  it('matches the amour example: 160k band gives +30/tick to every dragodinde', () => {
    // Amour only grows while serenity is above 0 (growsAt).
    const e = enclos({ amour: 160000 }, [
      { ...makeDragodinde(1), stats: { endurance: 0, maturite: 0, amour: 0, serenity: 100 } }
    ])
    let r = tickEnclos(e)
    expect(r.enclos.mounts[0].stats.amour).toBe(30)
    expect(r.enclos.fuel.amour).toBe(159970)
    r = tickEnclos(r.enclos)
    expect(r.enclos.mounts[0].stats.amour).toBe(60)
  })

  it('feeds all dragodindes from the shared fuel', () => {
    const a = {
      ...makeDragodinde(1),
      stats: { endurance: 0, maturite: 0, amour: 100, serenity: 100 }
    }
    const b = {
      ...makeDragodinde(2),
      stats: { endurance: 0, maturite: 0, amour: 500, serenity: 100 }
    }
    const r = tickEnclos(enclos({ amour: 190000 }, [a, b]))
    expect(r.enclos.mounts[0].stats.amour).toBe(140) // +40
    expect(r.enclos.mounts[1].stats.amour).toBe(540) // +40
  })

  it('caps stats at STAT_MAX and clamps serenity', () => {
    const d: Dragodinde = {
      ...makeDragodinde(1),
      stats: { endurance: 0, maturite: 0, amour: 19990, serenity: 4990 }
    }
    // both checked (max 2): amour + serenityPlus
    const r = tickEnclos(
      enclos({ amour: 190000, serenityPlus: 190000 }, [d], ['amour', 'serenityPlus'])
    )
    expect(r.enclos.mounts[0].stats.amour).toBe(STAT_MAX)
    expect(r.enclos.mounts[0].stats.serenity).toBe(5000) // clamped to SERENITY_MAX
  })

  it('completes per dragodinde using the enclos focus, once', () => {
    const d: Dragodinde = {
      ...makeDragodinde(1),
      stats: { endurance: STAT_MAX, maturite: 0, amour: 19990, serenity: 100 }
    }
    const e = enclos({ amour: 190000 }, [d], ['endurance', 'amour']) // focus on enclos
    const first = tickEnclos(e)
    expect(first.completed.length).toBe(1)
    expect(first.completed[0].notified).toBe(true)
    expect(focusAllMaxed(e.focus, first.enclos.mounts[0].stats)).toBe(true)

    const second = tickEnclos(first.enclos)
    expect(second.completed.length).toBe(0) // already notified
  })

  it('only ticks checked bars — serenity included, gated by its own checkbox', () => {
    const d: Dragodinde = {
      ...makeDragodinde(1),
      stats: { endurance: 0, maturite: 0, amour: 0, serenity: 300 } // out of band so the bar runs
    }
    const e = enclos(
      {
        endurance: 190000,
        maturite: 190000,
        amour: 190000,
        serenityPlus: 190000,
        serenityMinus: 190000
      },
      [d],
      ['amour', 'serenityMinus']
    )
    const r = tickEnclos(e)
    // checked -> drains + feeds (amour grows: serenity is above 0)
    expect(r.enclos.mounts[0].stats.amour).toBe(40)
    expect(r.enclos.fuel.amour).toBe(190000 - 40)
    expect(r.enclos.mounts[0].stats.serenity).toBe(260) // serenityMinus lowers 300 -> 260
    expect(r.enclos.fuel.serenityMinus).toBe(190000 - 40)
    // unchecked -> untouched (serenityPlus too)
    expect(r.enclos.mounts[0].stats.endurance).toBe(0)
    expect(r.enclos.fuel.endurance).toBe(190000)
    expect(r.enclos.fuel.serenityPlus).toBe(190000)
  })

  it('a checked serenityPlus bar completes when serenity enters the [-200,200] band', () => {
    const d: Dragodinde = {
      ...makeDragodinde(1),
      stats: { endurance: 0, maturite: 0, amour: 0, serenity: -230 }
    }
    const first = tickEnclos(enclos({ serenityPlus: 190000 }, [d], ['serenityPlus']))
    expect(first.enclos.mounts[0].stats.serenity).toBe(-190) // entered the band
    expect(first.completed.length).toBe(1)
  })

  it('serenity already inside the band does not (re)complete on its own', () => {
    const d: Dragodinde = {
      ...makeDragodinde(1),
      notified: true, // already satisfied -> set up as done
      stats: { endurance: 0, maturite: 0, amour: 0, serenity: 0 }
    }
    const r = tickEnclos(enclos({ serenityPlus: 190000 }, [d], ['serenityPlus']))
    expect(r.completed.length).toBe(0)
    expect(r.enclos.fuel.serenityPlus).toBe(190000) // frozen — nobody needs it
  })

  it('freezes a focused bar once EVERY dragodinde maxed its goal', () => {
    const a = {
      ...makeDragodinde(1),
      stats: { endurance: 0, maturite: 0, amour: STAT_MAX, serenity: 0 }
    }
    const b = {
      ...makeDragodinde(2),
      stats: { endurance: 0, maturite: 0, amour: STAT_MAX, serenity: 0 }
    }
    const r = tickEnclos(enclos({ amour: 190000 }, [a, b], ['amour']))
    expect(r.enclos.fuel.amour).toBe(190000) // no drain — all dragodindes done with amour
  })

  it('auto-unchecks a focused bar once every dragodinde reaches its goal', () => {
    const a = {
      ...makeDragodinde(1),
      stats: { endurance: 0, maturite: 0, amour: STAT_MAX, serenity: 0 }
    }
    const b = {
      ...makeDragodinde(2),
      stats: { endurance: 0, maturite: 0, amour: STAT_MAX, serenity: 0 }
    }
    const r = tickEnclos(enclos({ amour: 190000 }, [a, b], ['endurance', 'amour']))
    expect(r.enclos.focus).toEqual(['endurance']) // amour reached by all -> unchecked; endurance stays
  })

  it('keeps every bar of an enclos bound to the game, which never unchecks one', () => {
    const full = { endurance: STAT_MAX, maturite: 0, amour: 0, serenity: -500 }
    const pen = enclos({}, [{ ...makeDragodinde(1), stats: full }], ['endurance', 'maturite'])
    expect(tickEnclos({ ...pen, gameId: '3' }).enclos.focus).toEqual(['endurance', 'maturite'])
  })

  it('keeps draining while at least one dragodinde still needs the stat', () => {
    const maxed = {
      ...makeDragodinde(1),
      stats: { endurance: 0, maturite: 0, amour: STAT_MAX, serenity: 0 }
    }
    const lagging = {
      ...makeDragodinde(2),
      stats: { endurance: 0, maturite: 0, amour: 0, serenity: 100 }
    }
    const r = tickEnclos(enclos({ amour: 190000 }, [maxed, lagging], ['amour']))
    expect(r.enclos.fuel.amour).toBe(190000 - 40) // still draining
    expect(r.enclos.mounts[1].stats.amour).toBe(40) // lagging one gains
    expect(r.enclos.mounts[0].stats.amour).toBe(STAT_MAX) // maxed one stays
  })

  it('does not complete while a focused stat lags', () => {
    const d: Dragodinde = {
      ...makeDragodinde(1),
      stats: { endurance: STAT_MAX, maturite: 100, amour: 0, serenity: 0 }
    }
    // focus requires maturite too, but only amour fuel is set -> maturite never maxes
    const r = tickEnclos(enclos({ amour: 190000 }, [d], ['endurance', 'maturite']))
    expect(r.completed.length).toBe(0)
  })
})

describe('resolveColor', () => {
  it('maps loose input to canonical colour names (case/accent-insensitive)', () => {
    expect(resolveColor('dragodinde', 'amande')).toBe('Amande')
    expect(resolveColor('dragodinde', 'AMANDE')).toBe('Amande')
    expect(resolveColor('dragodinde', 'ebene')).toBe('Ebène')
    expect(resolveColor('dragodinde', 'ebène et rousse')).toBe('Ebène et Rousse')
    expect(resolveColor('dragodinde', '  Dorée  ')).toBe('Dorée')
  })
  it('returns null for unknown colours', () => {
    expect(resolveColor('dragodinde', 'licorne')).toBeNull()
  })
  it('names an Amande capture by the in-game convention, not the raw colour', () => {
    expect(
      buildName('dragodinde', {
        color: resolveColor('dragodinde', 'amande')!,
        sex: 'F',
        keeper: false
      })
    ).toBe('a-f')
    expect(
      buildName('dragodinde', {
        color: resolveColor('dragodinde', 'amande')!,
        sex: 'M',
        keeper: false
      })
    ).toBe('a-m')
  })
})

describe('tickEnclos — serenity windows', () => {
  it('a checked bar moves its stat only inside the game window of that stat', () => {
    const at = (serenity: number) => ({
      ...makeDragodinde(1),
      stats: { endurance: 0, maturite: 0, amour: 0, serenity }
    })
    const fuel = { endurance: 190000, maturite: 190000, amour: 190000 }
    const gains = (serenity: number, focus: FocusKey[]) =>
      tickEnclos(enclos(fuel, [at(serenity)], focus)).enclos.mounts[0].stats
    expect(gains(-500, ['endurance', 'maturite'])).toMatchObject({ endurance: 40, maturite: 40 })
    expect(gains(-2000, ['endurance', 'maturite'])).toMatchObject({ endurance: 40, maturite: 0 }) // maturité's edge
    expect(gains(300, ['endurance', 'amour'])).toMatchObject({ endurance: 0, amour: 40 })
    expect(gains(0, ['amour'])).toMatchObject({ amour: 0 })
  })
})
