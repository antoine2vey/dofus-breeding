import { CYCLE_SHARE, type DailyFuel, estimateFuel, type FuelStep } from '@dd/core'
import { useEffect, useState } from 'react'
import { api, type LiveFeed, type LivePrices } from '../api'
import type { DesktopOptions } from '../desktop'
import { BARS } from './liveShared'

const PRICES_EVERY_MS = 60_000
const WATCHED_EVERY_MS = 5_000
export const whole = (n: number) => Math.round(n).toLocaleString('fr-FR')

/** The game's average prices, as the companion last sent them. `watch`: keep them fresh. */
export const usePrices = (watch: boolean): LivePrices | null => {
  const [prices, setPrices] = useState<LivePrices | null>(null)
  useEffect(() => {
    const load = () =>
      api
        .livePrices(watch)
        .then(setPrices)
        .catch(() => {})
    void load()
    const t = setInterval(load, watch ? WATCHED_EVERY_MS : PRICES_EVERY_MS)
    return () => clearInterval(t)
  }, [watch])
  return prices
}

type Restocking = Pick<DesktopOptions, 'restock' | 'craft' | 'dailyBudget'>
/** What the app itself may do: it crafts unless the player told it to only buy. */
export const craftOf = (prices: LivePrices, options: Restocking | undefined) =>
  options?.restock && !options.craft ? (false as const) : { jobLevel: prices.jobLevel ?? undefined }

/** Bar kind → part of the day an enclos has it on. */
const SHARES = BARS.map(({ kind, key }) => [kind, CYCLE_SHARE[key]] as const)

/** A day of fuel at this step for the occupied enclos, each going through its breeding cycles. */
export const dailyFuel = (
  step: FuelStep,
  feed: LiveFeed,
  prices: LivePrices,
  options: Restocking | undefined
): { rows: DailyFuel[]; total: number; unknown: boolean } => {
  const enclos = feed.enclos.filter((e) => e.mountIds.length > 0).length
  const rows = estimateFuel({
    step,
    active: Object.fromEntries(SHARES.map(([kind, share]) => [kind, share * enclos])),
    averages: new Map(prices.averages),
    craft: craftOf(prices, options)
  })
  return {
    rows,
    total: rows.reduce((sum, { best }) => sum + (best?.cost ?? 0), 0),
    unknown: rows.some(({ best }) => !best)
  }
}

export function OverBudget({ total, options }: { total: number; options: Restocking | undefined }) {
  if (!options?.restock || total <= options.dailyBudget) return null
  return (
    <div className="fuel-over">
      Plus que ton budget par 24 h ({whole(options.dailyBudget)} kamas) : les achats s’arrêteront
      avant.
    </div>
  )
}

/** In the settings, next to the step: its cost in one line. The rest is in the Carburant tab. */
export function FuelEstimate({
  step,
  options,
  feed
}: {
  step: FuelStep
  options: Restocking
  feed: LiveFeed | null
}) {
  const prices = usePrices(false)
  if (!feed || !prices) return null
  const { rows, total, unknown } = dailyFuel(step, feed, prices, options)
  if (rows.length === 0) return null
  return (
    <div>
      Coût estimé : <b>{whole(total)} kamas</b> par jour
      {unknown && ', sans les jauges au prix inconnu'}{' '}
      <span className="hint">(détail dans l’onglet Carburant)</span>
      <OverBudget total={total} options={options} />
    </div>
  )
}
