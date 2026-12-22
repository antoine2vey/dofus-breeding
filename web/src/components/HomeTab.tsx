import { DEFAULT_FUEL_STEP, FUEL_STEPS } from '@dd/core'
import { useEffect, useMemo, useState } from 'react'
import { api, type CycleStep, type FeedBars, type FeedMount, type LiveFeed } from '../api'
import type { DesktopStatus } from '../desktop'
import type { Species } from '../types'
import { ago, BARS, clock, describe, hour, lasting, Meter } from './liveShared'

// The first screen: what the autopilot is doing, how long it still takes, what comes next, and what
// needs someone. Everything else is under Diagnostic.

const BAR_MAX = 200000

/** The round, in order: the four phases of an enclos, then what the raised mounts are for. */
const ROUND = [
  ['calm', 'Calme'],
  ['build', 'Endurance + maturité'],
  ['warm', 'Sérénité +'],
  ['love', 'Amour'],
  ['breed', 'Accouplements'],
  ['clone', 'Clonages']
] as const

const heldSteps = (feed: LiveFeed): CycleStep[] =>
  feed.cycle?.holdSteps ?? (feed.cycle?.hold ? ['breed', 'clone'] : [])

/** With no step held, an enclos that finishes takes new mounts: the wave has no end to announce. */
const refills = (feed: LiveFeed) => !!feed.cycle?.on && !heldSteps(feed).length

/** The autopilot steps that can be held, in the cycle's order. */
const HOLD_STEPS: ReadonlyArray<readonly [CycleStep, string]> = [
  ['breed', 'les accouplements'],
  ['clone', 'les clonages'],
  ['raise', 'la prochaine vague']
]

function Round({ feed, now }: { feed: LiveFeed; now: number }) {
  const { wave, waiting } = feed.wave
  const raising = feed.wave.enclos.filter((e) => e.phase !== 'done')
  const active = new Set<string>([
    ...raising.map((e) => e.phase),
    ...(feed.breeding?.on ? ['breed'] : []),
    ...(feed.cloning?.on ? ['clone'] : [])
  ])
  const at = ROUND.findIndex(([k]) => k === wave?.phase)
  const goesOn = refills(feed)
  const ends = raising.flatMap((e) => (e.eta ? [e.eta.waveMs] : []))
  const measured = raising.every((e) => e.eta?.measured)
  const until = goesOn ? Math.min(...ends) : Math.max(...ends)
  const title = active.size
    ? ROUND.filter(([k]) => active.has(k))
        .map(([, label]) => label)
        .join(' · ')
    : feed.cycle?.on
      ? 'En attente'
      : 'À l’arrêt'
  return (
    <section className="card hm-round">
      <ol className="hm-steps">
        {ROUND.map(([key, label], i) => (
          <li key={key} className={active.has(key) ? 'on' : raising.length && i < at ? 'past' : ''}>
            {label}
          </li>
        ))}
      </ol>
      <div className="lv-row">
        <h2>{title}</h2>
        {ends.length > 0 && (
          <span className="hm-eta">
            {measured ? '' : '≈ '}
            {lasting(until)}{' '}
            <small>{goesOn ? 'avant le prochain enclos' : 'avant la fin de la vague'}</small>
          </span>
        )}
      </div>
      <p className="hm-next">
        {ends.length > 0 ? (
          <>
            {raising.reduce((n, e) => n + e.mounts, 0)} montures en élevage dans {raising.length}{' '}
            enclos. {goesOn ? 'Prochain enclos prêt vers' : 'Fin de la vague vers'}{' '}
            <b>{hour(now + until)}</b>
          </>
        ) : (
          feed.cycle?.message
        )}
      </p>
      {feed.breeding?.on && <p className="muted">❤ {feed.breeding.message}</p>}
      {feed.cloning?.on && <p className="muted">⧉ {feed.cloning.message}</p>}
      {raising.length > 0 && waiting && <p className="muted">⏳ {waiting}</p>}
    </section>
  )
}

function EnclosCard({
  e,
  game,
  members,
  raising,
  waits,
  refuelAt,
  now
}: {
  e: LiveFeed['enclos'][number]
  game: FeedBars | undefined
  members: FeedMount[]
  raising: LiveFeed['wave']['enclos'][number] | undefined
  /** Free, and to take the next mounts to raise. */
  waits: boolean
  /** A bar is topped up once it is down to this. */
  refuelAt: number
  now: number
}) {
  const [all, setAll] = useState(false)
  const rows = BARS.map((b) => ({
    ...b,
    value: game?.bars.find((x) => x.kind === b.kind)?.value ?? e.fuel[b.key] ?? 0,
    on: game ? game.checked.includes(b.kind) : e.focus.includes(b.key)
  }))
  const shown = all ? rows : rows.filter((b) => b.on)
  return (
    <button
      type="button"
      className="card lv-enclos"
      onClick={() => setAll((v) => !v)}
      title={all ? 'Voir seulement les jauges actives' : 'Voir toutes les jauges'}
    >
      <div className="lv-row">
        <b>{e.name}</b>
        <span className="muted">{members.length}/10</span>
      </div>
      {waits && <span className="muted">attend des montures à élever</span>}
      {raising?.eta && (
        <div className="lv-phase">
          <div className="lv-row">
            <span>{raising.label}</span>
            <span>
              {raising.eta.measured ? '' : '≈ '}
              {lasting(raising.eta.phaseMs)}
            </span>
          </div>
          <Meter
            value={now - raising.phaseAt}
            max={now - raising.phaseAt + raising.eta.phaseMs}
            color="var(--accent)"
          />
          <span className="muted">
            {raising.mounts} montures fécondes vers {hour(now + raising.eta.waveMs)}
          </span>
          {raising.waiting && <span className="muted">⏳ {raising.waiting}</span>}
        </div>
      )}
      {!shown.length && !waits && <span className="muted">aucune jauge active</span>}
      {shown.map((b) => (
        <div key={b.kind} className={`lv-bar ${b.on ? 'lv-on' : ''}`}>
          <span className="lv-bar-label">{b.label}</span>
          <Meter value={b.value} max={BAR_MAX} color={b.color} mark={refuelAt} />
          <span className={`lv-num ${b.on && b.value <= refuelAt ? 'lv-warn' : ''}`}>
            {b.value.toLocaleString('fr-FR')}
          </span>
        </div>
      ))}
    </button>
  )
}

/** Game, bridge, engine, companion and copies, one line each: green, or why not. */
function Health({
  feed,
  status,
  now
}: {
  feed: LiveFeed
  status: DesktopStatus | null
  now: number
}) {
  const reading = !!feed.bridge && now - feed.bridge.at < 30_000
  const line = (ok: boolean, label: string, more: string) => (
    <li className={ok ? 'ok' : 'bad'}>
      <span>{label}</span> <span className="muted">{more}</span>
    </li>
  )
  return (
    <section className="card">
      <div className="card-label">État</div>
      <ul className="hm-health">
        {status &&
          line(
            status.game.running && status.game.bridge,
            'Jeu',
            !status.game.running
              ? 'Dofus n’est pas lancé'
              : (status.game.note ?? (status.game.bridge ? 'pont en place' : 'pont absent'))
          )}
        {line(
          reading,
          'Lecture',
          feed.bridge
            ? `il y a ${ago(now, feed.bridge.at)}, ${feed.bridge.rides} montures vues`
            : 'aucune depuis le démarrage'
        )}
        {status &&
          line(
            status.companion.running,
            'Compagnon',
            status.companion.running
              ? status.options.automate
                ? 'agit en jeu'
                : 'lecture seule'
              : (status.companion.lastError ?? 'redémarrage')
          )}
        {feed.backup &&
          line(
            !!feed.backup.last && now - feed.backup.last < 8 * 3600_000,
            'Sauvegarde',
            feed.backup.last
              ? `il y a ${ago(now, feed.backup.last)}, ${feed.backup.count} copie${feed.backup.count > 1 ? 's' : ''}`
              : 'aucune'
          )}
      </ul>
    </section>
  )
}

export function HomeTab({
  species,
  feed,
  status,
  now,
  onCycle
}: {
  species: Species
  feed: LiveFeed
  status: DesktopStatus | null
  now: number
  onCycle: (cycle: LiveFeed['cycle']) => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // biome-ignore lint/correctness/useExhaustiveDependencies: another species clears the last error
  useEffect(() => setError(''), [species])

  const byId = useMemo(() => new Map(feed.mounts.map((m) => [m.id, m])), [feed])
  const byUuid = useMemo(
    () => new Map(feed.mounts.flatMap((m) => (m.gameUuid ? [[m.gameUuid, m] as const] : []))),
    [feed]
  )
  const raising = new Map(
    feed.wave.enclos.filter((w) => w.phase !== 'done').map((w) => [w.enclosId, w])
  )
  const gameBars = new Map<number, FeedBars>()
  for (const p of feed.bridge?.surveyed ?? []) gameBars.set(p.index, p)
  if (feed.bridge?.openPaddock) gameBars.set(feed.bridge.openPaddock.index, feed.bridge.openPaddock)

  const held = heldSteps(feed)
  const cycle = async (action: 'start' | 'stop' | 'hold' | 'release', steps?: CycleStep[]) => {
    setBusy(true)
    try {
      onCycle((await api.cycle(species, action, steps)).cycle)
      setError('')
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const toggleHold = (step: CycleStep) => {
    const next = held.includes(step) ? held.filter((s) => s !== step) : [...held, step]
    return next.length ? cycle('hold', next) : cycle('release')
  }

  const count = (f: (m: FeedMount) => boolean) => feed.mounts.filter(f).length
  const waiting = feed.commands.filter((c) => c.state === 'pending' || c.state === 'sent').length
  const recent = feed.commands.filter((c) => c.state !== 'pending').slice(0, 6)
  const on = !!feed.cycle?.on
  const herd = [
    ['fécondes', count((m) => m.status === 'feconde')],
    ['fertiles', count((m) => m.status === 'fertile')],
    ['stériles', count((m) => m.status === 'sterile')],
    ['en enclos', count((m) => m.enclosId !== null)]
  ] as const

  return (
    <div className="pane lv">
      {feed.problems.map((p) => (
        <div key={p.key} role="alert" className={`hm-alert ${p.level}`}>
          {p.text}
        </div>
      ))}
      {error && <div className="hm-alert problem">{error}</div>}

      <Round feed={feed} now={now} />

      <div className="hm-control">
        <button
          type="button"
          disabled={busy}
          className={on ? 'ghost' : ''}
          onClick={() => cycle(on ? 'stop' : 'start')}
        >
          {on ? 'Arrêter le pilote auto' : 'Démarrer le pilote auto'}
        </button>
        {on && (
          <span className="lv-hold">
            <span className="muted">Attendre mon accord avant :</span>
            {HOLD_STEPS.map(([step, label]) => (
              <label key={step} className="lv-chk">
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={held.includes(step)}
                  onChange={() => toggleHold(step)}
                />
                {label}
              </label>
            ))}
          </span>
        )}
      </div>

      <h3 className="lv-h">Enclos</h3>
      <div className="lv-grid">
        {feed.enclos.map((e) => (
          <EnclosCard
            key={e.id}
            e={e}
            game={e.gameId ? gameBars.get(Number(e.gameId)) : undefined}
            members={e.mountIds.flatMap((id) => byId.get(id) ?? [])}
            raising={raising.get(e.id)}
            waits={raising.size > 0 && !raising.has(e.id) && !!e.gameId && refills(feed)}
            refuelAt={FUEL_STEPS[status?.options.fuelStep ?? DEFAULT_FUEL_STEP].at}
            now={now}
          />
        ))}
      </div>

      <div className="hm-foot">
        <Health feed={feed} status={status} now={now} />
        <section className="card">
          <div className="card-label">
            Dernières actions{waiting ? ` · ${waiting} en file` : ''}
          </div>
          <ul className="hm-actions">
            {recent.map((c) => (
              <li key={c.id} className={c.state} title={c.error ?? ''}>
                <span className="muted">{clock(c.ackedAt ?? c.leasedAt ?? c.createdAt)}</span>
                <span>{describe(c, byUuid)}</span>
                <span className="muted">
                  {c.state === 'done' ? '✓' : c.state === 'failed' ? 'échec' : 'en cours'}
                </span>
              </li>
            ))}
            {!recent.length && <li className="muted">aucune</li>}
          </ul>
        </section>
        <section className="card">
          <div className="card-label">Troupeau</div>
          <div className="card-value">{feed.mounts.length}</div>
          <div className="card-sub">
            {herd.map(([label, n]) => (
              <span key={label}>
                <b>{n}</b> {label}
              </span>
            ))}
          </div>
        </section>
      </div>
    </div>
  )
}
