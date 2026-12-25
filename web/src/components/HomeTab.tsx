import { DEFAULT_FUEL_STEPS, type FuelSteps, stepOf } from '@dd/core'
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

/** Out of the game until a phase ends. */
const away = (feed: LiveFeed, now: number) => feed.pausedUntil !== null && now < feed.pausedUntil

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
      {away(feed, now) && (
        <p className="hm-next">
          Personnage déconnecté, reconnexion vers <b>{hour(feed.pausedUntil!)}</b>
        </p>
      )}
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
  steps,
  now
}: {
  e: LiveFeed['enclos'][number]
  game: FeedBars | undefined
  members: FeedMount[]
  raising: LiveFeed['wave']['enclos'][number] | undefined
  /** Free, and to take the next mounts to raise. */
  waits: boolean
  steps: FuelSteps
  now: number
}) {
  const [all, setAll] = useState(false)
  const rows = BARS.map((b) => ({
    ...b,
    value: game?.bars.find((x) => x.kind === b.kind)?.value ?? e.fuel[b.key] ?? 0,
    refuelAt: stepOf(steps, b.kind).at,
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
          <Meter value={b.value} max={BAR_MAX} color={b.color} mark={b.refuelAt} />
          <span className={`lv-num ${b.on && b.value <= b.refuelAt ? 'lv-warn' : ''}`}>
            {b.value.toLocaleString('fr-FR')}
          </span>
        </div>
      ))}
    </button>
  )
}

const LEFT_OUT =
  'Le troupeau tel qu’il est, joué avec le planificateur et les chances des croisements. Sans capture ni achat, ni jumeaux, ni Optimakinas.'

/** What the herd as it stands will give, and when: the games the engine plays in the background. */
function Outlook({ feed, now }: { feed: LiveFeed; now: number }) {
  const { forecast: f, playing } = feed
  if (!f)
    return playing ? (
      <section className="card" title={LEFT_OUT}>
        <div className="card-label">Prévision</div>
        <p className="muted">
          Premier calcul en cours : partie {playing.done + 1} sur {playing.of}.
        </p>
      </section>
    ) : null
  const day = (ms: number) =>
    new Date(f.at + ms).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' })
  const between = (a: number, b: number) =>
    day(a) === day(b) ? `le ${day(a)}` : `entre le ${day(a)} et le ${day(b)}`
  const owned = f.total - f.missing
  const everything = f.all === f.games
  const still = f.unfinished === f.games
  return (
    <section className="card" title={LEFT_OUT}>
      <div className="card-label">Prévision</div>
      {everything ? (
        <>
          <div className="card-value">vers le {day(f.endMs.mid)}</div>
          <div className="card-sub">
            <span>
              Les <b>{f.missing}</b> couleurs qui manquent, {between(f.endMs.low, f.endMs.high)}{' '}
              selon la chance.
            </span>
            {f.last.length > 0 && (
              <span>Les dernières : {f.last.map((c) => c.color).join(', ')}.</span>
            )}
          </div>
        </>
      ) : (
        <>
          <div className="card-value">
            {owned + f.gained.mid} / {f.total} couleurs
          </div>
          <div className="card-sub">
            <span>
              {still ? (
                <>
                  dans {Math.round(f.horizonMs / 86_400_000)} jours, et le troupeau a encore de quoi
                  croiser.
                </>
              ) : (
                <>
                  vers le <b>{day(f.endMs.mid)}</b> avec le troupeau actuel, puis plus rien à
                  croiser.
                </>
              )}
            </span>
            <span>
              Selon la chance : de {owned + f.gained.low} à {owned + f.gained.high} couleurs
              {still ? '' : `, ${between(f.endMs.low, f.endMs.high)}`}.
            </span>
            {f.captures.length > 0 && (
              <span>
                Ensuite, à capturer ou acheter :{' '}
                {f.captures.map((c) => `${c.color} × ${c.count}`).join(', ')}.
              </span>
            )}
            {f.all > 0 && (
              <span>
                Toutes les couleurs dans {f.all} partie{f.all > 1 ? 's' : ''} sur {f.games}.
              </span>
            )}
          </div>
        </>
      )}
      <p className="muted hm-forecast-foot">
        {f.games} parties jouées sur le troupeau d’il y a {ago(now, f.at)}
        {playing ? ` · nouveau calcul : ${playing.done} sur ${playing.of}` : ''}
      </p>
    </section>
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
  const paused = away(feed, now)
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
            paused || (status.game.running && status.game.bridge && !status.game.restart),
            'Jeu',
            paused
              ? `déconnecté jusqu’à ${hour(feed.pausedUntil!)}`
              : (status.game.restart ??
                  (!status.game.running
                    ? 'Dofus n’est pas lancé'
                    : (status.game.note ?? (status.game.bridge ? 'pont en place' : 'pont absent'))))
          )}
        {line(
          reading || paused,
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
            steps={status?.options.fuelSteps ?? DEFAULT_FUEL_STEPS}
            now={now}
          />
        ))}
      </div>

      <div className="hm-foot">
        <Outlook feed={feed} now={now} />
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
