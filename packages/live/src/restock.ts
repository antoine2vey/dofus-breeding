// When the supply trip runs, for how much fuel, and where its accounts are kept.

import { readFile, rename, writeFile } from 'node:fs/promises'
import {
  type BridgeOpenPaddock,
  type Extract,
  FUELS,
  type FuelSteps,
  isLot,
  isPrice,
  isUsedAt,
  type NoticeAbout,
  type Purchase,
  refillNeed,
  resume,
  type TripPreview
} from '@dd/core'
import type { Notices } from './notice.js'
import {
  EMPTY_SUPPLY,
  previewTrip,
  recover,
  type SupplyDeps,
  type SupplyOrder,
  type SupplyOutcome,
  type SupplyState,
  supply,
  supplyText
} from './supply.js'

type Json = Record<string, unknown>
const isObject = (x: unknown): x is Json => typeof x === 'object' && x !== null && !Array.isArray(x)
const isCount = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0
const isTime = (x: unknown) => isCount(x)
const isPending = (x: unknown) =>
  isObject(x) &&
  isCount(x.id) &&
  isCount(x.itemId) &&
  isLot(x.lot as number) &&
  isPrice(x.price as number) &&
  isTime(x.at) &&
  isCount(x.kamas)
const isLedgerState = (x: unknown) => {
  if (!isObject(x)) return false
  if (x.kind === 'open') return true
  if (x.kind === 'pending') return isPending(x.purchase)
  return (
    x.kind === 'halted' &&
    isObject(x.halt) &&
    x.halt.reason === 'kamas-mismatch' &&
    isPending(x.halt.purchase) &&
    isCount(x.halt.kamasAfter) &&
    isTime(x.halt.at)
  )
}

/** Throws on anything unexpected: accounts we cannot read must stop the purchases, not reset them. */
export const parseSupply = (text: string): SupplyState => {
  const x: unknown = JSON.parse(text)
  const ledger = isObject(x) ? x.ledger : undefined
  const away = isObject(x) ? x.away : undefined
  const ok =
    isObject(x) &&
    isCount(x.heldBefore) &&
    isObject(ledger) &&
    isCount(ledger.nextId) &&
    Array.isArray(ledger.spent) &&
    ledger.spent.every((s) => isObject(s) && isTime(s.at) && isCount(s.kamas)) &&
    isLedgerState(ledger.state) &&
    (away === null ||
      (isObject(away) &&
        isTime(away.since) &&
        isObject(away.home) &&
        Number.isSafeInteger(away.home.x) &&
        Number.isSafeInteger(away.home.y)))
  if (!ok) throw new Error('fichier des dépenses illisible')
  return x as unknown as SupplyState
}

export const createFileStore = (file: string): SupplyDeps['store'] => ({
  async load() {
    let text: string
    try {
      text = await readFile(file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return EMPTY_SUPPLY
      throw err
    }
    return parseSupply(text)
  },
  async save(state) {
    // A cut while writing must leave the old accounts whole.
    await writeFile(`${file}.tmp`, JSON.stringify(state), { flush: true })
    await rename(`${file}.tmp`, file)
  }
})

/** The fuels among what is carried, as the refuel planner takes them. */
export const fuelsOf = (carried: ReadonlyMap<number, number>): Extract[] =>
  FUELS.flatMap(({ id, bar, add, cap }) => {
    const qty = carried.get(id) ?? 0
    return qty > 0 ? [{ id, bar, add, cap, qty }] : []
  })

/** Only when time alone frees enough of the budget. The trip may rest longer than that, or be tried
 *  sooner for another bar: `retryAt` is when it can both go and pay. */
const budgetOf = ({ kind, cut, restMs }: SupplyOutcome, now: number): NoticeAbout | undefined =>
  kind !== 'stranded' && cut?.reason === 'limit' && cut.freeAt !== undefined
    ? {
        kind: 'budget',
        short: Math.max(1, Math.ceil(cut.price - cut.available)),
        retryAt: Math.max(cut.freeAt, now + restMs)
      }
    : undefined

/** The backend knows this key: no game read is expected while it is up. */
export const TRIP_NOTICE = 'supply-trip'
export const NOTICE_KEYS = [TRIP_NOTICE, 'supply-halt', 'supply', 'supply-done'] as const

export interface RestockOptions {
  readonly deps: SupplyDeps
  readonly steps: FuelSteps
  readonly craft: boolean
  readonly notice: Notices
}

export const createRestock = ({ deps, steps, craft, notice }: RestockOptions) => {
  const seen = new Map<number, BridgeOpenPaddock>()
  let wanted = false
  /** The player asked for this trip: it answers even when there is nothing to do. */
  let asked = false
  let restUntil = 0
  /** Something of an earlier run may be under way: nothing else in game before it is ended. */
  let unfinished = true
  let stranded = false

  const say = async (out: SupplyOutcome) => {
    const text = supplyText(out)
    const alarming = out.kind === 'stranded' || out.cut?.reason === 'halted'
    const gained = out.bought.length + out.crafted.length > 0
    const key = alarming
      ? 'supply-halt'
      : gained && !out.cut && out.missing.length === 0
        ? 'supply-done'
        : 'supply'
    await notice(TRIP_NOTICE, null)
    for (const k of ['supply-halt', 'supply', 'supply-done']) if (k !== key) await notice(k, null)
    await notice(key, text, key === 'supply-done' ? 'info' : undefined, budgetOf(out, deps.now()))
    if (text) deps.log(`supply: ${text}`)
  }
  /** The last trip's result is over too: the same one again is news. */
  const underWay = async (text: string, about?: NoticeAbout) => {
    await notice(TRIP_NOTICE, text, 'info', about)
    await notice('supply-done', null)
  }
  const run = async (what: () => Promise<SupplyOutcome>): Promise<SupplyOutcome> => {
    const out = await what()
    stranded = out.kind === 'stranded'
    unfinished = stranded
    restUntil = deps.now() + out.restMs
    await say(out)
    return out
  }

  const orderNow = (): SupplyOrder => {
    const paddocks = [...seen.values()]
    return { steps, craft, needs: (carried) => refillNeed(steps, paddocks, carried) }
  }

  return {
    /** What `trip` would do now; undefined = not known yet, or a trip is under way. */
    preview: async (): Promise<TripPreview | undefined> => {
      if (seen.size === 0 || unfinished) return undefined
      const { bars, budgetLeft } = await previewTrip(deps, orderNow())
      return {
        steps,
        budgetLeft,
        bars: bars.map(({ bar, points, route }) => ({
          bar,
          points,
          route: route && {
            kind: route.kind,
            fuelId: route.fuel.id,
            count: route.count,
            cost: Math.round(route.cost),
            lines: route.lines.map(({ itemId, count, cost }) => ({
              itemId,
              count,
              cost: Math.round(cost)
            }))
          }
        }))
      }
    },
    /** Bars as last read; the trip buys for all the paddocks. */
    observe: (paddocks: ReadonlyArray<BridgeOpenPaddock>) => {
      for (const p of paddocks) seen.set(p.index, p)
    },
    want: () => {
      wanted = true
    },
    /** The player's own request does not wait for the rest after an earlier trip. */
    askNow: () => {
      wanted = true
      asked = true
      restUntil = 0
    },
    /** The inventory panel listed no fuel: is there really none left? */
    outOfFuel: async () => {
      const carried = await deps.world.carried()
      return carried.size > 0 && fuelsOf(carried).length === 0
    },
    /** The game restarted: a trip may have been cut. */
    reset: () => {
      unfinished = true
      restUntil = 0
    },
    recoverDue: () => unfinished && deps.now() >= restUntil,
    unfinished: () => unfinished,
    /** Nothing under way = nothing said and nothing done. */
    recover: async (): Promise<void> => {
      const state = await deps.store.load().catch(() => undefined)
      const { away, ledger } = state ?? { away: null, ledger: undefined }
      if (!away && ledger?.state.kind !== 'pending') {
        unfinished = false
        return
      }
      // Tried again every 10 min while stranded, which is said already.
      if (!stranded) await underWay('Reprise du ravitaillement interrompu')
      await run(() => recover(deps))
    },
    due: () => wanted && !unfinished && seen.size > 0 && deps.now() >= restUntil,
    /** A trip is wanted and will be tried within this long. */
    dueWithin: (ms: number) => wanted && restUntil - deps.now() <= ms,
    trip: async (): Promise<SupplyOutcome> => {
      const order = orderNow()
      // Said on the way out, not when asked: a trip that cannot leave is tried again every few min.
      const leaving: SupplyDeps['leaving'] = (trip) =>
        underWay('Ravitaillement en carburant en cours', { kind: 'trip', ...trip })
      const out = await run(() => supply({ ...deps, leaving }, order))
      wanted = out.cut !== null || out.missing.length > 0
      if (asked && out.kind === 'stayed' && supplyText(out) === null)
        await notice(
          'supply-done',
          'Ravitaillement : rien à racheter, le sac a de quoi remplir chaque jauge une fois.',
          'info'
        )
      asked = false
      return out
    }
  }
}
export type Restock = ReturnType<typeof createRestock>

/** Run while the purchases are switched off: switching them back on is the user's word that the halt
 *  was looked into. */
export const liftHalt = async (store: SupplyDeps['store']) => {
  const state = await store.load()
  if (state.ledger.state.kind === 'halted')
    await store.save({ ...state, ledger: resume(state.ledger) })
}

/** A trial never spends more than this in all, whatever the user's own limits. */
export const TRIAL_MAX_KAMAS = 20_000
export const TRIAL_POINTS = 20_000
const TRIAL_MAX_LOT = 10

/** One whole trip for a little fuel, whatever is carried already: prices, choice, purchases, craft. */
export const trialTrip = async (deps: SupplyDeps, steps: FuelSteps, bar: number) => {
  const { world, store, limits, now } = deps
  const sizes = FUELS.filter((f) => f.bar === bar && isUsedAt(steps)(f))
  const pointsIn = (carried: ReadonlyMap<number, number>) =>
    sizes.reduce((points, f) => points + f.add * (carried.get(f.id) ?? 0), 0)
  const before = pointsIn(await world.carried())
  const spentToday = (await store.load()).ledger.spent
    .filter(({ at }) => now() - at < 24 * 3600_000)
    .reduce((kamas, s) => kamas + s.kamas, 0)
  const buy = async (purchase: Purchase) => {
    if (purchase.lot > TRIAL_MAX_LOT) throw new Error(`lot of ${purchase.lot} refused`)
    await world.buy(purchase)
  }
  return supply(
    {
      ...deps,
      world: { ...world, buy },
      limits: {
        perPurchase: Math.min(limits.perPurchase, TRIAL_MAX_KAMAS),
        perDay: Math.min(limits.perDay, spentToday + TRIAL_MAX_KAMAS),
        reserve: limits.reserve
      }
    },
    {
      steps,
      craft: true,
      needs: (carried) => [{ bar, points: TRIAL_POINTS - (pointsIn(carried) - before) }]
    }
  )
}

export const describeRestock = (craft: boolean, limits: SupplyDeps['limits']) =>
  ` · restocking fuel by itself (${craft ? 'buy or craft' : 'buy only'}, ${limits.perDay} kamas a day at most, ${limits.reserve} kept)`
