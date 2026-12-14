import { useEffect, useState } from 'react'
import { api, type LiveStatus } from '../api'
import type { AppState, Enclos, Mount } from '../types'

const ago = (ts: number | null): string => {
  if (!ts) return 'jamais'
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000))
  if (s < 60) return `il y a ${s} s`
  if (s < 3600) return `il y a ${Math.round(s / 60)} min`
  return `il y a ${Math.round(s / 3600)} h`
}

const STATUS_LABEL = (s: LiveStatus): { cls: string; text: string } => {
  if (!s.linked) return { cls: 'live-off', text: 'Live · non configuré' }
  const fresh = s.lastSeenAt !== null && Date.now() - s.lastSeenAt < 90_000
  if (!fresh) return { cls: 'live-stale', text: 'Live · agent absent' }
  return { cls: 'live-ok', text: `Live · ${ago(s.lastSeenAt)}` }
}

/**
 * Header live pill. Read-only by design: it shows whether the agent is talking, how many app rows
 * have no game counterpart, and the enclos binding (which a move command needs).
 */
export function LiveBar({
  mounts,
  enclos,
  onChanged
}: {
  mounts: Mount[]
  enclos: Enclos[]
  onChanged: () => void
}) {
  const [status, setStatus] = useState<LiveStatus | null>(null)
  const [open, setOpen] = useState(false)
  const [uuidDraft, setUuidDraft] = useState<Record<number, string>>({})
  const [msg, setMsg] = useState('')

  const poll = async () => {
    try {
      setStatus(await api.liveStatus())
    } catch {
      /* transient */
    }
  }
  useEffect(() => {
    poll()
    const t = setInterval(poll, 10_000)
    return () => clearInterval(t)
  }, [])

  if (!status) return null
  const label = STATUS_LABEL(status)
  const unmatched = mounts.filter((m) => !m.gameUuid)

  return (
    <div className="live-bar">
      <button
        className={`pill ${label.cls}`}
        title="Synchronisation avec le jeu"
        onClick={() => setOpen((o) => !o)}
      >
        {label.text}
        {status.unmatched > 0 && ` · ${status.unmatched} à lier`}
      </button>
      {status.pendingCommands > 0 && (
        <span className="pill">{status.pendingCommands} action(s) en file</span>
      )}

      {open && (
        <div className="live-panel">
          <div className="row">
            <strong>Agent live</strong>
            <button className="ghost mini" onClick={() => setOpen(false)}>
              ✕
            </button>
          </div>
          <p className="hint">
            Dernier contact : {ago(status.lastSeenAt)} · dernier événement :{' '}
            {ago(status.lastEventAt)}
          </p>

          {status.linked && (
            <div className="row">
              <button
                className="mini"
                onClick={async () => {
                  const r = await api.liveSync({
                    species: 'dragodinde',
                    targetGen: 10,
                    level: 60,
                    optimakina: false
                  })
                  setMsg(`${r.queued} action(s) en file · ${r.summary}`)
                  onChanged()
                }}
              >
                Recalculer et mettre en file
              </button>
            </div>
          )}
          {msg && <p className="hint">{msg}</p>}

          <h4>Rattacher les enclos au jeu</h4>
          <p className="hint">
            Ouvre l'enclos en jeu, puis indique son numéro (1 à 6) : c'est la destination que les
            déplacements utiliseront.
          </p>
          {enclos.map((e) => (
            <div className="row" key={e.id}>
              <span className="small">{e.name}</span>
              <input
                className="mini"
                placeholder="n°"
                defaultValue={e.gameId ?? ''}
                onBlur={async (ev) => {
                  const v = ev.target.value.trim()
                  await api.setEnclosGameId(e.id, v === '' ? null : v)
                  onChanged()
                }}
              />
            </div>
          ))}

          <h4>Montures sans contrepartie en jeu ({unmatched.length})</h4>
          {unmatched.length === 0 && <p className="hint">Tout est rattaché.</p>}
          {unmatched.slice(0, 15).map((m) => (
            <div className="row" key={m.id}>
              <span className="small">
                #{m.id} {m.name}
              </span>
              <input
                className="mini"
                placeholder="uuid"
                value={uuidDraft[m.id] ?? ''}
                onChange={(ev) => setUuidDraft((d) => ({ ...d, [m.id]: ev.target.value.trim() }))}
              />
              <button
                className="mini ghost"
                disabled={!uuidDraft[m.id]}
                onClick={async () => {
                  const uuid = uuidDraft[m.id]
                  if (!uuid) return
                  await api.liveLink(m.id, uuid)
                  setUuidDraft((d) => ({ ...d, [m.id]: '' }))
                  onChanged()
                }}
              >
                lier
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export const liveOf = (s: AppState) => s.settings.liveConfigured
