import type { Species } from '@dd/core'
import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'
import { desktop, isDesktop } from '../desktop'
import { atHour, grouped, hour, lasting, sentence } from '../format'
import type { DesktopStatus, LiveFeed } from '../types'
import {
  lackingText,
  outlookOf,
  type Problem,
  raisedBudget,
  type State,
  titleOf,
  toneOf
} from '../verdict'
import { Icon, MountPic, useShell } from './shared'

const ICON: Record<State['kind'], string> = {
  lost: 'triangleWarning',
  'relaunch-failed': 'triangleWarning',
  'game-closed': 'triangleWarning',
  'game-unread': 'triangleWarning',
  idle: 'triangleWarning',
  halted: 'triangleWarning',
  'supply-halt': 'kamas',
  budget: 'kamas',
  extracts: 'flask',
  check: 'triangleWarning',
  held: 'pause',
  stopped: 'pause',
  dry: 'net',
  complete: 'success',
  restarting: 'rotate',
  calm: 'circleTick'
}

/** How long before an action that changed nothing is offered again. */
const AGAIN_MS = 90_000
const RETURN_AGAIN_MS = 30 * 60_000

const EnclosLink = ({ children }: { children: ReactNode }) => (
  <Link to="/enclos" className="u">
    {children}
  </Link>
)

/** The lines under the headline, one paragraph each. */
const detail = (state: State, now: number): ReactNode => {
  switch (state.kind) {
    case 'lost':
      return isDesktop ? null : 'Nouvel essai en cours.'
    case 'relaunch-failed': {
      const since = `Depuis ${lasting(now - state.since)}.`
      if (state.why === 'will-not-close') return `${since} Ferme‑le à la main, puis relance‑le.`
      if (state.why === 'return-failed')
        return `Nouvel essai à ${hour(state.since + RETURN_AGAIN_MS)}.`
      return `${since} Si le bouton ne suffit pas, lance‑le à la main.`
    }
    case 'game-closed':
      return null
    case 'game-unread':
      return state.note
        ? sentence(state.note)
        : isDesktop
          ? 'Ouvre la fenêtre d’élevage en jeu.'
          : 'Lance Dofus et ouvre la fenêtre d’élevage.'
    case 'idle':
      return isDesktop ? null : 'Redémarre le compagnon sur ton PC.'
    case 'halted':
      return sentence(state.why)
    case 'supply-halt':
      return sentence(state.text.replace(/^Achats bloqués, /, ''))
    case 'check':
    case 'held':
      return sentence(state.text)
    case 'budget': {
      const [who, what] = lackingText(state.lacking)
      const again = state.retryAt > now && `achat ${atHour(state.retryAt, now)}.`
      return (
        <>
          {state.lacking.length > 0 && (
            <>
              <EnclosLink>{who}</EnclosLink> {what}
              <br />
            </>
          )}
          {again && (isDesktop ? `Sinon, r${again}` : `R${again}`)}
        </>
      )
    }
    case 'extracts':
      if (state.purchasesOff)
        return (
          <>
            Les achats sont coupés dans les{' '}
            <Link to="/reglages" className="u">
              Réglages
            </Link>
            .
          </>
        )
      return state.text ? sentence(state.text) : <EnclosLink>Voir les enclos</EnclosLink>
    case 'stopped':
      if (!state.enclos) return null
      return (
        <EnclosLink>
          {state.enclos} enclos {state.enclos > 1 ? 'attendent' : 'attend'}
        </EnclosLink>
      )
    case 'dry':
      return state.captures.length
        ? 'Capture ces montures, l’élevage reprendra seul.'
        : 'Capture des montures, l’élevage reprendra seul.'
    case 'complete':
      return null
    case 'restarting':
      return (
        <>
          {state.why === 'frozen'
            ? `Il avait gelé à ${hour(state.since)}, je le relance.`
            : state.why === 'returning'
              ? 'La pause est finie, je le relance.'
              : 'Je le relance.'}
          <br />
          Rien à faire.
        </>
      )
    case 'calm':
      if (state.enclos)
        return (
          <EnclosLink>
            Prochain enclos {atHour(Math.max(now, state.enclos.at), now, state.enclos.measured)}
          </EnclosLink>
        )
      if (state.doing === 'trip') return 'Achat de carburant en cours.'
      if (state.doing === 'breeding') return 'Croisements en cours.'
      if (state.doing === 'cloning') return 'Clonages en cours.'
      if (state.doing) return `En pause jusqu’à ${hour(state.doing.pausedUntil)}.`
      return 'Rien à faire.'
  }
}

/** « Ensuite : l’enclos 3 n’a plus de Maturité. » */
const nextLine = (p: Problem): ReactNode => {
  if ('lacking' in p && p.lacking.length) {
    const [who, what] = lackingText(p.lacking)
    return (
      <>
        <EnclosLink>{who.replace(/^L/, 'l')}</EnclosLink> {what}
      </>
    )
  }
  const text = 'text' in p && p.text ? sentence(p.text) : titleOf(p)
  return text.startsWith('Dofus') ? text : text[0]!.toLowerCase() + text.slice(1)
}

/** The button pressed last. It stays off while the state it was pressed in lasts, so that nothing is
 *  asked for twice. */
export interface Pressed {
  of: string
  label: string
  at: number
}

interface Action {
  icon: string
  label: string
  do: () => Promise<unknown>
}

export function Home({
  species,
  feed,
  status,
  owned,
  total,
  now,
  setCycle,
  pressed,
  setPressed
}: {
  species: Species
  feed: LiveFeed | null
  status: DesktopStatus | null
  owned: number
  total: number
  now: number
  setCycle: (cycle: LiveFeed['cycle']) => void
  pressed: Pressed | null
  setPressed: (p: Pressed | null) => void
}) {
  const { verdict, run, error, saveOptions } = useShell()
  const { state, next } = verdict
  const options = status?.options
  const cycle = async (action: 'start' | 'release') => {
    if (options && !options.automate) await saveOptions({ automate: true, refuel: true })
    setCycle((await api.cycle(species, action)).cycle)
  }
  const actionOf = (): Action | null => {
    switch (state.kind) {
      case 'lost':
      case 'idle': {
        const service = state.kind === 'lost' ? 'engine' : 'companion'
        return options
          ? { icon: 'rotate', label: 'Redémarrer l’app', do: () => desktop.restart(service) }
          : null
      }
      case 'relaunch-failed':
      case 'game-closed':
        return { icon: 'rotate', label: 'Relancer Dofus', do: () => desktop.relaunchGame() }
      case 'halted':
      case 'stopped':
        return { icon: 'play', label: 'Reprendre', do: () => cycle('start') }
      case 'held':
        return { icon: 'play', label: 'Reprendre', do: () => cycle('release') }
      case 'budget': {
        if (!options) return null
        const dailyBudget = raisedBudget(options.dailyBudget, state.short)
        return {
          icon: 'kamas',
          label: `Passer à ${grouped(dailyBudget)}`,
          do: () => saveOptions({ dailyBudget })
        }
      }
      default:
        return null
    }
  }

  const of = JSON.stringify(state)
  const waits = pressed?.of === of && now - pressed.at < AGAIN_MS ? pressed : null
  const action = actionOf()
  const press = (a: Action) => {
    setPressed({ of, label: a.label, at: Date.now() })
    void run(() =>
      a.do().catch((e) => {
        setPressed(null)
        throw e
      })
    )
  }
  const tone = toneOf(state)
  const under = detail(state, now)
  const outlook = outlookOf(state, feed?.forecast, now)
  return (
    <main className="sheet home">
      <Link to="/reglages" className="corner" aria-label="Réglages">
        <Icon name="cog" size={20} />
      </Link>
      <div className="say">
        <span className={tone}>
          <Icon name={ICON[state.kind]} size={ICON[state.kind] === 'triangleWarning' ? 44 : 40} />
        </span>
        <div role="status">
          <h1 className={tone}>{titleOf(state)}</h1>
          {under && <p>{under}</p>}
        </div>
        {next && <p className="next">Ensuite : {nextLine(next)}</p>}
        {state.kind === 'dry' && (
          <div className="mounts">
            {state.captures.map((c) => (
              <span key={c.color}>
                <MountPic species={species} color={c.color} size={72} />
                <br />
                {c.count} {c.color}
              </span>
            ))}
          </div>
        )}
        {action && (
          <button type="button" className="go" disabled={!!waits} onClick={() => press(action)}>
            <Icon name={action.icon} size={16} />
            {waits?.label ?? action.label}
          </button>
        )}
        {error && (
          <p role="alert" className="red s">
            {error}
          </p>
        )}
      </div>
      <footer>
        {tone === 'red' ? (
          <>
            <Icon name="page" size={15} />
            <Link to="/journal" className="u">
              Journal
            </Link>
          </>
        ) : (
          <>
            <Icon name="success" size={15} />
            <Link to="/couleurs" className="u">
              {owned} couleurs sur {total}
            </Link>
            {outlook && `, ${outlook.result}`}
          </>
        )}
      </footer>
    </main>
  )
}
