import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  authorise,
  DEFAULT_SPENDING_LIMITS,
  EMPTY_LEDGER,
  everyBarAt,
  FUELS,
  type NoticeAbout,
  type SpendingLimits
} from '@dd/core'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createFileStore,
  createRestock,
  liftHalt,
  parseSupply,
  TRIAL_MAX_KAMAS,
  TRIAL_POINTS,
  trialTrip
} from '../packages/live/src/restock.js'
import {
  EMPTY_SUPPLY,
  type Place,
  type SupplyDeps,
  type SupplyState,
  type World
} from '../packages/live/src/supply.js'
import { readsPaused } from '../src/Alerts.js'

const HOME: Place = { x: -19, y: 2 }
const STEP = 2
const AT = 1_000_000
const LOVE = 4
const smallest = FUELS.filter((f) => f.bar === LOVE && f.step === STEP).sort(
  (a, b) => a.add - b.add
)[0]!

const pendingState = (): SupplyState => {
  const order = { itemId: smallest.id, lot: 1, price: 1000 }
  const asked = authorise(EMPTY_LEDGER, DEFAULT_SPENDING_LIMITS, order, 50_000_000, AT)
  if (!asked.ok) throw new Error('refused')
  return { ledger: asked.ledger, heldBefore: 0, away: { home: HOME, since: AT } }
}
const haltedState = (): SupplyState => {
  const { ledger } = pendingState()
  if (ledger.state.kind !== 'pending') throw new Error('not pending')
  const { purchase } = ledger.state
  const halt = { reason: 'kamas-mismatch', purchase, kamasAfter: 1, at: AT } as const
  return { ...EMPTY_SUPPLY, ledger: { ...ledger, state: { kind: 'halted', halt } } }
}

describe('the spending file', () => {
  let dir = ''
  let file = ''
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dd-spending-'))
    file = join(dir, 'spending.json')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('starts empty, then gives back what was saved and leaves nothing else', async () => {
    const store = createFileStore(file)
    expect(await store.load()).toEqual(EMPTY_SUPPLY)
    for (const state of [pendingState(), haltedState(), EMPTY_SUPPLY]) {
      await store.save(state)
      expect(await store.load()).toEqual(state)
    }
    expect(readdirSync(dir)).toEqual(['spending.json'])
  })

  it('refuses accounts it cannot read, and does not touch them', async () => {
    const good = pendingState()
    const bad = [
      '',
      '{"ledger":',
      '{}',
      'null',
      JSON.stringify({ ...good, ledger: { ...good.ledger, state: { kind: 'paid' } } }),
      JSON.stringify({ ...good, ledger: { ...good.ledger, spent: [{ at: 1, kamas: '5' }] } }),
      JSON.stringify({ ...good, away: { since: 1, home: { x: null, y: 2 } } })
    ]
    for (const text of bad) {
      expect(() => parseSupply(text)).toThrow()
      writeFileSync(file, text)
      await expect(createFileStore(file).load()).rejects.toThrow()
      expect(readFileSync(file, 'utf8')).toBe(text)
    }
  })

  it('lifts a halt, but never a purchase still waiting for its answer', async () => {
    const store = createFileStore(file)
    await store.save(haltedState())
    await liftHalt(store)
    expect((await store.load()).ledger.state.kind).toBe('open')
    await store.save(pendingState())
    await liftHalt(store)
    expect(await store.load()).toEqual(pendingState())
  })
})

/** Stands at home, and sells nothing: any purchase here is a bug. */
const setUp = (
  state: SupplyState,
  over: Partial<World> = {},
  limits: Partial<SpendingLimits> = {}
) => {
  let clock = AT
  let here = HOME
  let saved = state
  const did: string[] = []
  const said: Array<[string, string | null, string | undefined]> = []
  const abouts: Array<NoticeAbout | undefined> = []
  const world: World = {
    place: async () => here,
    busy: async () => undefined,
    travel: async (to) => {
      did.push(`travel ${to.x},${to.y}`)
      here = to
    },
    openShop: async (shop) => void did.push(`open ${shop}`),
    openWorkshop: async () => void did.push('open workshop'),
    closeWindow: async () => {},
    openPaddocks: async () => void did.push('open paddocks'),
    paddocksOpen: async () => true,
    averages: async () => new Map(FUELS.map((f) => [f.id, f.add])),
    carried: async () => new Map([[1, 1]]),
    kamas: async () => 50_000_000,
    jobLevel: async () => 200,
    offers: async () => [],
    buy: async () => {
      throw new Error('bought')
    },
    craft: async () => {
      throw new Error('crafted')
    },
    ...over
  }
  const deps: SupplyDeps = {
    world,
    store: {
      load: async () => saved,
      save: async (s) => {
        saved = s
      }
    },
    limits: { ...DEFAULT_SPENDING_LIMITS, ...limits },
    sleep: async (ms) => {
      clock += ms
    },
    now: () => clock,
    log: () => {},
    stopped: () => false
  }
  const restock = createRestock({
    deps,
    steps: everyBarAt(STEP),
    craft: true,
    notice: async (key, text, level, about) => {
      said.push([key, text, level])
      abouts.push(about)
    }
  })
  restock.observe([{ index: 1, bars: [{ kind: LOVE, value: 80_000 }], checked: [LOVE] }])
  return {
    deps,
    restock,
    did,
    said,
    abouts,
    saved: () => saved,
    wait: (ms: number) => {
      clock += ms
    }
  }
}

const sell = (offers: (id: number) => Array<{ lot: number; price: number }>, carried = 0) => {
  let kamas = 50_000_000
  const bag = new Map([
    [1, 1],
    [smallest.id, carried]
  ])
  const orders: Array<{ itemId: number; lot: number; price: number }> = []
  const t = setUp(
    { ...EMPTY_SUPPLY, ledger: { ...EMPTY_LEDGER, spent: [{ at: AT, kamas: 3599 }] } },
    {
      averages: async () =>
        new Map([
          ...FUELS.flatMap((f) => f.recipe.map(([id]) => [id, 100] as const)),
          ...FUELS.map((f) => [f.id, f.add] as const)
        ]),
      offers: async (id) => offers(id),
      kamas: async () => kamas,
      carried: async () => new Map(bag),
      buy: async (order) => {
        orders.push(order)
        kamas -= order.price
        bag.set(order.itemId, (bag.get(order.itemId) ?? 0) + order.lot)
      },
      craft: async (id, count) => {
        for (const [item, each] of FUELS.find((f) => f.id === id)!.recipe)
          bag.set(item, (bag.get(item) ?? 0) - each * count)
        bag.set(id, (bag.get(id) ?? 0) + count)
      }
    }
  )
  const spent = () => 50_000_000 - kamas
  return { ...t, orders, bag, spent }
}
const fuelOf = (id: number) => FUELS.find((f) => f.id === id)
const lots = (unit: number) => [1, 10, 100].map((lot) => ({ lot, price: lot * unit }))

describe('createRestock', () => {
  it('does nothing at the start when nothing was under way, and says nothing', async () => {
    const t = setUp(EMPTY_SUPPLY)
    t.restock.want()
    expect(t.restock.due()).toBe(false)
    expect(t.restock.recoverDue()).toBe(true)
    await t.restock.recover()
    expect(t.did).toEqual([])
    expect(t.said).toEqual([])
    expect(t.restock.due()).toBe(true)
  })

  it('brings home a character left on the way before anything else', async () => {
    const t = setUp({ ...EMPTY_SUPPLY, away: { home: { x: -18, y: 0 }, since: AT } })
    await t.restock.recover()
    expect(t.did).toEqual(['travel -18,0', 'open paddocks'])
    expect(t.saved().away).toBeNull()
    expect(t.restock.unfinished()).toBe(false)
  })

  it('stays unfinished, and tries again later, when the way home fails', async () => {
    const t = setUp(
      { ...EMPTY_SUPPLY, away: { home: { x: -18, y: 0 }, since: AT } },
      { travel: async () => {} }
    )
    await t.restock.recover()
    expect(t.restock.unfinished()).toBe(true)
    expect(t.restock.recoverDue()).toBe(false)
    expect(t.said.find(([key, text]) => key === 'supply-halt' && text)).toBeDefined()
    t.wait(3600_000)
    expect(t.restock.recoverDue()).toBe(true)
  })

  it('goes only when fuel is wanted, then rests, and says what it could not find', async () => {
    const t = setUp(EMPTY_SUPPLY)
    await t.restock.recover()
    expect(t.restock.due()).toBe(false)
    t.restock.want()
    const out = await t.restock.trip()
    expect(out.kind).toBe('back')
    expect(t.did.slice(0, 2)).toEqual(['open paddocks', 'travel -19,1'])
    expect(t.did.slice(-2)).toEqual(['travel -19,2', 'open paddocks'])
    expect(t.said[0]).toEqual(['supply-trip', expect.any(String), 'info'])
    expect(t.abouts[0]).toEqual({ kind: 'trip', craft: expect.any(Boolean), bars: [LOVE] })
    expect(t.said).toContainEqual(['supply-trip', null, undefined])
    expect(t.said.at(-1)).toEqual(['supply', expect.stringContaining('pas en vente'), undefined])
    expect(t.restock.due()).toBe(false)
    t.wait(24 * 3600_000)
    expect(t.restock.due()).toBe(true)
  })

  it('goes at once when the player asks, rest or not, and only once', async () => {
    const t = setUp(EMPTY_SUPPLY)
    await t.restock.recover()
    t.restock.want()
    await t.restock.trip()
    expect(t.restock.due()).toBe(false)
    t.restock.askNow()
    expect(t.restock.due()).toBe(true)
    await t.restock.trip()
    expect(t.restock.due()).toBe(false)
  })

  it('previews the trip it would make, without a step or a purchase', async () => {
    const { deps } = sell((id) => lots(fuelOf(id)?.add ?? 100))
    const said: string[] = []
    const restock = createRestock({
      deps,
      steps: everyBarAt(STEP),
      craft: true,
      notice: async (key) => void said.push(key)
    })
    expect(await restock.preview()).toBeUndefined()
    await restock.recover()
    restock.observe([{ index: 1, bars: [{ kind: LOVE, value: 40_000 }], checked: [LOVE] }])
    const seen = await restock.preview()
    expect(seen).toMatchObject({ steps: everyBarAt(STEP), bars: [{ bar: LOVE, points: 100_000 }] })
    expect(said).toEqual([])

    restock.askNow()
    const out = await restock.trip()
    const { route } = seen!.bars[0]!
    expect(route?.kind).toBe('craft')
    expect(out.crafted).toEqual([{ itemId: route!.fuelId, count: route!.count }])
    expect((await restock.preview())?.bars).toEqual([])
  })

  it('says so when the player asks and nothing is missing', async () => {
    const t = setUp(EMPTY_SUPPLY, { carried: async () => new Map([[smallest.id, 10_000]]) })
    await t.restock.recover()
    t.restock.askNow()
    expect((await t.restock.trip()).kind).toBe('stayed')
    expect(t.did).toEqual([])
    expect(t.said.at(-1)).toEqual([
      'supply-done',
      expect.stringContaining('rien à racheter'),
      'info'
    ])
    expect(t.restock.due()).toBe(false)
  })

  /** What the player hears: the companion sends a text only when it differs from the key's last one. */
  const heard = (said: ReadonlyArray<readonly [string, string | null, ...unknown[]]>) => {
    const last = new Map<string, string | null>()
    return said.flatMap(([key, text]) => {
      const same = (last.get(key) ?? null) === text
      last.set(key, text)
      return same || text === null ? [] : [text]
    })
  }
  const LEAVING = 'Ravitaillement en carburant en cours'

  it('says a second trip that ends just like the first', async () => {
    const t = sell((id) => (fuelOf(id) ? lots(fuelOf(id)!.add) : []))
    await t.restock.recover()
    for (let i = 0; i < 2; i++) {
      t.bag.set(smallest.id, 0)
      for (const f of FUELS) t.bag.delete(f.id)
      t.restock.askNow()
      expect(await t.restock.trip()).toMatchObject({ kind: 'back', cut: null, missing: [] })
    }
    const done = expect.stringMatching(/^Ravitaillement : acheté /)
    expect(heard(t.said)).toEqual([LEAVING, done, LEAVING, done])
    expect(heard(t.said)[1]).toBe(heard(t.said)[3])
  })

  it('says a trip cut by a restart as resumed, once however often the way home fails', async () => {
    const away = { ...EMPTY_SUPPLY, away: { home: { x: -18, y: 0 }, since: AT } }
    const t = setUp(away, { travel: async () => {} })
    await t.restock.recover()
    t.wait(3600_000)
    await t.restock.recover()
    expect(heard(t.said)).toEqual([
      'Reprise du ravitaillement interrompu',
      expect.stringContaining('Personnage resté en route')
    ])
  })

  it('announces no trip when it cannot leave', async () => {
    const t = setUp(haltedState())
    await t.restock.recover()
    t.restock.askNow()
    expect((await t.restock.trip()).kind).toBe('stayed')
    expect(heard(t.said)).toEqual([expect.stringContaining('Achats bloqués')])
  })

  describe('held back by the budget of the day', () => {
    const DAY = 24 * 3600_000
    const cheapest = FUELS.filter((f) => f.bar === LOVE && f.step === STEP)
      .map((f) => f.add)
      .sort((a, b) => a - b)[0]!
    /** `at`: when all but `left` kamas of the budget were spent. */
    const broke = (left: number, over: Partial<World> = {}, at = AT - 500_000) => {
      const { perDay } = DEFAULT_SPENDING_LIMITS
      const spent = [{ at, kamas: perDay - left }]
      return setUp({ ...EMPTY_SUPPLY, ledger: { ...EMPTY_LEDGER, spent } }, over)
    }

    it('says how many kamas are short and when the trip can pay, which is when it goes', async () => {
      const t = broke(100)
      await t.restock.recover()
      t.restock.want()
      expect((await t.restock.trip()).kind).toBe('stayed')
      expect(t.said.at(-1)).toEqual(['supply', expect.stringContaining('budget'), undefined])
      const retryAt = AT - 500_000 + DAY
      expect(t.abouts.at(-1)).toEqual({ kind: 'budget', short: cheapest - 100, retryAt })
      t.wait(retryAt - t.deps.now() - 1)
      expect(t.restock.due()).toBe(false)
      t.wait(1)
      expect(t.restock.due()).toBe(true)
    })

    it('does not take a trip tried sooner for another bar for the end of it', async () => {
      const dearLots = { offers: async (id: number) => (fuelOf(id)?.bar === LOVE ? TENS(id) : []) }
      const TENS = (id: number) => [{ lot: 10, price: 10 * fuelOf(id)!.add }]
      const t = broke(cheapest + 100, dearLots)
      t.restock.observe([
        { index: 2, bars: [{ kind: LOVE - 1, value: 80_000 }], checked: [LOVE - 1] }
      ])
      await t.restock.recover()
      t.restock.want()
      const out = await t.restock.trip()
      expect(out).toMatchObject({ kind: 'back', cut: { reason: 'limit', limit: 'per-day' } })
      expect(out.restMs).toBeLessThan(DAY / 2)
      const short = 10 * cheapest - (cheapest + 100)
      expect(t.abouts.at(-1)).toEqual({ kind: 'budget', short, retryAt: AT - 500_000 + DAY })
    })

    it('promises no time when waiting is not enough', async () => {
      const { reserve } = DEFAULT_SPENDING_LIMITS
      const poor = broke(100, { kamas: async () => reserve + 100 })
      const never = setUp(EMPTY_SUPPLY, {}, { perDay: 100 })
      for (const t of [poor, never]) {
        await t.restock.recover()
        t.restock.want()
        await t.restock.trip()
        expect(t.said.at(-1)).toEqual(['supply', expect.stringContaining('budget'), undefined])
        expect(t.abouts.at(-1)).toBeUndefined()
      }
    })
  })

  it('tells an empty stock from a bag it could not read', async () => {
    const bag = (carried: Map<number, number>) =>
      setUp(EMPTY_SUPPLY, { carried: async () => carried }).restock.outOfFuel()
    expect(await bag(new Map([[1, 5]]))).toBe(true)
    expect(await bag(new Map())).toBe(false)
    expect(await bag(new Map([[smallest.id, 1]]))).toBe(false)
  })
})

describe('trialTrip', () => {
  it('crafts 20000 points when that is cheaper, whatever is carried already', async () => {
    const t = sell((id) => lots(fuelOf(id)?.add ?? 100), 500)
    const out = await trialTrip(t.deps, everyBarAt(STEP), LOVE)
    expect(out).toMatchObject({ kind: 'back', cut: null, missing: [] })
    const made = out.crafted.reduce((n, c) => n + c.count * fuelOf(c.itemId)!.add, 0)
    expect(made).toBe(TRIAL_POINTS)
    expect(t.orders.every((o) => !fuelOf(o.itemId))).toBe(true)
    expect(t.did.at(-1)).toBe('open paddocks')
  })

  it('never spends more than its own limit, on top of what was spent that day', async () => {
    const t = sell((id) => (fuelOf(id) ? lots(1.4 * fuelOf(id)!.add) : []))
    const out = await trialTrip(t.deps, everyBarAt(STEP), LOVE)
    expect(out.kind).toBe('back')
    expect(t.spent()).toBeGreaterThan(0)
    expect(t.spent()).toBeLessThanOrEqual(TRIAL_MAX_KAMAS)
  })

  it('buys nothing at an abnormal price', async () => {
    const t = sell((id) => lots(fuelOf(id) ? 2 * fuelOf(id)!.add : 1000))
    expect((await trialTrip(t.deps, everyBarAt(STEP), LOVE)).kind).toBe('back')
    expect(t.orders).toEqual([])
  })
})

it('hides the silence of the game during a trip, but not for ever', () => {
  expect(readsPaused(undefined, AT)).toBe(false)
  expect(readsPaused({ at: AT }, AT + 20 * 60_000)).toBe(true)
  expect(readsPaused({ at: AT }, AT + 60 * 60_000)).toBe(false)
})
