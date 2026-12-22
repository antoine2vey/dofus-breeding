import { BAR_MAX, FUEL_STEPS, type FuelStep, parseFuelStep } from '@dd/core'
import { Fragment, useState } from 'react'
import { type DesktopOptions, type DesktopStatus, desktop } from '../desktop'
import type { SpeciesMeta } from '../types'
import { lasting } from './liveShared'

const SWITCHES: { key: 'automate' | 'refuel' | 'optimakina' | 'autoInject'; label: string }[] = [
  { key: 'automate', label: 'Agir en jeu (sinon : lecture seule)' },
  { key: 'refuel', label: 'Recharger les jauges des enclos avec les extraits' },
  { key: 'optimakina', label: 'Utiliser les Optimakinas sur les plus hautes générations' },
  { key: 'autoInject', label: 'Installer le pont dans Dofus dès que le jeu est lancé' }
]

const points = (n: number) => n.toLocaleString('fr-FR')

/** What the bars do at a fuel step, and the extracts it takes. */
const stepHint = (step: FuelStep): string => {
  const { at, to, rate } = FUEL_STEPS[step]
  const extracts =
    to < BAR_MAX
      ? `Demande des extraits plafonnés à ${points(to)} au plus. S’il en manque, ceux au plafond plus haut sont utilisés.`
      : `Demande des extraits sans plafond pour dépasser ${points(at)}.`
  return `Recharge à ${points(at)}, remplit jusqu’à ${points(to)}. 20 000 points en ${lasting((20_000 / rate) * 10_000)} environ. ${extracts}`
}

/** What the companion does in the game. A change restarts it once it has ended its current action. */
export function DesktopSettings({
  status,
  species
}: {
  status: DesktopStatus
  species: SpeciesMeta[]
}) {
  // Shown at once; the status, read every few seconds, follows.
  const [options, setOptions] = useState(status.options)
  // Where the thumb is while it moves. Saving restarts the companion, so only the release saves it.
  const [dragged, setDragged] = useState<FuelStep | null>(null)
  const [error, setError] = useState('')
  const change = (patch: Partial<DesktopOptions>) => {
    const next = { ...options, ...patch }
    setOptions(next)
    desktop
      .setOptions(next)
      .then(() => setError(''))
      .catch((e) => {
        setOptions(options)
        setError(String(e))
      })
  }
  const release = () => {
    setDragged(null)
    if (dragged && dragged !== options.fuelStep) change({ fuelStep: dragged })
  }
  const step = dragged ?? options.fuelStep
  return (
    <>
      <h2>Automate</h2>
      <div className="set-list">
        <label>
          Espèce élevée{' '}
          <select value={options.species} onChange={(e) => change({ species: e.target.value })}>
            {species.map((s) => (
              <option key={s.species} value={s.species}>
                {s.icon} {s.label}
              </option>
            ))}
          </select>
        </label>
        {SWITCHES.map((s) => (
          <Fragment key={s.key}>
            <label>
              <input
                type="checkbox"
                checked={options[s.key]}
                onChange={(e) => change({ [s.key]: e.target.checked })}
              />{' '}
              {s.label}
            </label>
            {s.key === 'refuel' && (
              <div>
                <label>
                  Palier des jauges : {step}{' '}
                  <input
                    type="range"
                    min={1}
                    max={4}
                    value={step}
                    disabled={!options.refuel || !options.automate}
                    aria-describedby="fuel-step-hint"
                    onChange={(e) => setDragged(parseFuelStep(e.target.value) ?? null)}
                    onPointerUp={release}
                    onKeyUp={release}
                    onBlur={release}
                  />
                </label>
                <div id="fuel-step-hint" className="hint">
                  {stepHint(step)}
                </div>
              </div>
            )}
          </Fragment>
        ))}
      </div>
      {error && <p className="hint">{error}</p>}
    </>
  )
}
