import {
  type Averages,
  canCraft,
  type DailyFuel,
  DEFAULT_FUEL_STEP,
  FUEL_STEPS,
  FUELS,
  type Fuel,
  type FuelStep,
  INGREDIENT_NAMES,
  priceFuel
} from '@dd/core'
import { Fragment, useState } from 'react'
import { api, type LiveFeed } from '../api'
import type { DesktopOptions, DesktopStatus } from '../desktop'
import { craftOf, dailyFuel, OverBudget, usePrices, whole } from './FuelEstimate'
import { activeBars, ago, BARS, lasting } from './liveShared'

const STEP_NAMES: Record<FuelStep, string> = {
  1: 'Extraits',
  2: 'Philtres',
  3: 'Potions',
  4: 'Élixirs'
}
const STEPS = Object.values(FUEL_STEPS)
/** What a mount needs of each stat: the measure to compare the sizes by. */
const PER_POINTS = 20_000
const MS_PER_TICK = 10_000

/** The fuel of each step: what a day costs, and the average price of everything it can come from. */
export function FuelTab({
  feed,
  status,
  now
}: {
  feed: LiveFeed
  status: DesktopStatus | null
  now: number
}) {
  const prices = usePrices()
  const [picked, setPicked] = useState<FuelStep | null>(null)
  const options = status?.options
  const current = options?.fuelStep ?? DEFAULT_FUEL_STEP
  const step = picked ?? current

  if (!prices)
    return (
      <div className="pane">
        En attente des prix moyens : ils sont lus dans Dofus, le jeu doit être ouvert.
      </div>
    )
  const averages: Averages = new Map(prices.averages)
  const craft = craftOf(prices, options)
  const active = activeBars(feed)
  const { rows, total, unknown } = dailyFuel(step, feed, prices, options)

  return (
    <div className="pane fuel">
      <div className="fuel-steps">
        {STEPS.map(({ step: s, at, to, rate }) => {
          const day = dailyFuel(s, feed, prices, options)
          return (
            <button
              type="button"
              key={s}
              className={`card ${s === step ? 'on' : ''}`}
              aria-pressed={s === step}
              onClick={() => setPicked(s)}
            >
              <span className="card-label">
                Palier {s} · {STEP_NAMES[s]}
                {s === current && ' · en cours'}
              </span>
              <span className="fuel-day">
                {day.rows.length > 0 ? whole(day.total) : '—'} <small>kamas par jour</small>
              </span>
              <span className="muted">
                {whole(PER_POINTS)} points en {lasting((PER_POINTS / rate) * MS_PER_TICK)} · jauges
                de {whole(at)} à {whole(to)}
              </span>
            </button>
          )
        })}
      </div>
      <OverBudget total={total} options={options} />
      {options && (
        <RestockNow
          options={options}
          problems={feed.problems}
          halfDay={dailyFuel(current, feed, prices, options).total / 2}
          now={now}
        />
      )}

      <h3 className="lv-h">Par jour au palier {step}</h3>
      {rows.length > 0 ? (
        <Daily rows={rows} total={total} unknown={unknown} />
      ) : (
        <p className="muted">Aucune jauge active dans les enclos en ce moment.</p>
      )}
      <p className="hint">
        Pour les jauges actives en ce moment, 24 h sur 24. Prix moyens du jeu, lus il y a{' '}
        {ago(now, prices.at)} : en hôtel de vente ils peuvent être plus hauts.
        {picked && picked !== current && ' Le palier utilisé se change dans Réglages, Automate.'}
      </p>

      <h3 className="lv-h">Tous les prix : {STEP_NAMES[step]}</h3>
      <div className="fuel-scroll">
        <table className="fuel-table">
          <thead>
            <tr>
              <th>Consommable</th>
              <th>Points</th>
              <th>Tout fait</th>
              <th>À fabriquer</th>
              <th>Les {whole(PER_POINTS)} points</th>
              <th className="fuel-parts">Ingrédients (prix de chacun)</th>
            </tr>
          </thead>
          <tbody>
            {BARS.map((bar) => (
              <Bar
                key={bar.kind}
                bar={bar}
                enclos={active[bar.kind] ?? 0}
                fuels={FUELS.filter((f) => f.bar === bar.kind && f.step === step)}
                averages={averages}
                craft={craft}
              />
            ))}
          </tbody>
        </table>
      </div>
      <p className="hint">
        En vert : le moins cher au point pour chaque jauge.
        {craft === false &&
          ' La fabrication est coupée dans les réglages : elle n’est pas retenue.'}
        {prices.jobLevel !== null && ` Niveau d’Éleveur : ${prices.jobLevel}.`}
      </p>
    </div>
  )
}

/** The companion hears the request with its next read, every 5 s; past this, it did not. */
const HEARD_MS = 60_000

/** The same trip as when a refuel runs short, started by hand. */
function RestockNow({
  options,
  problems,
  halfDay,
  now
}: {
  options: DesktopOptions
  problems: LiveFeed['problems']
  /** Estimate for the 12 h a trip brings back. */
  halfDay: number
  now: number
}) {
  const [askedAt, setAskedAt] = useState(0)
  const [error, setError] = useState('')
  const says = problems.filter((p) => p.key.startsWith('supply'))
  const away = says.some((p) => p.key === 'supply-trip')
  const on = options.automate && options.refuel && options.restock
  const asked = askedAt > 0 && !away && now - askedAt < HEARD_MS
  const ask = () =>
    api
      .restockNow()
      .then(() => {
        setAskedAt(Date.now())
        setError('')
      })
      .catch((e: Error) => setError(e.message))
  return (
    <section className="fuel-now">
      <button type="button" disabled={!on || away || asked} onClick={ask}>
        {away ? 'En route…' : asked ? 'Demandé…' : 'Ravitailler maintenant'}
      </button>
      <span className="muted">
        {on
          ? `Rapporte de quoi tenir 12 h au palier ${options.fuelStep}, soit environ ${whole(halfDay)} kamas aux prix moyens, plus de quoi remplir les jauges basses, moins ce qui est dans ton sac. Ton budget et ta réserve sont respectés.`
          : 'Active d’abord « Racheter du carburant » dans Réglages, Automate.'}
      </span>
      {says.map((p) => (
        <div key={p.key} role="status" className={`hm-alert ${p.level}`}>
          {p.text}
        </div>
      ))}
      {error && <div className="hm-alert problem">{error}</div>}
    </section>
  )
}

function Daily({ rows, total, unknown }: { rows: DailyFuel[]; total: number; unknown: boolean }) {
  return (
    <div className="fuel-scroll">
      <table className="fuel-table">
        <thead>
          <tr>
            <th>Jauge</th>
            <th>Prix pièce</th>
            <th>Quantité par jour</th>
            <th>Kamas par jour</th>
            <th className="fuel-parts">Le moins cher</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ bar, enclos, best }) => (
            <tr key={bar}>
              <td>
                {BARS.find((b) => b.kind === bar)?.label ?? bar} <small>{enclos} enclos</small>
              </td>
              <td>{best ? whole(best.unit) : '?'}</td>
              <td>{best ? whole(best.count) : '?'}</td>
              <td>{best ? whole(best.cost) : '?'}</td>
              <td className="fuel-parts">
                {best ? (
                  <>
                    {best.fuel.name}{' '}
                    <small>{best.kind === 'craft' ? 'à fabriquer' : 'à acheter'}</small>
                  </>
                ) : (
                  'prix moyen inconnu'
                )}
              </td>
            </tr>
          ))}
          <tr className="fuel-total">
            <td colSpan={3}>Total{unknown && ', sans les jauges au prix inconnu'}</td>
            <td>{whole(total)}</td>
            <td className="fuel-parts" />
          </tr>
        </tbody>
      </table>
    </div>
  )
}

function Bar({
  bar,
  enclos,
  fuels,
  averages,
  craft
}: {
  bar: (typeof BARS)[number]
  enclos: number
  fuels: Fuel[]
  averages: Averages
  craft: false | { jobLevel: number | undefined }
}) {
  const priced = fuels.map((fuel) => {
    const p = priceFuel(fuel, averages)
    const able = canCraft(fuel, craft)
    const unit = Math.min(p.bought ?? Infinity, (able ? p.crafted : undefined) ?? Infinity)
    return { fuel, ...p, able, unit, perPoint: unit / fuel.add }
  })
  const lowest = Math.min(...priced.map((p) => p.perPoint))
  return (
    <>
      <tr className="fuel-bar">
        <th colSpan={6}>
          <span className="fuel-dot" style={{ background: bar.color }} />
          {bar.label} {enclos > 0 && <small>active dans {enclos} enclos</small>}
        </th>
      </tr>
      {priced.map(({ fuel, bought, crafted, parts, able, unit, perPoint }) => {
        const best = Number.isFinite(lowest) && perPoint === lowest
        const price = (n: number | undefined, usable: boolean) => (
          <td className={best && usable && n === unit ? 'fuel-best' : ''}>
            {n === undefined ? '?' : whole(n)}
          </td>
        )
        return (
          <tr key={fuel.id}>
            <td>{fuel.name}</td>
            <td>{whole(fuel.add)}</td>
            {price(bought, true)}
            {price(crafted, able)}
            <td className={best ? 'fuel-best' : ''}>
              {Number.isFinite(perPoint) ? whole(perPoint * PER_POINTS) : '?'}
            </td>
            <td className="fuel-parts">
              {parts.map(({ itemId, each, price }, i) => (
                <Fragment key={itemId}>
                  {i > 0 && ' · '}
                  {each > 1 && `${each} × `}
                  {INGREDIENT_NAMES.get(itemId) ?? `objet ${itemId}`}{' '}
                  <b>{price === undefined ? '?' : whole(price)}</b>
                </Fragment>
              ))}
              {craft && !able && <small> · Éleveur niveau {fuel.level}</small>}
            </td>
          </tr>
        )
      })}
    </>
  )
}
