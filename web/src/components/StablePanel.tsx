import { genColorOf, genOf, SPECIES } from '@dd/core'
import { useState } from 'react'
import type { Dragodinde, ReproStatus } from '../types'

const STATUS_LABEL: Record<ReproStatus, string> = {
  feconde: 'Féconde',
  fertile: 'Fertile',
  sterile: 'Stérile'
}

/** A stable mount. Cross-species: colour/gen lookups are scoped to the mount's own species and a
 *  species badge prefixes the name. */
function StableChip({ m }: { m: Dragodinde }) {
  return (
    <div className={'stable-chip' + (m.keeper ? ' keeper' : '') + (m.gone ? ' gone' : '')}>
      <b className="sc-name" style={{ color: genColorOf(m.species)[genOf(m.species, m.color)] }}>
        <span className="sc-species" title={SPECIES[m.species].label}>
          {SPECIES[m.species].icon}
        </span>{' '}
        {m.name}
      </b>
      <span className="sc-meta muted">
        {m.color || '?'} · {m.sex === 'F' ? '♀' : '♂'} · {STATUS_LABEL[m.status]}
        {m.keeper ? ' · ★' : ''}
      </span>
      {m.gone && (
        <span
          className="gone-badge"
          title="Le compagnon a vu tout le troupeau en jeu sans cette monture (vendue, libérée ou en certificat)."
        >
          plus en jeu
        </span>
      )}
    </div>
  )
}

export function StablePanel({ stable }: { stable: Dragodinde[] }) {
  const [q, setQ] = useState('')
  const needle = q.trim().toLowerCase()
  const filtered = needle
    ? stable.filter(
        (m) =>
          m.name.toLowerCase().includes(needle) ||
          m.color.toLowerCase().includes(needle) ||
          STATUS_LABEL[m.status].toLowerCase().includes(needle)
      )
    : stable
  const feconde = stable.filter((m) => m.status === 'feconde').length
  return (
    <section className="pane stable-pane">
      <div className="pane-head">
        <h2>🏠 Étable</h2>
        <span className="muted">
          {stable.length} · {feconde} fécondes
        </span>
      </div>
      <input
        className="stable-search"
        placeholder="filtrer (nom, couleur, état)…"
        value={q}
        onChange={(e) => setQ(e.target.value)}
      />
      <div className="stable-chips">
        {filtered.length === 0 ? (
          <div className="empty">
            {stable.length === 0 ? 'Étable vide.' : 'Aucune correspondance.'}
          </div>
        ) : (
          filtered.map((m) => <StableChip key={m.id} m={m} />)
        )}
      </div>
    </section>
  )
}
