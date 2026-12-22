import { useEffect, useMemo, useRef, useState } from 'react'
import { api, type LiveDetail, type LiveFeed } from '../api'
import { type DesktopStatus, desktop } from '../desktop'
import type { Species } from '../types'
import { clock, describe } from './liveShared'

// Everything needed to understand a problem: processes, queue, logs, and what was read in the game.

const REFRESH_MS = 3000

const logClass = (l: string): string =>
  l.startsWith('✗') || /ERROR|failed/.test(l)
    ? 'lv-log-bad'
    : l.startsWith('✓')
      ? 'lv-log-ok'
      : l.startsWith('⛽')
        ? 'lv-log-fuel'
        : l.startsWith('→')
          ? 'lv-log-act'
          : l.startsWith('  call')
            ? 'lv-log-call'
            : /rides \((partial|whole) herd\)/.test(l)
              ? 'lv-log-read'
              : ''

const STATE_FR = { pending: 'en attente', sent: 'en cours', done: 'faite', failed: 'échec' }

function Processes({ status }: { status: DesktopStatus }) {
  const row = (key: 'engine' | 'companion', label: string) => {
    const s = status[key]
    return (
      <tr key={key}>
        <td>{label}</td>
        <td>{s.running ? `depuis ${clock(s.startedAt)}` : 'arrêté'}</td>
        <td>{s.crashes} arrêt(s) imprévu(s)</td>
        <td className="muted">{s.lastError ?? ''}</td>
        <td>
          <button type="button" className="ghost mini" onClick={() => void desktop.restart(key)}>
            Redémarrer
          </button>
        </td>
      </tr>
    )
  }
  return (
    <>
      <h3 className="lv-h">Processus</h3>
      <table className="table lv-table">
        <tbody>
          {row('engine', 'Moteur')}
          {row('companion', 'Compagnon')}
        </tbody>
      </table>
      <p className="muted">
        Base, copies et journaux : {status.dataDir}{' '}
        <button type="button" className="ghost mini" onClick={() => void desktop.openDataDir()}>
          Ouvrir le dossier
        </button>
      </p>
    </>
  )
}

export function DiagnosticTab({
  species,
  feed,
  status
}: {
  species: Species
  feed: LiveFeed
  status: DesktopStatus | null
}) {
  const [detail, setDetail] = useState<LiveDetail | null>(null)
  const [error, setError] = useState('')
  const [hideReads, setHideReads] = useState(true)
  const [showCalls, setShowCalls] = useState(false)
  const [logTab, setLogTab] = useState<'companion' | 'errors' | 'backend'>('companion')
  const [rideFilter, setRideFilter] = useState('')
  const logRef = useRef<HTMLDivElement>(null)
  const stick = useRef(true)

  useEffect(() => {
    let alive = true
    let timer = 0
    const load = async () => {
      await api
        .liveDetail(species)
        .then((d) => {
          if (!alive) return
          setDetail(d)
          setError('')
        })
        .catch((e: Error) => alive && setError(e.message))
      if (alive) timer = window.setTimeout(load, REFRESH_MS)
    }
    void load()
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [species])
  useEffect(() => {
    const el = logRef.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  })

  const byUuid = useMemo(
    () => new Map(feed.mounts.flatMap((m) => (m.gameUuid ? [[m.gameUuid, m] as const] : []))),
    [feed]
  )
  const st = detail?.bridge?.state
  const logLines = (detail?.logs?.[logTab] ?? []).filter(
    (l) =>
      !(hideReads && logTab === 'companion' && /rides \((partial|whole) herd\)/.test(l)) &&
      (showCalls || !l.startsWith('  call'))
  )
  const rides = (st?.rides ?? []).filter(
    (r) =>
      !rideFilter ||
      r.name.includes(rideFilter) ||
      r.family.toLowerCase().includes(rideFilter.toLowerCase())
  )

  return (
    <div className="pane lv">
      {error && <div className="hm-alert problem">{error}</div>}
      {status && <Processes status={status} />}

      <div className="lv-row">
        <h3 className="lv-h">Journal</h3>
        <span className="lv-tabs">
          {(['companion', 'errors', 'backend'] as const).map((t) => (
            <button
              type="button"
              key={t}
              className={`ghost mini ${logTab === t ? 'lv-tab-on' : ''}`}
              onClick={() => setLogTab(t)}
            >
              {t === 'companion'
                ? 'Compagnon'
                : t === 'errors'
                  ? `Erreurs (${detail?.logs?.errors.length ?? 0})`
                  : 'Moteur'}
            </button>
          ))}
          <label className="lv-chk">
            <input
              type="checkbox"
              checked={hideReads}
              onChange={(e) => setHideReads(e.target.checked)}
            />{' '}
            masquer les lectures
          </label>
          <label className="lv-chk">
            <input
              type="checkbox"
              checked={showCalls}
              onChange={(e) => setShowCalls(e.target.checked)}
            />{' '}
            appels au jeu
          </label>
        </span>
      </div>
      {detail && !detail.logs ? (
        <p className="muted">Journaux indisponibles : DD_LIVE_LOG_DIR n’est pas défini.</p>
      ) : (
        <div
          className="lv-log"
          ref={logRef}
          onScroll={(e) => {
            const el = e.currentTarget
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 30
          }}
        >
          {logLines.map((l, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: lines repeat and hold no state
            <div key={i} className={logClass(l)}>
              {l}
            </div>
          ))}
        </div>
      )}

      <h3 className="lv-h">Dernières commandes</h3>
      <table className="table lv-table">
        <thead>
          <tr>
            <th>#</th>
            <th>Demandée</th>
            <th>Action</th>
            <th>État</th>
            <th>Durée</th>
            <th>Erreur</th>
          </tr>
        </thead>
        <tbody>
          {feed.commands.map((c) => (
            <tr key={c.id}>
              <td className="muted">{c.id}</td>
              <td>{clock(c.createdAt)}</td>
              <td>{describe(c, byUuid)}</td>
              <td>{STATE_FR[c.state]}</td>
              <td className="lv-num">
                {c.ackedAt && c.leasedAt ? `${((c.ackedAt - c.leasedAt) / 1000).toFixed(1)} s` : ''}
              </td>
              <td className="muted">{c.error ?? ''}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <details className="lv-details">
        <summary>
          Dernière lecture brute · {st?.rides.length ?? 0} montures · lue à {clock(st?.readAt)}
          {st?.paddockCounts &&
            ` · comptes jeu ${st.paddockCounts.map((p) => `${p.index}:${p.count}`).join(' ')}`}
        </summary>
        <input
          className="lv-filter"
          placeholder="filtrer (nom ou couleur)"
          value={rideFilter}
          onChange={(e) => setRideFilter(e.target.value)}
        />
        <table className="table lv-table">
          <thead>
            <tr>
              <th>Nom</th>
              <th>Famille</th>
              <th>Sexe</th>
              <th>Où</th>
              <th>Niv.</th>
              <th>XP</th>
              <th>Sérénité</th>
              <th>Jauges (0 amour · 1 mat. · 2 end.)</th>
              <th>Fertile</th>
              <th>uuid</th>
            </tr>
          </thead>
          <tbody>
            {rides.map((r) => (
              <tr key={r.uuid}>
                <td>{r.name}</td>
                <td className="muted">{r.family}</td>
                <td>{r.sex}</td>
                <td>
                  {r.location.kind === 'stable' ? 'étable' : `enclos ${r.location.index ?? '?'}`}
                </td>
                <td>{r.level}</td>
                <td className="lv-num">{r.xp.toLocaleString('fr-FR')}</td>
                <td className="lv-num">{r.serenity}</td>
                <td className="lv-num">{r.gauges.map((g) => `${g.kind}:${g.value}`).join(' ')}</td>
                <td>{r.fertile ? 'oui' : 'stérile'}</td>
                <td className="muted">{r.uuid.slice(0, 8)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>

      <details className="lv-details">
        <summary>Historique des lectures ({detail?.reads.length ?? 0})</summary>
        <table className="table lv-table">
          <thead>
            <tr>
              <th>Heure</th>
              <th>Montures</th>
              <th>Troupeau</th>
              <th>Enclos ouvert</th>
              <th>Événements</th>
            </tr>
          </thead>
          <tbody>
            {(detail?.reads ?? []).map((r, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: rows hold no state
              <tr key={i}>
                <td>{clock(r.at)}</td>
                <td>{r.rides ?? '—'}</td>
                <td>{r.complete === undefined ? '—' : r.complete ? 'entier' : 'partiel'}</td>
                <td>{r.open ?? '—'}</td>
                <td className="muted">{(r.events ?? []).join(', ')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  )
}
