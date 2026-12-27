import { type LiveEvent, type LiveMount, type LiveState, reconcile } from '@dd/core'
import { describe, expect, it } from 'vitest'

const COLOURS: Record<number, string> = {
  20: 'Amande',
  33: 'Amande et Dorée',
  10: 'Rousse'
}
const idToName = (id: number) => COLOURS[id]

const mount = (over: Partial<LiveMount> = {}): LiveMount => ({
  id: 1,
  gameUuid: 'ad-m-a-a-uuid-0000-0000-000000000001',
  species: 'dragodinde',
  name: 'ad-m-a-a',
  colour: 'Amande et Dorée',
  sex: 'M',
  status: 'fertile',
  stats: { endurance: 0, maturite: 0, amour: 0, serenity: 0 },
  keeper: false,
  enclosId: null,
  grandparents: [],
  missed: 0,
  gone: false,
  ...over
})

const state = (over: Partial<LiveState> = {}): LiveState => ({
  mounts: [mount()],
  enclos: [
    {
      id: 7,
      gameId: '2',
      fuel: { serenityMinus: 1, serenityPlus: 2, endurance: 3, maturite: 4, amour: 5, xp: 0 },
      focus: []
    }
  ],
  achievements: [],
  expectedNames: {},
  calibration: {
    bars: { 0: 'serenityMinus', 5: 'serenityPlus', 3: 'endurance' },
    gauges: { 2: 'endurance', 1: 'maturite', 0: 'amour' }
  },
  ...over
})

const observed = (over: Record<string, unknown> = {}) => ({
  uuid: 'ad-m-a-a-uuid-0000-0000-000000000001',
  name: 'ad-m-a-a',
  sex: 'M' as const,
  colourId: 33,
  parentColourIds: [20, 20],
  level: 76,
  xp: 92190,
  serenity: -85,
  gauges: [
    { kind: 2, value: 20000 },
    { kind: 1, value: 20000 },
    { kind: 0, value: 20000 }
  ],
  statusFlag: false,
  ...over
})

const snap = (
  mounts: ReturnType<typeof observed>[],
  enclos: { index: number; count: number }[] = []
): LiveEvent => ({
  kind: 'snapshot',
  mounts,
  enclos
})

describe('reconcile — facts', () => {
  it('overwrites observed facts on the matching uuid and keeps app intent', () => {
    const { patches } = reconcile(state(), 'dragodinde', snap([observed()]), 1_000, idToName)
    const update = patches.find((p) => p.kind === 'update-facts')
    if (update?.kind !== 'update-facts') throw new Error('no update')
    expect(update.id).toBe(1)
    expect(update.fields.name).toBe('ad-m-a-a')
    expect(update.fields.stats).toEqual({
      endurance: 20000,
      maturite: 20000,
      amour: 20000,
      serenity: -85
    })
    expect(update.fields.enclosId).toBeUndefined() // no location claim in a snapshot
    expect(update.fields).not.toHaveProperty('keeper')
    expect(update.fields).not.toHaveProperty('parentA')
  })

  it('reads the stérile flag as stérile, and full gauges without it as féconde', () => {
    const plain = reconcile(state(), 'dragodinde', snap([observed()]), 1, idToName)
    const u1 = plain.patches.find((p) => p.kind === 'update-facts')
    expect(u1?.kind === 'update-facts' && u1.fields.status).toBe('feconde')

    const flagged = reconcile(
      state(),
      'dragodinde',
      snap([
        observed({
          gauges: [
            { kind: 2, value: 1 },
            { kind: 1, value: 1 },
            { kind: 0, value: 1 }
          ],
          statusFlag: true
        })
      ]),
      1,
      idToName
    )
    const u2 = flagged.patches.find((p) => p.kind === 'update-facts')
    expect(u2?.kind === 'update-facts' && u2.fields.status).toBe('sterile')
  })

  it('trusts the observed flag over the remembered status', () => {
    const sterile = state({ mounts: [mount({ status: 'sterile' })] })
    const { patches } = reconcile(sterile, 'dragodinde', snap([observed()]), 1, idToName)
    const u = patches.find((p) => p.kind === 'update-facts')
    expect(u?.kind === 'update-facts' && u.fields.status).toBe('feconde')
    const stillFlagged = reconcile(
      sterile,
      'dragodinde',
      snap([observed({ statusFlag: true })]),
      1,
      idToName
    )
    const u2 = stillFlagged.patches.find((p) => p.kind === 'update-facts')
    expect(u2?.kind === 'update-facts' && u2.fields.status).toBe('sterile')
  })

  it('a record without gauges is partial: its missing flag never promotes a stérile', () => {
    const sterile = state({
      mounts: [
        mount({
          status: 'sterile',
          stats: { endurance: 20000, maturite: 20000, amour: 20000, serenity: 0 }
        })
      ]
    })
    const { patches } = reconcile(
      sterile,
      'dragodinde',
      snap([observed({ gauges: [], statusFlag: false })]),
      1,
      idToName
    )
    const u = patches.find((p) => p.kind === 'update-facts')
    expect(u?.kind === 'update-facts' && u.fields.status).toBe('sterile')
  })

  it('a tick of a flagged full-gauge mount keeps it stérile', () => {
    const sterile = state({ mounts: [mount({ status: 'sterile' })] })
    const { patches } = reconcile(
      sterile,
      'dragodinde',
      {
        kind: 'tick',
        mount: observed({ statusFlag: true }),
        bars: [],
        checked: [],
        enclosIndex: 2
      },
      1,
      idToName
    )
    const u = patches.find((p) => p.kind === 'update-facts')
    expect(u?.kind === 'update-facts' && u.fields.status).toBe('sterile')
  })

  it('inserts an unknown uuid with decoded colour, grandparents and stats', () => {
    const fresh = observed({ uuid: 'new-uuid', name: 'x', colourId: 33 })
    const { patches } = reconcile(state({ mounts: [] }), 'dragodinde', snap([fresh]), 1, idToName)
    const insert = patches.find((p) => p.kind === 'insert')
    if (insert?.kind !== 'insert') throw new Error('no insert')
    expect(insert.colour).toBe('Amande et Dorée')
    expect(insert.grandparents).toEqual(['Amande', 'Amande'])
    expect(insert.enclosId).toBeNull()
  })

  it('queues an unmatched mount when the colour cannot be resolved at all', () => {
    const { patches, unmatched } = reconcile(
      state({ mounts: [] }),
      'dragodinde',
      snap([observed({ uuid: 'new-uuid', name: 'zz', colourId: 999 })]),
      1,
      idToName
    )
    expect(patches.find((p) => p.kind === 'insert')).toBeUndefined()
    expect(unmatched).toEqual([{ uuid: 'new-uuid', reason: 'unknown colour' }])
  })

  it('falls back to the name convention when the colour id is unknown', () => {
    const { patches } = reconcile(
      state({ mounts: [] }),
      'dragodinde',
      snap([observed({ uuid: 'n', name: 'ad-f-a-a', colourId: 999 })]),
      1,
      idToName
    )
    const insert = patches.find((p) => p.kind === 'insert')
    expect(insert?.kind === 'insert' && insert.colour).toBe('Amande et Dorée')
  })

  it('unlocks a succès on first sight of a colour, once', () => {
    const first = reconcile(state(), 'dragodinde', snap([observed()]), 1, idToName)
    expect(first.patches.filter((p) => p.kind === 'unlock-achievement')).toEqual([
      {
        kind: 'unlock-achievement',
        species: 'dragodinde',
        colour: 'Amande et Dorée',
        uuid: observed().uuid
      }
    ])
    const again = reconcile(
      state({ achievements: [{ species: 'dragodinde', colour: 'Amande et Dorée' }] }),
      'dragodinde',
      snap([observed()]),
      1,
      idToName
    )
    expect(again.patches.some((p) => p.kind === 'unlock-achievement')).toBe(false)
  })

  it('takes an unknown mount of generation 2 or higher for a received one, unless born here', () => {
    const read = (over: Partial<LiveState>, colourId = 33) =>
      reconcile(
        state({ mounts: [], ...over }),
        'dragodinde',
        snap([observed({ uuid: 'n', name: '', colourId })]),
        1,
        idToName
      ).patches
    const unlocks = (ps: ReturnType<typeof read>) =>
      ps.filter((p) => p.kind === 'unlock-achievement').length
    const isReceived = (ps: ReturnType<typeof read>) =>
      ps.some((p) => p.kind === 'insert' && p.received)

    const given = read({})
    expect([unlocks(given), isReceived(given)]).toEqual([0, true])
    const born = read({ born: new Set(['n']) })
    expect([unlocks(born), isReceived(born)]).toEqual([1, false])
    const captured = read({}, 20)
    expect([unlocks(captured), isReceived(captured)]).toEqual([1, false])
    // Read before its cross was confirmed: the birth counts as soon as it is.
    const known = [mount({ gameUuid: 'n', received: true })]
    expect(unlocks(read({ mounts: known }))).toBe(0)
    expect(unlocks(read({ mounts: known, born: new Set(['n']) }))).toBe(1)
  })

  it('reports a name deviation against the expected convention name', () => {
    const s = state({ expectedNames: { [observed().uuid]: 'ad-m-a-a' } })
    const { deviations } = reconcile(
      s,
      'dragodinde',
      snap([observed({ name: 'renamed' })]),
      1,
      idToName
    )
    expect(deviations).toEqual([
      { uuid: observed().uuid, field: 'name', expected: 'ad-m-a-a', observed: 'renamed' }
    ])
  })

  it('reports kinds it has no calibration for instead of guessing', () => {
    const { unmapped } = reconcile(
      state(),
      'dragodinde',
      snap([
        observed({
          gauges: [
            { kind: 5, value: 100 },
            { kind: 9, value: 3 }
          ]
        })
      ]),
      1,
      idToName
    )
    expect(unmapped).toEqual([{ gauge: 5 }, { gauge: 9 }])
  })
})

describe('reconcile — absence', () => {
  it('counts misses and flags gone on the second one, without deleting', () => {
    const first = reconcile(state(), 'dragodinde', snap([]), 1, idToName)
    expect(first.patches.find((p) => p.kind === 'miss')).toEqual({
      kind: 'miss',
      id: 1,
      missed: 1,
      gone: false
    })
    const second = reconcile(
      state({ mounts: [mount({ missed: 1 })] }),
      'dragodinde',
      snap([]),
      2,
      idToName
    )
    expect(second.patches.find((p) => p.kind === 'miss')).toEqual({
      kind: 'miss',
      id: 1,
      missed: 2,
      gone: true
    })
  })

  it('does not re-flag an already flagged mount, and re-arms on sight', () => {
    const again = reconcile(
      state({ mounts: [mount({ missed: 2, gone: true })] }),
      'dragodinde',
      snap([]),
      3,
      idToName
    )
    expect(again.patches.some((p) => p.kind === 'miss')).toBe(false)
    const back = reconcile(
      state({ mounts: [mount({ missed: 2, gone: true })] }),
      'dragodinde',
      snap([observed()]),
      4,
      idToName
    )
    expect(back.patches.some((p) => p.kind === 'mark-alive')).toBe(true)
  })
})

describe('reconcile — moves, fuel, focus', () => {
  it('relocates on a move event and resolves the enclos through the game index', () => {
    const { patches } = reconcile(
      state(),
      'dragodinde',
      { kind: 'moved', uuid: mount().gameUuid!, destination: 2 },
      1,
      idToName
    )
    const u = patches.find((p) => p.kind === 'update-facts')
    expect(u?.kind === 'update-facts' && u.fields.enclosId).toBe(7)
    expect(patches.some((p) => p.kind === 'done-move')).toBe(true)
  })

  it('returns a mount to the étable on destination 0', () => {
    const s = state({ mounts: [mount({ enclosId: 7 })] })
    const { patches } = reconcile(
      s,
      'dragodinde',
      { kind: 'moved', uuid: mount().gameUuid!, destination: 0 },
      1,
      idToName
    )
    const u = patches.find((p) => p.kind === 'update-facts')
    expect(u?.kind === 'update-facts' && u.fields.enclosId).toBeNull()
  })

  it('applies fuel and focus from a tick, and re-anchors with the observation time', () => {
    const bars = [
      { kind: 5, value: 81700, position: 0 },
      { kind: 0, value: 86440, position: 1 },
      { kind: 3, value: 90000, position: 2 }
    ]
    const { patches } = reconcile(
      state(),
      'dragodinde',
      { kind: 'tick', mount: observed(), bars, checked: [0, 1], enclosIndex: 2 },
      42,
      idToName
    )
    const fuel = patches.find((p) => p.kind === 'enclos-fuel')
    if (fuel?.kind !== 'enclos-fuel') throw new Error('no fuel')
    expect(fuel.enclosId).toBe(7)
    expect(fuel.focus).toEqual(['serenityPlus', 'serenityMinus'])
    expect(fuel.fuel.serenityPlus).toBe(81700)
    expect(fuel.fuel.endurance).toBe(90000)
    expect(fuel.observedAt).toBe(42)
  })

  it('emits one enclos-seen per announced enclos index', () => {
    const { patches } = reconcile(
      state(),
      'dragodinde',
      {
        kind: 'enclos-set',
        enclos: [
          { index: 1, enabled: true },
          { index: 6, enabled: false }
        ]
      },
      1,
      idToName
    )
    expect(patches).toEqual([
      { kind: 'enclos-seen', index: 1, enabled: true },
      { kind: 'enclos-seen', index: 6, enabled: false }
    ])
  })
})

describe('reconcile — newborns while enclos are full', () => {
  // 2026-12-22: a read without the closed enclos, and a newborn like a level 1 mount in one of them.
  const raised = mount({ enclosId: 7, name: '', level: 1, xp: 0 })
  const twin = (over: Record<string, unknown> = {}) =>
    observed({ uuid: 'newborn', name: '', level: 1, xp: 0, enclosIndex: null, ...over })
  const partial = (mounts: ReturnType<typeof observed>[]): LiveEvent => ({
    ...(snap(mounts) as Extract<LiveEvent, { kind: 'snapshot' }>),
    partial: true
  })
  const run = (s: LiveState, e: LiveEvent) => {
    const r = reconcile(s, 'dragodinde', e, 1, idToName)
    return { kinds: r.patches.map((p) => p.kind), unmatched: r.unmatched.map((u) => u.uuid) }
  }

  it('a child of our own cross is a new row at once', () => {
    const s = state({ mounts: [raised], born: new Set(['newborn']) })
    const { kinds, unmatched } = run(s, partial([twin()]))
    expect(kinds).toContain('insert')
    expect(kinds).not.toContain('relink')
    expect(unmatched).toEqual([])
  })

  it('an unknown ride waits while its only match may sit in an enclos not shown', () => {
    const { kinds, unmatched } = run(state({ mounts: [raised] }), partial([twin()]))
    expect(kinds).not.toContain('relink')
    expect(unmatched).toEqual(['newborn'])
  })

  it('a re-issued uuid still pairs in the étable, in the enclos shown and in a whole read', () => {
    const inStable = state({ mounts: [{ ...raised, enclosId: null }] })
    expect(run(inStable, partial([twin()])).kinds).toContain('relink')
    const s = state({ mounts: [raised] })
    expect(run(s, partial([twin({ enclosIndex: 2 })])).kinds).toContain('relink')
    expect(run(s, snap([twin()])).kinds).toContain('relink')
  })
})

describe('reconcile — every uuid re-issued after the game was restarted', () => {
  // 2026-12-25: mounts in enclos went on growing on the server while the client was frozen. Look-alikes
  // were told apart by their gauges alone: 71 rows of 170 swapped, and 39 moves made for nothing.
  const COLOURS = ['Amande et Dorée', 'Rousse', 'Dorée', 'Amande']
  const named = (id: number) => COLOURS[id]
  const enclos = [7, 8].map((id) => ({ ...state().enclos[0]!, id, gameId: String(id - 5) }))
  const row = (id: number, over: Partial<LiveMount>): LiveMount =>
    mount({ id, gameUuid: `old-${id}`, name: '', level: 14, xp: 1960, ...over })
  const stats = (amour: number, serenity: number) => ({
    endurance: 20000,
    maturite: 20000,
    amour,
    serenity
  })
  const ride = (id: number, amour: number, serenity: number, over: Record<string, unknown> = {}) =>
    observed({
      uuid: `new-${id}`,
      name: '',
      colourId: 0,
      level: 18,
      xp: 3250,
      serenity,
      gauges: [
        { kind: 2, value: 20000 },
        { kind: 1, value: 20000 },
        { kind: 0, value: amour }
      ],
      ...over
    })
  /** Row id → uuid it was given. */
  const links = (mounts: LiveMount[], rides: ReturnType<typeof observed>[]) => {
    const { patches } = reconcile(state({ mounts, enclos }), 'dragodinde', snap(rides), 1, named)
    expect(patches.some((p) => p.kind === 'insert')).toBe(false)
    return Object.fromEntries(
      patches.flatMap((p) => (p.kind === 'relink' ? [[p.id, p.uuid]] : [])).sort()
    )
  }

  it('an equal serenity comes before closer gauges', () => {
    const rows = [
      row(1, { enclosId: 7, stats: stats(3700, 81) }),
      row(2, { enclosId: 8, stats: stats(3900, 147) })
    ]
    const rides = [ride(1, 6300, 81, { enclosIndex: 2 }), ride(2, 6000, 147, { enclosIndex: 3 })]
    expect(links(rows, rides)).toEqual({ 1: 'new-1', 2: 'new-2' })
  })

  it('the same enclos decides when serenity moved', () => {
    const rows = [
      row(1, { enclosId: 7, stats: stats(3700, -50) }),
      row(2, { enclosId: 8, stats: stats(3900, -60) })
    ]
    const rides = [ride(1, 6300, 200, { enclosIndex: 2 }), ride(2, 6000, 210, { enclosIndex: 3 })]
    expect(links(rows, rides)).toEqual({ 1: 'new-1', 2: 'new-2' })
  })

  it('other parents mean another mount, in the étable too', () => {
    const born = { level: 1, xp: 0, stats: stats(0, 0) }
    const rows = [
      row(1, { ...born, grandparents: ['Rousse', 'Dorée'] }),
      row(2, { ...born, grandparents: ['Amande', 'Dorée'] })
    ]
    const at1 = { level: 1, xp: 0, enclosIndex: null }
    const rides = [
      ride(2, 0, 0, { ...at1, parentColourIds: [2, 3] }),
      ride(1, 0, 0, { ...at1, parentColourIds: [2, 1] })
    ]
    expect(links(rows, rides)).toEqual({ 1: 'new-1', 2: 'new-2' })
  })

  it('a lower level keeps its row however long its gauges grew, with the same parents and serenity', () => {
    const rows = [
      row(1, {
        enclosId: 7,
        level: 20,
        xp: 4000,
        stats: stats(3700, 81),
        grandparents: ['Rousse', 'Dorée']
      })
    ]
    const rides = [ride(1, 6300, 81, { enclosIndex: 2, parentColourIds: [1, 2] })]
    expect(links(rows, rides)).toEqual({ 1: 'new-1' })
  })
})
