import { useEffect, useMemo, useRef, useState } from 'react'
import { api, type FeedBars, type FeedCommand, type FeedMount, type LiveFeed } from '../api'
import type { Species } from '../types'

// Live: everything moving between the game and the app, refreshed every 2 s from /api/live/feed.
// Read-only: nothing here acts in the game or queues anything.

const POLL_MS = 2000
const STAT_MAX = 20000
const BAR_MAX = 200000
const REFUEL_AT = 140000

/** Bridge bar kinds (BRIDGE_CALIBRATION): kind → fuel key, label, colour. */
const BARS: { kind: number; key: string; label: string; color: string }[] = [
  { kind: 0, key: 'serenityMinus', label: 'Sérénité −', color: '#c85fe0' },
  { kind: 1, key: 'serenityPlus', label: 'Sérénité +', color: '#d17ef0' },
  { kind: 2, key: 'endurance', label: 'Endurance', color: '#f0c43a' },
  { kind: 3, key: 'maturite', label: 'Maturité', color: '#4cb8f0' },
  { kind: 4, key: 'amour', label: 'Amour', color: '#f05a6e' },
  { kind: 5, key: 'xp', label: 'XP', color: '#f0b98a' }
]

const PHASES = ['calm', 'build', 'warm', 'love', 'done']
const PHASE_LABEL: Record<string, string> = {
  calm: 'Calme',
  build: 'Endurance + Maturité',
  warm: 'Sérénité +',
  love: 'Amour + XP',
  done: 'Terminée'
}

const ago = (now: number, ts: number | null | undefined): string => {
  if (!ts) return '—'
  const s = Math.max(0, Math.round((now - ts) / 1000))
  if (s < 60) return `${s} s`
  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60 ? `${s % 60} s` : ''}`.trim()
  return `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`
}
const dur = (a: number | null, b: number | null): string =>
  a && b ? (b - a < 1000 ? `${b - a} ms` : `${((b - a) / 1000).toFixed(1)} s`) : '—'
const clock = (ts: number | null | undefined): string => (ts ? new Date(ts).toLocaleTimeString() : '—')
const k = (n: number): string => (Math.abs(n) >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n))

function Meter({ value, max, color, mark }: { value: number; max: number; color: string; mark?: number }) {
  const pct = Math.max(0, Math.min(100, (value / max) * 100))
  return (
    <div className="lv-meter">
      <div className="lv-meter-fill" style={{ width: `${pct}%`, background: color }} />
      {mark !== undefined && <div className="lv-meter-mark" style={{ left: `${(mark / max) * 100}%` }} />}
    </div>
  )
}

/** What a command is about, in words (mount names from the herd). */
function describe(c: FeedCommand, byUuid: Map<string, FeedMount>, byId: Map<number, FeedMount>): string {
  const p = c.payload ?? {}
  const nameOf = (uuid: unknown, id?: unknown) =>
    (typeof id === 'number' && byId.get(id)?.name) ||
    (typeof uuid === 'string' && (byUuid.get(uuid)?.name ?? uuid.slice(0, 8))) ||
    '?'
  switch (c.kind) {
    case 'move':
      return `${nameOf(p.uuid)} → ${p.destination ? `enclos ${p.destination}` : 'étable'}`
    case 'focus':
      return `enclos ${p.paddock}: ${Array.isArray(p.bars) ? (p.bars as string[]).join(' + ') || 'aucune jauge' : JSON.stringify(p)}`
    case 'rename':
      return `${nameOf(p.uuid)} → ${String(p.name)}`
    case 'breed':
      return `${nameOf(p.a, p.aId)} × ${nameOf(p.b, p.bId)}${p.sex ? ` (${p.sex === 'M' ? '♂' : '♀'} demandé)` : ''}`
    case 'clone':
      return `${nameOf(p.a, p.aId)} + ${nameOf(p.b, p.bId)}`
    default:
      return JSON.stringify(p)
  }
}

function outcome(c: FeedCommand): string {
  if (c.state === 'failed') return c.error ?? 'échec'
  const r = c.result
  if (!r) return ''
  if (c.kind === 'breed') {
    const sexes = Array.isArray(r.sexes) ? (r.sexes as string[]) : []
    const mk = r.makina as { left?: number } | null | undefined
    const ok = r.asked && sexes[0] ? (sexes[0] === r.asked ? '✓' : '✗') : ''
    return `${sexes.map((s) => (s === 'M' ? '♂' : '♀')).join(' ')} ${ok}${mk?.left !== undefined ? ` · animakina (reste ${mk.left})` : ''}`
  }
  if (c.kind === 'clone') {
    const a = r.applied as { error?: string; survivorId?: number; consumedId?: number; by?: string } | undefined
    return a?.error ? `suivi: ${a.error}` : a ? `gardée #${a.survivorId}, consommée #${a.consumedId} (${a.by ?? '?'})` : ''
  }
  return ''
}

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

function EnclosCard({
  e,
  game,
  members,
  now,
  readAt
}: {
  e: LiveFeed['enclos'][number]
  game: FeedBars | undefined
  members: FeedMount[]
  now: number
  readAt: number | undefined
}) {
  return (
    <div className="card lv-enclos">
      <div className="lv-row">
        <b>{e.name}</b>
        <span className="muted">
          {members.length}/10 · jeu {e.gameId ?? '—'}
          {game && readAt ? ` · lu il y a ${ago(now, readAt)}` : ''}
        </span>
      </div>
      {BARS.map((b) => {
        const db = e.fuel[b.key] ?? 0
        const live = game?.bars.find((x) => x.kind === b.kind)?.value
        const on = game ? game.checked.includes(b.kind) : e.focus.includes(b.key)
        const v = live ?? db
        return (
          <div key={b.kind} className={`lv-bar ${on ? 'lv-on' : ''}`}>
            <span className="lv-bar-label">
              {on ? '● ' : ''}
              {b.label}
            </span>
            <Meter value={v} max={BAR_MAX} color={b.color} mark={REFUEL_AT} />
            <span className={`lv-num ${v <= REFUEL_AT ? 'lv-warn' : ''}`}>{v.toLocaleString()}</span>
          </div>
        )
      })}
    </div>
  )
}

export function LiveTab({ species }: { species: Species }) {
  const [feed, setFeed] = useState<LiveFeed | null>(null)
  const [error, setError] = useState('')
  const [paused, setPaused] = useState(false)
  const [hideReads, setHideReads] = useState(true)
  const [showCalls, setShowCalls] = useState(false)
  const [logTab, setLogTab] = useState<'companion' | 'errors' | 'backend'>('companion')
  const [rideFilter, setRideFilter] = useState('')
  const [, setTick] = useState(0)
  const logRef = useRef<HTMLDivElement>(null)
  const stick = useRef(true)

  useEffect(() => {
    if (paused) return
    let alive = true
    const poll = async () => {
      try {
        const f = await api.liveFeed(species)
        if (alive) {
          setFeed(f)
          setError('')
        }
      } catch (e) {
        if (alive) setError((e as Error).message)
      }
    }
    poll()
    const t = setInterval(poll, POLL_MS)
    return () => {
      alive = false
      clearInterval(t)
    }
  }, [species, paused])
  // Ages keep counting between polls.
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 1000)
    return () => clearInterval(t)
  }, [])
  useEffect(() => {
    const el = logRef.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  })

  const byUuid = useMemo(() => new Map((feed?.mounts ?? []).filter((m) => m.gameUuid).map((m) => [m.gameUuid!, m])), [feed])
  const byId = useMemo(() => new Map((feed?.mounts ?? []).map((m) => [m.id, m])), [feed])

  if (!feed) return <div className="pane">{error ? `Erreur : ${error}` : 'Chargement du flux live…'}</div>

  const now = Date.now()
  const st = feed.bridge?.state
  const lastRead = feed.reads[0]
  const fresh = feed.bridge && now - feed.bridge.at < 15000
  const open = feed.commands.filter((c) => c.state === 'pending' || c.state === 'sent')
  const finished = feed.commands.filter((c) => c.state === 'done' || c.state === 'failed')
  const failedHour = finished.filter((c) => c.state === 'failed' && c.createdAt > now - 3600_000).length
  const wave = feed.wave.wave
  const members = wave ? wave.mountIds.map((id) => byId.get(id)).filter((m): m is FeedMount => !!m) : []
  const progress = new Map(feed.wave.progress.map((p) => [p.id, p]))
  const gameBars = new Map<number, FeedBars>()
  for (const p of st?.surveyed ?? []) gameBars.set(p.index, p)
  if (st?.openPaddock) gameBars.set(st.openPaddock.index, st.openPaddock)
  const herd = feed.mounts
  const count = (f: (m: FeedMount) => boolean) => herd.filter(f).length
  const statNow = (key: 'endurance' | 'maturite' | 'amour') =>
    members.length ? Math.round(members.reduce((a, m) => a + m.stats[key], 0) / members.length) : 0
  const phaseStat: 'endurance' | 'maturite' | 'amour' | null =
    wave?.phase === 'build' ? 'endurance' : wave?.phase === 'love' ? 'amour' : null

  const logLines = (feed.logs?.[logTab] ?? []).filter(
    (l) => !(hideReads && logTab === 'companion' && /rides \((partial|whole) herd\)/.test(l)) && (showCalls || !l.startsWith('  call'))
  )
  const rides = (st?.rides ?? []).filter((r) => !rideFilter || r.name.includes(rideFilter) || r.family.toLowerCase().includes(rideFilter.toLowerCase()))

  return (
    <div className="pane lv">
      <div className="pane-head">
        <h2>📡 Live</h2>
        <span className="muted">
          {error ? `⚠ ${error} · ` : ''}mis à jour il y a {ago(now, feed.now)}
        </span>
        <button className="ghost mini" onClick={() => setPaused((p) => !p)}>
          {paused ? '▶ Reprendre' : '⏸ Pause'}
        </button>
      </div>

      {/* ── Status strip ─────────────────────────────────────────────── */}
      <div className="lv-cards">
        <div className={`card ${fresh ? '' : 'warn'}`}>
          <div className="card-label">Bridge → backend</div>
          <div className="card-value lv-small">{fresh ? '● en direct' : '○ silencieux'}</div>
          <div className="card-sub">
            dernière lecture <b>il y a {ago(now, feed.bridge?.at)}</b>
            {lastRead && (
              <>
                <span>
                  <b>{lastRead.rides}</b> montures ({lastRead.complete ? 'troupeau entier' : 'partiel'})
                </span>
                <span>enclos ouvert <b>{lastRead.open ?? '—'}</b></span>
              </>
            )}
          </div>
        </div>
        <div className="card">
          <div className="card-label">Pilote auto</div>
          <div className="card-value lv-small">{feed.cycle?.on ? '● actif' : '○ arrêté'}</div>
          <div className="card-sub">
            <span>{feed.cycle?.message ?? '—'}</span>
            {feed.cycle && <span>tour <b>{feed.cycle.rounds}</b></span>}
          </div>
        </div>
        <div className="card">
          <div className="card-label">Vague</div>
          <div className="card-value lv-small">{wave ? PHASE_LABEL[wave.phase] ?? wave.phase : 'aucune'}</div>
          <div className="card-sub">
            {wave && (
              <>
                <span><b>{wave.mountIds.length}</b> montures</span>
                <span>phase depuis <b>{ago(now, wave.phaseAt)}</b></span>
                {phaseStat && <span>{phaseStat} moy. <b>{statNow(phaseStat).toLocaleString()}</b>/20k</span>}
              </>
            )}
            {feed.wave.waiting && <span>⏳ {feed.wave.waiting}</span>}
          </div>
        </div>
        <div className="card">
          <div className="card-label">Accouplement · Clonage</div>
          <div className="card-sub">
            <span>
              ❤ {feed.breeding ? `${feed.breeding.on ? '●' : '○'} ${feed.breeding.bred} né(s) · ${feed.breeding.message}` : 'aucune course depuis le démarrage du backend'}
            </span>
            <span>
              ⧉ {feed.cloning ? `${feed.cloning.on ? '●' : '○'} ${feed.cloning.cloned} clone(s) · ${feed.cloning.message}` : 'aucune course depuis le démarrage du backend'}
            </span>
          </div>
        </div>
        <div className={`card ${failedHour ? 'warn' : ''}`}>
          <div className="card-label">File d'actions</div>
          <div className="card-value">{open.length}</div>
          <div className="card-sub">
            <span><b>{open.filter((c) => c.state === 'sent').length}</b> en cours</span>
            <span><b>{open.filter((c) => c.state === 'pending').length}</b> en attente</span>
            <span><b>{failedHour}</b> échec(s) / 1 h</span>
          </div>
        </div>
        <div className="card">
          <div className="card-label">Troupeau</div>
          <div className="card-value">{herd.length}</div>
          <div className="card-sub">
            <span>♂ <b>{count((m) => m.sex === 'M')}</b> ♀ <b>{count((m) => m.sex === 'F')}</b></span>
            <span>féconde <b>{count((m) => m.status === 'feconde')}</b></span>
            <span>fertile <b>{count((m) => m.status === 'fertile')}</b></span>
            <span>stérile <b>{count((m) => m.status === 'sterile')}</b></span>
            <span>en enclos <b>{count((m) => m.enclosId !== null)}</b></span>
            <span>disparues <b>{feed.gone}</b></span>
          </div>
        </div>
      </div>

      {/* ── Enclos bars ──────────────────────────────────────────────── */}
      <h3 className="lv-h">Enclos · jauges (● = activée, trait = recharge à 140k)</h3>
      <div className="lv-grid">
        {feed.enclos.map((e) => (
          <EnclosCard
            key={e.id}
            e={e}
            game={e.gameId ? gameBars.get(Number(e.gameId)) : undefined}
            members={e.mountIds.map((id) => byId.get(id)).filter((m): m is FeedMount => !!m)}
            now={now}
            readAt={feed.bridge?.at}
          />
        ))}
      </div>

      <div className="lv-two">
        {/* ── Queue ──────────────────────────────────────────────────── */}
        <section>
          <h3 className="lv-h">File d'actions</h3>
          <table className="table lv-table">
            <thead>
              <tr>
                <th>#</th>
                <th>État</th>
                <th>Action</th>
                <th>Créée</th>
                <th>Attente</th>
                <th>Durée</th>
                <th>Résultat</th>
              </tr>
            </thead>
            <tbody>
              {[...open.slice().reverse(), ...finished].slice(0, 60).map((c) => (
                <tr key={c.id} className={`lv-cmd-${c.state}`}>
                  <td>{c.id}</td>
                  <td>
                    {c.state === 'sent' ? '▶ en cours' : c.state === 'pending' ? '… attente' : c.state === 'done' ? '✓' : '✗'}
                    {c.attempts > 1 ? ` ×${c.attempts}` : ''}
                  </td>
                  <td>
                    <b>{c.kind}</b> {describe(c, byUuid, byId)}
                  </td>
                  <td title={new Date(c.createdAt).toLocaleString()}>{clock(c.createdAt)}</td>
                  <td>{c.leasedAt ? dur(c.createdAt, c.leasedAt) : `${ago(now, c.createdAt)}…`}</td>
                  <td>{c.state === 'sent' ? `${ago(now, c.leasedAt)}…` : dur(c.leasedAt, c.ackedAt)}</td>
                  <td className="lv-out">{outcome(c)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        {/* ── Logs ───────────────────────────────────────────────────── */}
        <section>
          <div className="lv-row">
            <h3 className="lv-h">Journal</h3>
            <span className="lv-tabs">
              {(['companion', 'errors', 'backend'] as const).map((t) => (
                <button key={t} className={`ghost mini ${logTab === t ? 'lv-tab-on' : ''}`} onClick={() => setLogTab(t)}>
                  {t === 'companion' ? 'Companion' : t === 'errors' ? `Erreurs (${feed.logs?.errors.length ?? 0})` : 'Backend'}
                </button>
              ))}
              <label className="lv-chk">
                <input type="checkbox" checked={hideReads} onChange={(e) => setHideReads(e.target.checked)} /> masquer les lectures
              </label>
              <label className="lv-chk">
                <input type="checkbox" checked={showCalls} onChange={(e) => setShowCalls(e.target.checked)} /> appels bridge
              </label>
            </span>
          </div>
          {!feed.logs ? (
            <p className="muted">Journaux indisponibles (DD_LIVE_LOG_DIR non défini : démarrer via scripts/live-stack.ps1).</p>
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
                <div key={i} className={logClass(l)}>
                  {l}
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      {/* ── Wave members ─────────────────────────────────────────────── */}
      {wave && (
        <>
          <h3 className="lv-h">
            Vague · {PHASES.map((p) => (p === wave.phase ? `[${PHASE_LABEL[p]}]` : PHASE_LABEL[p])).join(' → ')}
          </h3>
          <table className="table lv-table">
            <thead>
              <tr>
                <th>Monture</th>
                <th>Où</th>
                <th>Niv.</th>
                <th>Sérénité</th>
                <th>Endurance</th>
                <th>Maturité</th>
                <th>Amour</th>
                <th>État</th>
              </tr>
            </thead>
            <tbody>
              {members
                .slice()
                .sort((a, b) => (a.enclosId ?? 99) - (b.enclosId ?? 99) || a.name.localeCompare(b.name))
                .map((m) => {
                  const p = progress.get(m.id)
                  return (
                    <tr key={m.id}>
                      <td>
                        {m.name} <span className="muted">{m.sex === 'M' ? '♂' : '♀'}</span>
                      </td>
                      <td>{m.enclosId === null ? 'étable' : `enclos ${feed.enclos.find((e) => e.id === m.enclosId)?.gameId ?? m.enclosId}`}</td>
                      <td>{m.level ?? '—'}</td>
                      <td className="lv-num">{m.stats.serenity}</td>
                      {(['endurance', 'maturite', 'amour'] as const).map((key) => (
                        <td key={key} className="lv-statcell">
                          <Meter value={m.stats[key]} max={STAT_MAX} color={BARS.find((b) => b.key === key)!.color} />
                          <span className="lv-num">{k(m.stats[key])}</span>
                        </td>
                      ))}
                      <td>{!p ? '—' : p.needs ? 'en cours' : 'prête'}{p && !p.fresh ? ' · ancienne' : ''}</td>
                    </tr>
                  )
                })}
            </tbody>
          </table>
        </>
      )}

      {/* ── Raw bridge read ──────────────────────────────────────────── */}
      <details className="lv-details">
        <summary>
          Dernière lecture bridge brute · {st?.rides.length ?? 0} montures · lue à {clock(st?.readAt)}
          {st?.paddockCounts && ` · comptes jeu ${st.paddockCounts.map((p) => `${p.index}:${p.count}`).join(' ')}`}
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
                <td>{r.location.kind === 'stable' ? 'étable' : `enclos ${r.location.index ?? '?'}`}</td>
                <td>{r.level}</td>
                <td className="lv-num">{r.xp.toLocaleString()}</td>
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
        <summary>Historique des lectures ({feed.reads.length})</summary>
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
            {feed.reads.map((r, i) => (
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
