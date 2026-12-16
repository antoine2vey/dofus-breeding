import { genColorOf, type Species } from '@dd/core'
import { useEffect, useMemo, useState } from 'react'
import { api, type PurchaseCount, type PurchaseOption, type PurchasePlan } from '../api'

/** 🛒 Acheter — what to buy (and capture) to finish the current succès step faster, from the pure
 *  purchase planner. One card per option, from "buy the colour" to "buy nothing". */
export function PurchasePanel({ species, open }: { species: Species; open: boolean }) {
  const [plan, setPlan] = useState<PurchasePlan | null>(null)
  const [error, setError] = useState('')
  const genColor = useMemo(() => genColorOf(species), [species])

  useEffect(() => {
    if (!open) return
    setError('')
    api
      .purchase(species)
      .then(setPlan)
      .catch((e) => setError(String(e?.message ?? e)))
  }, [open, species])

  if (error) return <div className="pane">Erreur : {error}</div>
  if (!plan) return <div className="pane">Calcul…</div>
  if (plan.gen === null)
    return (
      <div className="pane planner">
        <h2>🛒 Acheter</h2>
        <p>Toutes les couleurs sont obtenues : rien à acheter.</p>
      </div>
    )

  return (
    <div className="pane planner">
      <div className="pane-head">
        <h2>🛒 Acheter pour accélérer</h2>
        <span className="muted">
          étape <b style={{ color: genColor[plan.gen] }}>Gen {plan.gen}</b> · {plan.done}/{plan.total} ·
          manque <b>{plan.missing.join(', ')}</b>
        </span>
      </div>
      <p className="plan-note muted" style={{ marginTop: 0 }}>
        Seule l'étape en cours est calculée. Chaque option coupe l'arbre à une profondeur : au-dessus
        on fait reproduire, à la coupe on achète, les gen 1 se capturent. Ton stock utilisable (ni
        stérile ni keeper) passe en premier. Croisements comptés au niveau {plan.level} des parents
        {plan.optimakina ? ' avec optimakina' : ', sans optimakina'} (comme le pilote auto), échecs
        compris ; le clonage recycle deux stériles en une fertile.
      </p>
      <div className="buy-options">
        {plan.options.map((o, i) => (
          <OptionCard key={i} o={o} genColor={genColor} />
        ))}
      </div>
    </div>
  )
}

const title = (o: PurchaseOption) =>
  o.bought === 0
    ? 'Sans achat'
    : o.depth === 0
      ? 'Acheter la couleur'
      : o.depth === 1
        ? 'Acheter les parents'
        : o.depth === 2
          ? 'Acheter les grands-parents'
          : `Acheter ${o.depth} générations plus bas`

function OptionCard({ o, genColor }: { o: PurchaseOption; genColor: Readonly<Record<number, string>> }) {
  const stock = Object.entries(o.fromStock)
  return (
    <div className="card buy-card">
      <div className="buy-head">
        <b>{title(o)}</b>
        <span className="muted small">
          {o.bought} achat{o.bought > 1 ? 's' : ''} ·{' '}
          {o.crosses.length === 0
            ? 'aucun croisement'
            : `~${o.expectedCrosses.toFixed(1)} croisement${o.expectedCrosses >= 2 ? 's' : ''}`}
        </span>
      </div>
      <Section label="À acheter" rows={o.buys} genColor={genColor} empty="rien" />
      <Section label="À capturer" rows={o.captures} genColor={genColor} empty="aucune capture" />
      {o.crosses.length > 0 && (
        <div className="buy-sec">
          <div className="card-label">Croisements</div>
          {o.crosses.map((c) => (
            <div key={c.color} className="buy-row">
              <span style={{ color: genColor[c.gen] }}>{c.color}</span>
              <span className="muted small">
                = {c.parents[0]} × {c.parents[1]} · {(c.chance * 100).toFixed(0)}% par essai · ~
                {c.expected.toFixed(1)} essai{c.expected >= 2 ? 's' : ''}
              </span>
            </div>
          ))}
        </div>
      )}
      {stock.length > 0 && (
        <div className="buy-sec muted small">
          Depuis ton stock : {stock.map(([c, n]) => `${n} ${c}`).join(', ')}
        </div>
      )}
    </div>
  )
}

function Section({
  label,
  rows,
  genColor,
  empty
}: {
  label: string
  rows: PurchaseCount[]
  genColor: Readonly<Record<number, string>>
  empty: string
}) {
  return (
    <div className="buy-sec">
      <div className="card-label">{label}</div>
      {rows.length === 0 ? (
        <div className="muted small">{empty}</div>
      ) : (
        rows.map((r) => (
          <div key={r.color} className="buy-row">
            <span>
              <b>{r.qty}×</b> <span style={{ color: genColor[r.gen] }}>{r.color}</span>{' '}
              <span className="muted small">gen {r.gen}</span>
            </span>
            <span className="small">
              {r.male > 0 && <span className="buy-sex">♂ {r.male}</span>}
              {r.female > 0 && <span className="buy-sex">♀ {r.female}</span>}
              {r.either > 0 && <span className="buy-sex muted">sexe libre {r.either}</span>}
            </span>
          </div>
        ))
      )}
    </div>
  )
}
