import { SPECIES } from '@dd/core'
import type { Bar, Enclos, Meta } from '../types'
import {
  barEtaToMaxSec,
  barNeeded,
  enclosDoneCount,
  etaNextStepSec,
  FUEL_MAX,
  FUEL_STEP_TOPS,
  fmtEta,
  focusLabels,
  nextStepLabel,
  rateFor
} from '../util'

function FuelMeter({ value, color, active }: { value: number; color: string; active: boolean }) {
  return (
    <div className={'hmeter fuel' + (active ? '' : ' inactive')}>
      {FUEL_STEP_TOPS.map((t) => (
        <div key={t} className="htick" style={{ left: `${(t / FUEL_MAX) * 100}%` }} />
      ))}
      <div className="hfill" style={{ width: `${(value / FUEL_MAX) * 100}%`, background: color }} />
    </div>
  )
}

function FuelRow({ bar, enclos, meta }: { bar: Bar; enclos: Enclos; meta: Meta }) {
  const checked = enclos.focus.includes(bar.key)
  const ticking = checked && barNeeded(bar, enclos, meta)
  const frozen = checked && !ticking
  const value = enclos.fuel[bar.key]
  const rate = rateFor(value)
  const etaMax = ticking ? barEtaToMaxSec(bar, enclos, meta, meta.tickMs) : null
  const etaStep = ticking ? etaNextStepSec(value, meta.tickMs) : null
  return (
    <div className="fuel-cell">
      <div className="fuel-row">
        <span className="chk" title={checked ? 'Jauge activée' : 'Jauge désactivée'}>
          {checked ? '●' : '○'}
        </span>
        <span className="fuel-label" style={{ color: bar.color }}>
          {bar.label}
        </span>
        <FuelMeter value={value} color={bar.color} active={ticking} />
        <span className="num">{value.toLocaleString()}</span>
        <span className="fuel-rate">
          {frozen ? '✓max' : ticking && rate > 0 ? (bar.sign < 0 ? '-' : '+') + rate : ''}
        </span>
      </div>
      {ticking && (
        <div className="fuel-eta">
          <span title="Time until the bar passes the next step down">
            ↓ {nextStepLabel(value)} in {fmtEta(etaStep)}
          </span>
          {etaMax != null && (
            <span title="Time until every mount maxes this stat (bar freezes)">
              {' · '}⚑ max in {fmtEta(etaMax)}
            </span>
          )}
        </div>
      )}
    </div>
  )
}

function EnclosRow({
  e,
  active,
  meta,
  onSelect
}: {
  e: Enclos
  active: boolean
  meta: Meta
  onSelect: (id: number) => void
}) {
  const done = enclosDoneCount(e, meta)
  const full = e.mounts.length >= meta.maxMounts
  // Distinct species icons present in this enclos (cross-species: don't hardcode 🐉).
  const icons = [...new Set(e.mounts.map((m) => SPECIES[m.species].icon))].join('')
  return (
    <button className={'enclos-row' + (active ? ' active' : '')} onClick={() => onSelect(e.id)}>
      <span className="er-name">{e.name}</span>
      <span className="er-meta">
        <span className={full ? 'er-full' : ''}>
          {e.mounts.length}/{meta.maxMounts}
          {icons}
        </span>
        {done > 0 && <span className="er-done"> · {done}✓</span>}
      </span>
      <span className="er-focus">{focusLabels(e.focus, meta).join(' + ') || '—'}</span>
    </button>
  )
}

export function EnclosPane({
  enclos,
  activeId,
  meta,
  onSelect
}: {
  enclos: Enclos[]
  activeId: number | null
  meta: Meta
  onSelect: (id: number) => void
}) {
  const active = enclos.find((e) => e.id === activeId)
  return (
    <section className="pane">
      <div className="pane-head">
        <h2>Enclosures</h2>
      </div>

      <div className="enclos-list">
        {enclos.map((e) => (
          <EnclosRow key={e.id} e={e} active={e.id === activeId} meta={meta} onSelect={onSelect} />
        ))}
      </div>

      {active && (
        <div className="carburant">
          <div className="carb-head">
            <b className="carb-name">{active.name}</b>
          </div>
          <div className="carb-hint">Jauges du jeu (● activée) — le compagnon les règle et les recharge</div>
          {meta.fuelBars.map((bar) => (
            <FuelRow key={bar.key} bar={bar} enclos={active} meta={meta} />
          ))}
        </div>
      )}
    </section>
  )
}
