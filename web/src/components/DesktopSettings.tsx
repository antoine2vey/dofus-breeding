import { type FuelSteps, parseFuelSteps, stepOf } from '@dd/core'
import { Fragment, useState } from 'react'
import type { LiveFeed } from '../api'
import { type DesktopOptions, type DesktopStatus, desktop } from '../desktop'
import type { SpeciesMeta } from '../types'
import { dailyFuel, FuelEstimate, usePrices, whole } from './FuelEstimate'
import { BARS, lasting } from './liveShared'

const SWITCHES: {
  key: 'automate' | 'refuel' | 'optimakina' | 'autoInject' | 'autoRestart' | 'autoPause'
  label: string
  hint?: string
}[] = [
  { key: 'automate', label: 'Agir en jeu (sinon : lecture seule)' },
  { key: 'refuel', label: 'Recharger les jauges des enclos avec les extraits' },
  { key: 'optimakina', label: 'Utiliser les Optimakinas sur les plus hautes générations' },
  { key: 'autoInject', label: 'Installer le pont dans Dofus dès que le jeu est lancé' },
  { key: 'autoRestart', label: 'Relancer Dofus quand il est gelé depuis 3 min' },
  {
    key: 'autoPause',
    label: 'Déconnecter le personnage pendant les longues phases (endurance + maturité, amour)',
    hint: 'Il recharge d’abord les jauges, et rachète du carburant si le rachat est activé. Il revient seul quand un enclos a fini sa phase. Demande l’installation automatique du pont.'
  }
]

/** One step for each bar. A change is shown while the slider moves, and saved when it is let go. */
function GaugeSteps({
  options,
  feed,
  onSave
}: {
  options: DesktopOptions
  feed: LiveFeed | null
  onSave: (steps: FuelSteps) => void
}) {
  const [unsaved, setUnsaved] = useState<FuelSteps | null>(null)
  const prices = usePrices(false)
  const steps = unsaved ?? options.fuelSteps
  const save = () => {
    setUnsaved(null)
    if (unsaved && unsaved.join() !== options.fuelSteps.join()) onSave(unsaved)
  }
  const rows = feed && prices ? dailyFuel(steps, feed, prices, options).rows : []
  return (
    <>
      <div className="gauge-steps">
        {BARS.map(({ kind, label }) => {
          const { step, at, to, rate } = stepOf(steps, kind)
          const cost = rows.find((r) => r.bar === kind)?.best?.cost
          return (
            <Fragment key={kind}>
              <label htmlFor={`fuel-step-${kind}`}>{label}</label>
              <input
                id={`fuel-step-${kind}`}
                type="range"
                min={1}
                max={4}
                value={step}
                disabled={!options.refuel || !options.automate}
                aria-describedby={`fuel-step-${kind}-hint`}
                onChange={(e) =>
                  setUnsaved(
                    parseFuelSteps(steps.map((s, bar) => (bar === kind ? e.target.value : s))) ??
                      null
                  )
                }
                onPointerUp={save}
                onKeyUp={save}
                onBlur={save}
              />
              <span id={`fuel-step-${kind}-hint`}>
                Palier {step}{' '}
                <span className="hint">
                  {whole(at)} à {whole(to)} · 20 000 points en {lasting((20_000 / rate) * 10_000)}
                  {cost !== undefined && ` · ${whole(cost)} kamas par jour`}
                </span>
              </span>
            </Fragment>
          )
        })}
      </div>
      <div className="hint">
        Chaque jauge est rechargée au premier nombre, jusqu’au deuxième. Endurance et Maturité
        tournent ensemble : la plus lente des deux donne la durée. L’XP ne ralentit jamais
        l’élevage.
      </div>
      <FuelEstimate steps={steps} options={options} feed={feed} prices={prices} />
    </>
  )
}

/** A kamas amount, saved when the field is left. */
function Kamas(props: { label: string; value: number; onSave: (n: number) => void }) {
  const [text, setText] = useState(String(props.value))
  const save = () => {
    const n = Number(text)
    if (text.trim() && Number.isSafeInteger(n) && n >= 0) {
      if (n !== props.value) props.onSave(n)
    } else setText(String(props.value))
  }
  return (
    <label>
      {props.label}{' '}
      <input
        type="number"
        min={0}
        step={100_000}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={save}
      />
    </label>
  )
}

/** What the companion does in the game. A change restarts it once it has ended its current action. */
export function DesktopSettings({
  status,
  species,
  feed
}: {
  status: DesktopStatus
  species: SpeciesMeta[]
  feed: LiveFeed | null
}) {
  // Shown at once; the status, read every few seconds, follows.
  const [options, setOptions] = useState(status.options)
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
                disabled={s.key === 'autoPause' && !options.autoInject}
                onChange={(e) => change({ [s.key]: e.target.checked })}
              />{' '}
              {s.label}
            </label>
            {s.hint && <div className="hint">{s.hint}</div>}
            {s.key === 'refuel' && (
              <div>
                <GaugeSteps
                  options={options}
                  feed={feed}
                  onSave={(fuelSteps) => change({ fuelSteps })}
                />
                {options.refuel && options.automate && (
                  <>
                    <label>
                      <input
                        type="checkbox"
                        checked={options.restock}
                        onChange={(e) => change({ restock: e.target.checked })}
                      />{' '}
                      Racheter du carburant quand il en manque (dépense des kamas)
                    </label>
                    {options.restock && (
                      <>
                        <label>
                          <input
                            type="checkbox"
                            checked={options.craft}
                            onChange={(e) => change({ craft: e.target.checked })}
                          />{' '}
                          Fabriquer quand c’est moins cher qu’acheter
                        </label>
                        <Kamas
                          label="Budget par 24 h"
                          value={options.dailyBudget}
                          onSave={(dailyBudget) => change({ dailyBudget })}
                        />
                        <Kamas
                          label="Kamas à toujours garder"
                          value={options.kamasReserve}
                          onSave={(kamasReserve) => change({ kamasReserve })}
                        />
                        <div className="hint">
                          Le personnage quitte l’enclos, va aux hôtels de vente puis revient. Un
                          prix très au-dessus du prix moyen est refusé.
                        </div>
                      </>
                    )}
                  </>
                )}
              </div>
            )}
          </Fragment>
        ))}
      </div>
      {error && <p className="hint">{error}</p>}
    </>
  )
}
