import {
  type Averages,
  canCraft,
  cycleShares,
  type DailyFuel,
  DEFAULT_FUEL_STEPS,
  FUEL_STEPS,
  FUELS,
  type Fuel,
  type FuelCost,
  type FuelStep,
  type FuelSteps,
  INGREDIENT_NAMES,
  parseFuelSteps,
  priceFuel,
  stepOf,
  type TripPreview
} from '@dd/core'
import { Fragment, useState } from 'react'
import { api, type LiveFeed, type LivePrices } from '../api'
import type { DesktopOptions, DesktopStatus } from '../desktop'
import { craftOf, dailyFuel, OverBudget, usePrices, whole } from './FuelEstimate'
import { activeBars, ago, BARS, lasting } from './liveShared'

const STEP_NAMES: Record<FuelStep, string> = {
  1: 'Extraits',
  2: 'Philtres',
  3: 'Potions',
  4: 'Élixirs'
}
const STEPS = Object.values(FUEL_STEPS).map(({ step }) => step)
const withStep = (steps: FuelSteps, bar: number, step: FuelStep): FuelSteps =>
  parseFuelSteps(steps.map((s, kind) => (kind === bar ? step : s))) ?? steps
/** What a mount needs of each stat: the measure to compare the sizes by. */
const PER_POINTS = 20_000
const DAY_MS = 24 * 3600_000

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
  const prices = usePrices(true)
  /** The step whose prices are listed; null = each bar at its own. */
  const [picked, setPicked] = useState<FuelStep | null>(null)
  const options = status?.options
  const steps = options?.fuelSteps ?? DEFAULT_FUEL_STEPS

  if (!prices)
    return (
      <div className="pane">
        En attente des prix moyens : ils sont lus dans Dofus, le jeu doit être ouvert.
      </div>
    )
  const averages: Averages = new Map(prices.averages)
  const craft = craftOf(prices, options)
  const active = activeBars(feed)
  const { rows, total, unknown } = dailyFuel(steps, feed, prices, options)

  return (
    <div className="pane fuel">
      <OverBudget total={total} options={options} />
      {options && (
        <RestockNow options={options} problems={feed.problems} prices={prices} now={now} />
      )}

      <h3 className="lv-h">Par jour, au palier de chaque jauge</h3>
      {rows.length > 0 ? (
        <Daily
          rows={rows}
          total={total}
          unknown={unknown}
          steps={steps}
          costAt={(bar, step) =>
            dailyFuel(withStep(steps, bar, step), feed, prices, options).rows.find(
              (r) => r.bar === bar
            )?.best
          }
        />
      ) : (
        <p className="muted">Aucun enclos occupé en ce moment.</p>
      )}
      <p className="hint">
        En vert : ton réglage, à changer dans Réglages, Automate. Entre parenthèses : le prix de{' '}
        {whole(PER_POINTS)} points. Un palier plus haut donne ses points plus vite, donc en consomme
        plus par jour. Pour tes enclos occupés, qui enchaînent les cycles d’élevage 24 h sur 24.
        Prix moyens du jeu, lus il y a {ago(now, prices.at)} : en hôtel de vente ils peuvent être
        plus hauts.
      </p>

      <h3 className="lv-h">Tous les prix</h3>
      <div className="fuel-steps">
        {[null, ...STEPS].map((s) => (
          <button
            type="button"
            key={s ?? 0}
            className={s === picked ? 'on' : ''}
            aria-pressed={s === picked}
            onClick={() => setPicked(s)}
          >
            {s ? `Palier ${s} · ${STEP_NAMES[s]}` : 'Mes paliers'}
          </button>
        ))}
      </div>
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
                fuels={FUELS.filter(
                  (f) => f.bar === bar.kind && f.step === (picked ?? stepOf(steps, bar.kind).step)
                )}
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
  prices,
  now
}: {
  options: DesktopOptions
  problems: LiveFeed['problems']
  prices: LivePrices
  now: number
}) {
  const [askedAt, setAskedAt] = useState(0)
  const [error, setError] = useState('')
  const says = problems.filter((p) => p.key.startsWith('supply'))
  const away = says.some((p) => p.key === 'supply-trip')
  const on = options.automate && options.refuel && options.restock
  const asked = askedAt > 0 && !away && now - askedAt < HEARD_MS
  // Just after a change of step, the companion has not worked out the new one yet.
  const preview = prices.preview?.steps.join() === options.fuelSteps.join() ? prices.preview : null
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
          ? 'Rapporte de quoi remplir une fois chaque jauge de chaque enclos, XP comprise, dans la limite de ton budget et de ta réserve.'
          : 'Active d’abord « Racheter du carburant » dans Réglages, Automate.'}
      </span>
      {says.map((p) => (
        <div key={p.key} role="status" className={`hm-alert ${p.level}`}>
          {p.text}
        </div>
      ))}
      {error && <div className="hm-alert problem">{error}</div>}
      {!away && <Preview preview={preview} readAt={prices.at} now={now} />}
    </section>
  )
}

const itemName = (id: number) =>
  FUELS.find((f) => f.id === id)?.name ?? INGREDIENT_NAMES.get(id) ?? `objet ${id}`

/** What the trip would do if it left now, worked out by the companion with the code of the trip. */
function Preview({
  preview,
  readAt,
  now
}: {
  preview: TripPreview | null
  readAt: number
  now: number
}) {
  if (!preview) return <p className="hint fuel-wide">Aperçu du voyage : en attente du jeu.</p>
  const { bars, budgetLeft } = preview
  if (bars.length === 0)
    return (
      <p className="fuel-wide">
        S’il partait maintenant : rien à racheter, ton sac a de quoi remplir chaque jauge une fois.
      </p>
    )
  const toPay = bars.flatMap((b) => b.route?.lines ?? []).reduce((sum, l) => sum + l.cost, 0)
  return (
    <div className="fuel-wide">
      <h3 className="lv-h">S’il partait maintenant</h3>
      <div className="fuel-scroll">
        <table className="fuel-table">
          <thead>
            <tr>
              <th>Jauge</th>
              <th>Points à racheter</th>
              <th>À payer</th>
              <th className="fuel-parts">Ce qu’il ferait</th>
            </tr>
          </thead>
          <tbody>
            {bars.map(({ bar, points, route }) => (
              <tr key={bar}>
                <td>{BARS.find((b) => b.kind === bar)?.label ?? bar}</td>
                <td>{whole(points)}</td>
                <td>{route ? whole(route.lines.reduce((sum, l) => sum + l.cost, 0)) : '?'}</td>
                <td className="fuel-parts">
                  {route ? (
                    <>
                      <b>
                        {route.kind === 'craft' ? 'Fabriquer' : 'Acheter'} {whole(route.count)} ×{' '}
                        {itemName(route.fuelId)}
                      </b>
                      {route.kind === 'craft' && (
                        <div>
                          {route.lines.length > 0
                            ? `en achetant ${route.lines.map((l) => `${whole(l.count)} × ${itemName(l.itemId)}`).join(', ')}`
                            : 'avec les ingrédients de ton sac'}
                        </div>
                      )}
                    </>
                  ) : (
                    'aucun prix acceptable'
                  )}
                </td>
              </tr>
            ))}
            <tr className="fuel-total">
              <td colSpan={2}>Total estimé</td>
              <td>{whole(toPay)}</td>
              <td className="fuel-parts" />
            </tr>
          </tbody>
        </table>
      </div>
      {toPay > budgetLeft && (
        <div className="fuel-over">
          Il reste {whole(budgetLeft)} kamas à dépenser avec ton budget et ta réserve : tout ne sera
          pas acheté.
        </div>
      )}
      <p className="hint">
        Une fois chaque jauge de chaque enclos, moins ce que ton sac contient déjà. Lu il y a{' '}
        {ago(now, readAt)}, aux prix moyens. Sur place, il lit les vrais prix et peut changer de
        taille, ou acheter au lieu de fabriquer.
      </p>
    </div>
  )
}

/** What each bar costs a day at every step, the other bars staying as they are. */
function Daily({
  rows,
  total,
  unknown,
  steps,
  costAt
}: {
  rows: DailyFuel[]
  total: number
  unknown: boolean
  steps: FuelSteps
  costAt: (bar: number, step: FuelStep) => FuelCost | null | undefined
}) {
  const shares = cycleShares(steps)
  return (
    <div className="fuel-scroll">
      <table className="fuel-table">
        <thead>
          <tr>
            <th>Jauge</th>
            {STEPS.map((s) => (
              <th key={s}>
                Palier {s} · {STEP_NAMES[s]}
              </th>
            ))}
            <th className="fuel-parts">Par jour, à ton palier</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ bar, best }) => {
            const known = BARS.find((b) => b.kind === bar)
            return (
              <tr key={bar}>
                <td>
                  {known?.label ?? bar}{' '}
                  {known && <small>{lasting(shares[known.key] * DAY_MS)} par enclos</small>}
                </td>
                {STEPS.map((s) => {
                  const cost = costAt(bar, s)
                  return (
                    <td key={s} className={s === stepOf(steps, bar).step ? 'fuel-best' : ''}>
                      {cost ? whole(cost.cost) : '?'}{' '}
                      {cost && <small>({whole((cost.unit / cost.fuel.add) * PER_POINTS)})</small>}
                    </td>
                  )
                })}
                <td className="fuel-parts">
                  {best ? (
                    <>
                      {whole(best.count)} × {best.fuel.name}{' '}
                      <small>{best.kind === 'craft' ? 'à fabriquer' : 'à acheter'}</small>
                    </>
                  ) : (
                    'prix moyen inconnu'
                  )}
                </td>
              </tr>
            )
          })}
          <tr className="fuel-total">
            <td colSpan={5}>
              Total à tes paliers{unknown && ', sans les jauges au prix inconnu'} : {whole(total)}{' '}
              kamas par jour
            </td>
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
