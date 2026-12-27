import { describe, expect, it } from 'vitest'
import {
  BORN_MS,
  heroText,
  type Step,
  type TimelineWorld,
  timelineOf,
  whenText
} from '../web/src/timeline.js'
import type { LiveFeed } from '../web/src/types.js'
import { DAY, feed, forecast, group, MIN, NOW, ROUND } from './feed.js'

const look = (patch: Partial<LiveFeed> = {}, w: Partial<TimelineWorld> = {}) =>
  timelineOf(feed(patch), { now: NOW, owned: new Set(), total: 120, recap: false, ...w })
/** « Enclos 4 prêt | 17:25 », and what is under it. */
const say = (s: Step, now = NOW) =>
  [s.title, ...(s.note ? [s.note] : []), whenText(s.when, now)].join(' | ')
const hero = (s: Step, now = NOW) => `${s.title} | ${heroText(s, now)}`
const FIRST = { ...forecast, first: [{ color: 'Doré et Ivoire', ms: DAY }] }
const five = [1, 2, 3, 4, 5].map((id) => ({ id, gameId: String(id), focus: [], mountIds: [] }))

describe('nothing under way', () => {
  it('shows the next enclos large, the two after it, and the next colour', () => {
    const t = look({
      enclos: five,
      forecast: FIRST,
      wave: {
        enclos: [
          group(1, 14),
          group(2, 16),
          group(5, 15),
          group(4, 254),
          group(3, 400, true, 'build')
        ]
      }
    })
    expect(hero(t.hero)).toBe('Enclos 1, 2 et 5 prêts | à 12:04, dans 16 min')
    expect(t.rows.map((s) => say(s))).toEqual(['Enclos 4 prêt | 16:02', expect.any(String)])
    // The three are ready again before the enclos 3 is for the first time.
    expect(say(t.rows[1]!)).toBe('Enclos 1, 2 et 5 prêts | tour suivant | vers 17:34')
    expect(say(t.color!)).toBe('Nouvelle couleur | Doré et Ivoire | vers demain')
    expect(t.color!.color).toBe('Doré et Ivoire')
  })

  it('keeps apart enclos that are not ready together', () => {
    const t = look({ wave: { enclos: [group(1, 30), group(2, 36)] } })
    expect(t.hero.title).toBe('Enclos 1 prêt')
    expect(t.rows[0]!.title).toBe('Enclos 2 prêt')
  })

  it('counts from when the engine worked it out, and says a guess is one', () => {
    const wave = { enclos: [group(1, 30, false), { ...group(2, 5), phase: 'done' }] }
    const t = look({ wave }, { now: NOW + 10 * MIN })
    expect(hero(t.hero, NOW + 10 * MIN)).toBe('Enclos 1 prêt | vers 12:18, dans 20 min')
    const late = look({ wave }, { now: NOW + 40 * MIN })
    expect(hero(late.hero, NOW + 40 * MIN)).toBe('Enclos 1 prêt | d’un instant à l’autre')
  })

  it('promises no other round when the enclos take no new mounts', () => {
    for (const held of [{ holdSteps: ['breed'] }, { hold: true }]) {
      const t = look({ cycle: { on: true, message: '', ...held } })
      expect([t.hero, ...t.rows].map((s) => s.title)).toEqual(['Enclos 2 prêt', 'Enclos 1 prêt'])
    }
  })

  it('has something to say when nothing is known', () => {
    const t = look({ wave: { enclos: [] }, forecast: null })
    expect(hero(t.hero)).toBe('Rien à faire | l’élevage continue seul')
    expect([t.rows, t.color, t.today, t.later]).toEqual([[], null, [], []])
  })
})

describe('something under way', () => {
  const pair = ['Doré', 'Ivoire'] as const
  const free = [...feed().enclos, { id: 3, gameId: '3', focus: [], mountIds: [] }]

  it('crosses: how far, whose, and what follows at once', () => {
    const doing = { kind: 'breed' as const, done: 6, total: 18, pair, clones: true }
    const t = look({ doing, enclos: free, forecast: FIRST })
    expect(hero(t.hero)).toBe('18 croisements | maintenant, 7 sur 18')
    expect(t.hero.pair).toEqual(pair)
    expect(t.rows.map((s) => say(s))).toEqual([
      'Clonages | ensuite',
      'Nouvelles montures | ensuite',
      'Enclos 2 prêt | 12:18'
    ])
    expect(t.color).toBeNull()
  })

  it('announces clonings only when some will follow', () => {
    const doing = { kind: 'breed' as const, done: 0, total: 2, pair: null, clones: false }
    expect(look({ doing }).rows.map((s) => s.title)).toEqual(['Enclos 2 prêt', 'Enclos 1 prêt'])
  })

  it('announces new mounts only when an enclos waits for some', () => {
    const doing = { kind: 'clone' as const, done: 0, total: null }
    expect(look({ doing }).rows.map((s) => s.title)).toEqual(['Enclos 2 prêt', 'Enclos 1 prêt'])
    expect(look({ doing, enclos: free }).rows.map((s) => s.title)).toEqual([
      'Nouvelles montures',
      'Enclos 2 prêt'
    ])
    const cycle = { on: true, message: '', holdSteps: ['raise'] }
    expect(look({ doing, enclos: free, cycle }).rows[0]!.title).toBe('Enclos 2 prêt')
    expect(hero(look({ doing }).hero)).toBe('Clonages | maintenant')
  })

  it('never counts past the last one', () => {
    const one = { kind: 'clone' as const, done: 1, total: 1 }
    expect(hero(look({ doing: one }).hero)).toBe('1 clonage | maintenant, 1 sur 1')
  })

  it('new mounts, and a recharge', () => {
    expect(hero(look({ doing: { kind: 'fill', enclos: [4, 3] } }).hero)).toBe(
      'Nouvelles montures | maintenant, enclos 3 et 4'
    )
    const refuel = {
      key: 'refuel',
      level: 'info' as const,
      text: '',
      about: { kind: 'refuel' as const, paddock: 3 }
    }
    expect(hero(look({ problems: [refuel] }).hero)).toBe(
      'Recharge des jauges | maintenant, enclos 3'
    )
  })

  it('a trip, for what is known of it', () => {
    const trip = (about?: LiveFeed['problems'][number]['about']) =>
      hero(
        look({
          problems: [{ key: 'supply-trip', level: 'info', text: '', ...(about ? { about } : {}) }]
        }).hero
      )
    // One cut by a restart, which the companion only ends.
    expect(trip()).toBe('Ravitaillement | maintenant')
    expect(trip({ kind: 'trip', craft: false, bars: [3] })).toBe(
      'Achat d’extraits | maintenant, Maturité'
    )
    expect(trip({ kind: 'trip', craft: true, bars: [2, 4] })).toBe(
      'Fabrication d’extraits | maintenant, Endurance et Amour'
    )
    expect(trip({ kind: 'trip', craft: true, bars: [2, 3, 4] })).toBe(
      'Fabrication d’extraits | maintenant'
    )
  })

  it('a colour just born, for a short while, counted once the list has it', () => {
    const born = { color: 'Doré et Ivoire', at: NOW }
    const doing = { kind: 'breed' as const, done: 6, total: 18, pair, clones: true }
    const t = look({ born, doing, enclos: free, forecast: FIRST })
    expect(hero(t.hero)).toBe('Doré et Ivoire est né | nouvelle couleur')
    expect(t.hero.color).toBe('Doré et Ivoire')
    expect(t.rows[0]!.title).toBe('Clonages')
    const owned = new Set([...Array(36).keys()].map(String)).add(born.color)
    expect(hero(look({ born }, { owned }).hero)).toBe(
      'Doré et Ivoire est né | nouvelle couleur, la 37e'
    )
    expect(look({ born }, { now: NOW + BORN_MS }).hero.kind).toBe('pret')
  })

  it('a pause hides the rest until it is over', () => {
    const until = NOW + 292 * MIN
    const doing = { kind: 'breed' as const, done: 6, total: 18, pair, clones: true }
    const t = look({ pausedUntil: until, doing })
    expect(hero(t.hero)).toBe('En pause | retour à 16:40')
    expect(t.rows.map((s) => s.title)).toEqual(['Enclos 2 prêt', 'Enclos 1 prêt'])
    expect(t.today.map((s) => say(s))).toContain('Retour en jeu | 16:40')
    expect(look({ pausedUntil: until }, { now: until }).hero.kind).toBe('pret')
  })
})

describe('the whole of it', () => {
  it('puts every step known in its day', () => {
    const t = look(
      {
        enclos: five,
        forecast: FIRST,
        wave: {
          enclos: [
            group(1, 340, true, 'calm', 20),
            group(2, 200, true, 'build', 60),
            group(3, 150, true, 'warm', 2),
            group(4, 700)
          ]
        }
      },
      { recap: true }
    )
    expect(t.today.map((s) => say(s))).toEqual([
      'Enclos 3 en amour | 11:50',
      'Enclos 1 en endurance | 12:08',
      'Enclos 2 en sérénité | 12:48',
      'Enclos 3 prêt | vers 14:18',
      'Enclos 2 prêt | vers 15:08',
      'Enclos 1 prêt | vers 17:28',
      'Enclos 3 prêt | tour suivant | vers 19:48',
      'Enclos 2 prêt | tour suivant | vers 20:38',
      'Enclos 1 prêt | tour suivant | vers 22:58',
      'Enclos 4 prêt | 23:28'
    ])
    expect(t.later.map((s) => say(s))).toEqual([
      'Enclos 4 prêt | tour suivant | vers 04:58',
      'Récap sur Discord | 09:00',
      'Nouvelle couleur | Doré et Ivoire | vers demain',
      'Les 120 couleurs | vers le 13 janvier'
    ])
    expect(ROUND).toBe(330 * MIN)
  })

  it('goes to maturity when the endurance of all its mounts is full', () => {
    const enter = (endurance: number[]) =>
      look({
        // The enclos holds the first one only, the others wait in the étable.
        wave: {
          enclos: [{ ...group(1, 200, true, 'calm', 20), mountIds: endurance.map((_, i) => i) }]
        },
        enclos: [{ id: 1, gameId: '1', focus: [], mountIds: [0] }],
        mounts: endurance.map((e, id) => ({
          id,
          color: 'Doré',
          status: 'fertile',
          stats: { endurance: e }
        }))
      }).today[0]!.title
    expect(enter([20_000, 20_000])).toBe('Enclos 1 en maturité')
    expect(enter([20_000, 100])).toBe('Enclos 1 en endurance')
  })

  it('begins with what goes on and what follows it', () => {
    const doing = { kind: 'breed' as const, done: 0, total: 2, pair: null, clones: true }
    expect(
      look({ doing })
        .today.slice(0, 2)
        .map((s) => say(s))
    ).toEqual(['2 croisements | 1 sur 2 | maintenant', 'Clonages | ensuite'])
  })

  it('skips the colours born since the forecast, and one that is late is soon', () => {
    const first = [
      { color: 'Doré', ms: DAY },
      { color: 'Ivoire', ms: 2 * DAY }
    ]
    const at = (f: typeof forecast, w: Partial<TimelineWorld>) => {
      const { color } = look({ forecast: f }, w)
      return color && say(color, w.now)
    }
    expect(at({ ...forecast, first }, { owned: new Set(['Doré']) })).toBe(
      'Nouvelle couleur | Ivoire | vers le 29 décembre'
    )
    expect(at({ ...forecast, first }, { now: NOW + 3 * DAY })).toBe(
      'Nouvelle couleur | Doré | bientôt'
    )
    expect(at({ ...forecast, first }, { owned: new Set(['Doré', 'Ivoire']) })).toBeNull()
  })

  it('ends on the captures when the herd does not get every colour', () => {
    const some = { ...forecast, all: 1, gained: { low: 74, mid: 82, high: 84 } }
    const last = (f: typeof forecast) => look({ forecast: f }).later.at(-1)
    expect(last({ ...some, captures: [{ color: 'Doré', count: 4 }] })?.title).toBe(
      'Montures à capturer'
    )
    expect(last(some)?.kind).not.toBe('capture')
  })

  it('writes the day of a time further than tomorrow', () => {
    const when = (minutes: number) => whenText({ at: NOW + minutes * MIN }, NOW)
    expect(when(30 * 60)).toBe('17:48')
    expect(when(48 * 60)).toBe('mardi 11:48')
  })
})
