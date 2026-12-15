import { useEffect, useState } from 'react'
import { api, type PipelineStatus } from '../api'
import type { Mount, Species } from '../types'

const PHASES: { key: string; label: string; detail: string }[] = [
  { key: 'calm', label: '1 · Sérénité ≤ −100', detail: 'Baffeur (ou Caresseur sous −2000)' },
  { key: 'build', label: '2 · Endurance + Maturité', detail: "jusqu'à 20 000" },
  { key: 'warm', label: '3 · Sérénité ≥ +100', detail: 'Caresseur' },
  { key: 'love', label: '4 · Amour + XP', detail: "jusqu'à 20 000 d'amour" },
  { key: 'done', label: 'Terminé', detail: 'montures fécondes' }
]

/**
 * Élevage auto: the raising wave the backend drives through the game (core/pipeline.ts). Start
 * takes the planner's picks; every phase finishes for the whole wave before the next one starts.
 */
export function PipelineTab({ species, mounts }: { species: Species; mounts: Mount[] }) {
  const [status, setStatus] = useState<PipelineStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')

  const poll = async () => {
    try {
      setStatus(await api.pipeline(species))
    } catch {
      /* transient */
    }
  }
  useEffect(() => {
    poll()
    const t = setInterval(poll, 5_000)
    return () => clearInterval(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [species])

  const act = async (action: 'start' | 'stop') => {
    if (action === 'stop' && !confirm('Arrêter la vague ? Les montures restent où elles sont.')) return
    setBusy(true)
    setMsg('')
    try {
      const r = await api.pipelineAction(species, action)
      if ('picked' in r) setMsg(`${r.wave.mountIds.length} monture(s) dans la vague (${r.picked} proposées par le planificateur).`)
      await poll()
    } catch (e) {
      setMsg((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const wave = status?.wave
  const running = !!wave && wave.phase !== 'done'
  const byId = new Map(mounts.map((m) => [m.id, m]))
  const progress = new Map((status?.progress ?? []).map((p) => [p.id, p]))
  const phaseIdx = wave ? PHASES.findIndex((p) => p.key === wave.phase) : -1

  return (
    <div className="pane planner">
      <div className="pane-head">
        <h2>🤖 Élevage auto</h2>
        <span className="muted">
          {running ? `vague en cours · ${wave.mountIds.length} montures` : 'aucune vague en cours'}
        </span>
      </div>

      <div className="row" style={{ gap: 8, marginBottom: 12 }}>
        <button disabled={busy || running} onClick={() => act('start')}>
          Lancer une vague
        </button>
        <button className="ghost" disabled={busy || !wave} onClick={() => act('stop')}>
          {running ? 'Arrêter' : 'Effacer'}
        </button>
        {msg && <span className="muted">{msg}</span>}
      </div>

      <ol className="pipeline-phases" style={{ display: 'flex', gap: 8, listStyle: 'none', padding: 0, flexWrap: 'wrap' }}>
        {PHASES.map((p, i) => (
          <li
            key={p.key}
            style={{
              padding: '6px 10px',
              borderRadius: 6,
              border: '1px solid var(--border, #444)',
              opacity: i < phaseIdx ? 0.5 : 1,
              fontWeight: i === phaseIdx ? 700 : 400,
              background: i === phaseIdx ? 'rgba(123,211,137,0.15)' : undefined
            }}
          >
            {p.label}
            <div className="muted" style={{ fontSize: 12 }}>
              {p.detail}
            </div>
          </li>
        ))}
      </ol>

      {status?.waiting && <p className="muted">⏳ {status.waiting}</p>}

      {wave && (
        <table className="table" style={{ width: '100%', marginTop: 8 }}>
          <thead>
            <tr>
              <th>Monture</th>
              <th>Où</th>
              <th>Sérénité</th>
              <th>Endurance</th>
              <th>Maturité</th>
              <th>Amour</th>
              <th>Étape</th>
            </tr>
          </thead>
          <tbody>
            {wave.mountIds.map((id) => {
              const m = byId.get(id)
              const p = progress.get(id)
              return (
                <tr key={id}>
                  <td>{m?.name ?? `#${id}`}</td>
                  <td>{m?.enclosId == null ? 'étable' : `enclos #${m.enclosId}`}</td>
                  <td>{m?.stats.serenity ?? '–'}</td>
                  <td>{m?.stats.endurance ?? '–'}</td>
                  <td>{m?.stats.maturite ?? '–'}</td>
                  <td>{m?.stats.amour ?? '–'}</td>
                  <td>
                    {!p ? '–' : p.needs ? 'en cours' : 'prête'}
                    {p && !p.fresh ? ' · lecture ancienne' : ''}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
    </div>
  )
}
