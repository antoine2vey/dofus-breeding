import { genColorOf, genOf, SPECIES } from '@dd/core'
import type { Enclos, Meta, Mount, StatKey } from '../types'
import { focusedStats, isDone, moodFace } from '../util'

// Short labels live here; colors are derived from meta.fuelBars (single source of truth).
const STATS: { key: StatKey; label: string }[] = [
  { key: 'endurance', label: 'End' },
  { key: 'maturite', label: 'Mat' },
  { key: 'amour', label: 'Love' },
  { key: 'serenity', label: 'Ser' }
]

function StatMini({
  drago,
  stat,
  meta,
  focused
}: {
  drago: Mount
  stat: { key: StatKey; label: string }
  meta: Meta
  focused: boolean
}) {
  const value = drago.stats[stat.key]
  const isSer = stat.key === 'serenity'
  const lo = isSer ? meta.serenityMin : 0
  const hi = isSer ? meta.serenityMax : meta.statMax
  const frac = Math.max(0, Math.min(1, (value - lo) / (hi - lo)))
  const maxed = !isSer && value >= meta.statMax
  const color = meta.fuelBars.find((b) => b.target === stat.key)?.color ?? '#888'
  return (
    <div className={'stat-mini' + (focused ? ' focused' : '')}>
      <span className="sm-label" style={{ color }}>
        {stat.label}
      </span>
      <div className="hmeter stat">
        <div
          className={'hfill' + (maxed ? ' maxed' : '')}
          style={{ width: `${frac * 100}%`, background: color }}
        />
      </div>
      <span className={'sm-val' + (maxed ? ' maxed' : '')}>
        {isSer ? `${moodFace(value)} ${value}` : `${(value / 1000).toFixed(value % 1000 ? 1 : 0)}k`}
      </span>
    </div>
  )
}

function DragoRow({ drago, focus, meta }: { drago: Mount; focus: Enclos['focus']; meta: Meta }) {
  const done = isDone(focus, drago.stats, meta)
  const focusedSet = focusedStats(focus, meta)
  return (
    <div className={'drago-row' + (done ? ' done' : '') + (drago.gone ? ' gone' : '')}>
      <div className="dr-head">
        <span className="dr-species" title={SPECIES[drago.species].label}>
          {SPECIES[drago.species].icon}
        </span>
        <b className="dr-name" style={{ color: genColorOf(drago.species)[genOf(drago.species, drago.color)] }}>
          {drago.name}
        </b>
        {done && <span className="done-badge">✓</span>}
        {drago.gone && (
          <span
            className="gone-badge"
            title="Le compagnon a vu tout le troupeau en jeu sans cette monture (vendue, libérée ou en certificat)."
          >
            plus en jeu
          </span>
        )}
      </div>
      <div className="dr-stats">
        {STATS.map((s) => (
          <StatMini key={s.key} drago={drago} stat={s} meta={meta} focused={focusedSet.has(s.key)} />
        ))}
      </div>
    </div>
  )
}

export function MountPane({ enclos, meta }: { enclos: Enclos | undefined; meta: Meta }) {
  if (!enclos)
    return (
      <section className="pane">
        <div className="empty">Sélectionne un enclos.</div>
      </section>
    )
  return (
    <section className="pane">
      <div className="pane-head">
        <h2>
          {enclos.name} · Montures{' '}
          <span className="muted">
            ({enclos.mounts.length}/{meta.maxMounts})
          </span>
        </h2>
      </div>
      <div className="drago-list">
        {enclos.mounts.length === 0 && <div className="empty">Vide.</div>}
        {enclos.mounts.map((d) => (
          <DragoRow key={d.id} drago={d} focus={enclos.focus} meta={meta} />
        ))}
      </div>
    </section>
  )
}
