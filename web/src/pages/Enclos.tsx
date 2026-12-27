import type { FuelKey } from '@dd/core'
import { hour } from '../format'
import { readyMeasured } from '../timeline'
import type { LiveFeed } from '../types'
import { goesOn } from '../verdict'
import { BARS } from './bars'
import { Icon, Page, useShell } from './shared'

const PHASE: Record<string, readonly [icons: string[], label: string]> = {
  calm: [['minus'], 'sérénité'],
  build: [['thunder', 'water'], 'endurance et maturité'],
  warm: [['plus'], 'sérénité'],
  love: [['heart'], 'amour']
}
/** An enclos the engine does not raise mounts in: the bars that run in it. */
const running = (focus: FuelKey[]): readonly [string[], string] => {
  const bars = BARS.filter((b) => focus.includes(b.key))
  return [bars.map((b) => b.icon), bars.map((b) => b.label).join(' et ') || 'aucune jauge active']
}

export function Enclos({ feed, now }: { feed: LiveFeed; now: number }) {
  const { state } = useShell().verdict
  const about = feed.problems.flatMap((p) => (p.about ? [p.about] : []))
  const budget = about.find((a) => a.kind === 'budget')
  const lacking = about.flatMap((a) => (a.kind === 'extracts' ? a.lacking : []))
  const enclos = feed.enclos
    .filter((e) => Number(e.gameId) > 0)
    .sort((a, b) => Number(a.gameId) - Number(b.gameId))
  return (
    <Page title="Enclos">
      <div className="list">
        {enclos.map((e) => {
          const empty = lacking.filter((l) => l.paddock === Number(e.gameId)).map((l) => l.bar)
          const group = feed.wave.enclos.find((g) => g.enclosId === e.id && g.phase !== 'done')
          const [icons, label] = empty.length
            ? [
                empty.map((bar) => BARS[bar]!.icon),
                `${empty.map((bar) => BARS[bar]!.name).join(' et ')} vide${empty.length > 1 ? 's' : ''}`
              ]
            : group
              ? (PHASE[group.phase] ?? [[], group.phase])
              : e.mountIds.length
                ? running(e.focus)
                : [[], 'libre']
          const when =
            empty.length && budget && budget.retryAt > now
              ? `rachat ${hour(budget.retryAt)}`
              : !empty.length && group?.eta && goesOn(state)
                ? `${readyMeasured(group.phase, group.eta) ? '' : 'vers '}${hour(Math.max(now, feed.now + group.eta.waveMs))}`
                : 'attend'
          return (
            <div className="li enc" key={e.id}>
              <span>{e.gameId}</span>
              <span className={`s ${empty.length ? 'amber' : 'm'}`}>
                {icons.map((icon) => (
                  <Icon key={icon} name={icon} size={16} />
                ))}
                {label}
              </span>
              <span className={empty.length ? 'amber' : when === 'attend' ? 'm' : undefined}>
                {when}
              </span>
            </div>
          )
        })}
      </div>
      {!enclos.length && <p className="m">Aucun enclos vu en jeu pour l’instant.</p>}
    </Page>
  )
}
