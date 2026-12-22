import type { Species } from '@dd/core'
import { genColorOf, genOf, SPECIES } from '@dd/core'
import { useMemo } from 'react'
import { api } from '../api'
import type { Dragodinde, Enclos, ReproStatus, Sex } from '../types'
import { useMutation } from '../useMutation'
import { useSearchParamState, useStringParam } from '../useSearchParamState'

// In-game reproduction states, ordered most→least useful for breeding.
const STATUS: { value: ReproStatus; label: string }[] = [
  { value: 'feconde', label: 'Féconde' },
  { value: 'fertile', label: 'Fertile' },
  { value: 'sterile', label: 'Stérile' }
]

interface Mount extends Dragodinde {
  enclosName: string // "Étable" or the enclos name (location label)
}

export function HerdTab({
  enclos,
  stable,
  onChanged
}: {
  enclos: Enclos[]
  stable: Dragodinde[]
  onChanged: () => void
}) {
  const mounts: Mount[] = useMemo(() => {
    const inEnclos = enclos.flatMap((e) => e.mounts.map((d) => ({ ...d, enclosName: e.name })))
    const inStable = stable.map((d) => ({ ...d, enclosName: 'Étable' }))
    return [...inStable, ...inEnclos]
  }, [enclos, stable])

  // Cross-species filter palette: the colours actually present in the herd (each scoped to its own
  // species), so the "couleur" filter stays correct across mixed species. Sorted by gen then name.
  const herdColors = useMemo(() => {
    const seen = new Map<string, { color: string; species: Species }>()
    for (const m of mounts) {
      if (m.color && !seen.has(m.color)) seen.set(m.color, { color: m.color, species: m.species })
    }
    return [...seen.values()].sort(
      (a, b) =>
        genOf(a.species, a.color) - genOf(b.species, b.color) || a.color.localeCompare(b.color)
    )
  }, [mounts])

  // Filters live in the URL query string, so a refresh / shared link keeps the same view.
  const [fText, setFText] = useStringParam('q', '')
  const [fColor, setFColor] = useStringParam('color', '')
  const [fGen, setFGen] = useSearchParamState<number | ''>(
    'gen',
    '',
    (raw) => (raw === '' ? '' : Number(raw)),
    (v) => (v === '' ? null : String(v))
  )
  const [fSex, setFSex] = useStringParam<Sex | ''>('sex', '')
  const [fStatus, setFStatus] = useStringParam<ReproStatus | ''>('status', '')
  const [fKeeper, setFKeeper] = useStringParam<'' | 'yes' | 'no'>('keeper', '')
  const [fLieu, setFLieu] = useSearchParamState<number | 'stable' | ''>(
    'lieu',
    '',
    (raw) => (raw === 'stable' ? 'stable' : Number(raw)),
    (v) => (v === '' ? null : String(v))
  )
  const { busy, run } = useMutation(onChanged)
  // Keeper is the app's own flag (the copy the engine never breeds); every other fact comes from
  // the game reads.
  const setKeeper = (id: number, keeper: boolean) => run(api.patchDragodinde(id, { keeper }))

  // Only FÉCONDE mounts can breed now; FERTILE ones still need their gauges raised.
  const fecondeMounts = mounts.filter((m) => m.status === 'feconde')

  // ── Filtering + selection ──────────────────────────────────────────────
  const needle = fText.trim().toLowerCase()
  const filtered = mounts.filter((m) => {
    if (needle && !m.name.toLowerCase().includes(needle)) return false
    if (fColor && m.color !== fColor) return false
    if (fGen !== '' && genOf(m.species, m.color) !== fGen) return false
    if (fSex && m.sex !== fSex) return false
    if (fStatus && m.status !== fStatus) return false
    if (fKeeper === 'yes' && !m.keeper) return false
    if (fKeeper === 'no' && m.keeper) return false
    if (fLieu === 'stable' && m.enclosId !== null) return false
    if (typeof fLieu === 'number' && m.enclosId !== fLieu) return false
    return true
  })
  const clearFilters = () => {
    setFText('')
    setFColor('')
    setFGen('')
    setFSex('')
    setFStatus('')
    setFKeeper('')
    setFLieu('')
  }

  return (
    <div className="pane planner">
      <div className="pane-head">
        <h2>🐴 Stock</h2>
        <span className="muted">
          {mounts.length} monture(s) · {fecondeMounts.length} fécondes
        </span>
      </div>

      {/* Herd list */}
      <div className="policy-head" style={{ marginTop: 16 }}>
        <span>Toutes les montures</span>
        <span className="muted">
          {filtered.length}/{mounts.length}
        </span>
      </div>

      {/* Filter bar */}
      <div className="filter-bar">
        <input
          type="text"
          placeholder="nom…"
          value={fText}
          onChange={(e) => setFText(e.target.value)}
        />
        <select value={fColor} onChange={(e) => setFColor(e.target.value)}>
          <option value="">couleur : toutes</option>
          {herdColors.map((c) => (
            <option key={c.color} value={c.color}>
              {SPECIES[c.species].icon} {c.color}
            </option>
          ))}
        </select>
        <select
          value={fGen}
          onChange={(e) => setFGen(e.target.value === '' ? '' : Number(e.target.value))}
        >
          <option value="">gén : toutes</option>
          {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((g) => (
            <option key={g} value={g}>
              gén {g}
            </option>
          ))}
        </select>
        <select value={fSex} onChange={(e) => setFSex(e.target.value as Sex | '')}>
          <option value="">sexe : tous</option>
          <option value="F">♀</option>
          <option value="M">♂</option>
        </select>
        <select value={fStatus} onChange={(e) => setFStatus(e.target.value as ReproStatus | '')}>
          <option value="">état : tous</option>
          {STATUS.map((s) => (
            <option key={s.value} value={s.value}>
              {s.label}
            </option>
          ))}
        </select>
        <select value={fKeeper} onChange={(e) => setFKeeper(e.target.value as '' | 'yes' | 'no')}>
          <option value="">keeper : tous</option>
          <option value="yes">keeper ★</option>
          <option value="no">non‑keeper</option>
        </select>
        <select
          value={fLieu === '' ? '' : String(fLieu)}
          onChange={(e) =>
            setFLieu(
              e.target.value === ''
                ? ''
                : e.target.value === 'stable'
                  ? 'stable'
                  : Number(e.target.value)
            )
          }
        >
          <option value="">lieu : tous</option>
          <option value="stable">🏠 Étable</option>
          {enclos.map((e) => (
            <option key={e.id} value={e.id}>
              {e.name}
            </option>
          ))}
        </select>
        <button type="button" className="mini ghost" onClick={clearFilters}>
          réinitialiser
        </button>
      </div>

      {mounts.length === 0 ? (
        <div className="muted small">Aucune monture — le compagnon les lit dans le jeu.</div>
      ) : filtered.length === 0 ? (
        <div className="muted small">Aucune monture ne correspond aux filtres.</div>
      ) : (
        <div className="herd-table-wrap">
          <table className="herd-table">
            <thead>
              <tr>
                <th className="ctr">Esp.</th>
                <th>Nom</th>
                <th>Couleur</th>
                <th>Gén</th>
                <th>Sexe</th>
                <th>État</th>
                <th>Keeper</th>
                <th>Lieu</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((m) => (
                <tr key={m.id} className={m.status === 'sterile' ? 'sterile' : ''}>
                  <td className="ctr" title={SPECIES[m.species].label}>
                    {SPECIES[m.species].icon}
                  </td>
                  <td className="herd-name">
                    {m.name}
                    {m.gone && (
                      <span
                        className="gone-badge"
                        title="Le compagnon a vu tout le troupeau en jeu sans cette monture (vendue, libérée ou en certificat)."
                      >
                        plus en jeu
                      </span>
                    )}
                  </td>
                  <td>{m.color || '—'}</td>
                  <td
                    className="ctr"
                    style={{
                      color: genColorOf(m.species)[genOf(m.species, m.color)],
                      fontWeight: 700
                    }}
                  >
                    {m.color ? genOf(m.species, m.color) : '—'}
                  </td>
                  <td>{m.sex === 'F' ? '♀' : '♂'}</td>
                  <td>{STATUS.find((x) => x.value === m.status)?.label ?? m.status}</td>
                  <td className="ctr">
                    <input
                      type="checkbox"
                      checked={m.keeper}
                      disabled={busy}
                      onChange={(e) => setKeeper(m.id, e.target.checked)}
                    />
                  </td>
                  <td>{m.enclosName}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <p className="plan-note muted">
        Le troupeau tel que le jeu le montre : le compagnon le lit, déplace les montures et règle
        les jauges. Seul <b>keeper</b> se règle ici : l'exemplaire que le moteur ne reproduit
        jamais.
      </p>
    </div>
  )
}
