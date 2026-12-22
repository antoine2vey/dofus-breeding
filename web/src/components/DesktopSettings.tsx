import { useState } from 'react'
import { type DesktopOptions, type DesktopStatus, desktop } from '../desktop'
import type { SpeciesMeta } from '../types'

const SWITCHES: { key: 'automate' | 'refuel' | 'optimakina' | 'autoInject'; label: string }[] = [
  { key: 'automate', label: 'Agir en jeu (sinon : lecture seule)' },
  { key: 'refuel', label: 'Recharger les jauges des enclos avec les extraits' },
  { key: 'optimakina', label: 'Utiliser les Optimakinas sur les plus hautes générations' },
  { key: 'autoInject', label: 'Installer le pont dans Dofus dès que le jeu est lancé' }
]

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
          <label key={s.key}>
            <input
              type="checkbox"
              checked={options[s.key]}
              onChange={(e) => change({ [s.key]: e.target.checked })}
            />{' '}
            {s.label}
          </label>
        ))}
      </div>
      {error && <p className="hint">{error}</p>}
    </>
  )
}
