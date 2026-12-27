import { colorsOf, genOf } from '@dd/core'
import { colourIdToName, nameToColourId } from '@dd/protocol'
import { Link, Navigate, useParams } from 'react-router-dom'
import type { LiveFeed } from '../types'
import { outlookOf } from '../verdict'
import { Icon, MountPic, Page, useShell } from './shared'

function Pics({ colours, owned }: { colours: string[]; owned?: ReadonlySet<string> }) {
  const { species } = useShell()
  return (
    <div className="pics">
      {colours.map((name) => (
        <Link key={name} to={`/couleurs/${nameToColourId(species, name)}`}>
          <MountPic species={species} color={name} size={50} />
          <span>
            {name}
            {owned?.has(name) && (
              <>
                {' '}
                <Icon name="tick" size={11} />
                <span className="sr">obtenue</span>
              </>
            )}
          </span>
        </Link>
      ))}
    </div>
  )
}

/** « 1 à 5 », « 1 à 5 et 7 » */
const spans = (gens: number[]): string => {
  const runs: number[][] = []
  for (const g of gens) {
    const run = runs.at(-1)
    if (run && run.at(-1) === g - 1) run.push(g)
    else runs.push([g])
  }
  return runs.map((r) => (r.length > 1 ? `${r[0]} à ${r.at(-1)}` : r[0])).join(' et ')
}

export function Colours({
  feed,
  owned,
  now
}: {
  feed: LiveFeed
  owned: ReadonlySet<string>
  now: number
}) {
  const { species, verdict } = useShell()
  const colours = colorsOf(species)
  const gens = [...new Set(colours.map((c) => c.gen))]
    .sort((a, b) => a - b)
    .map((gen) => {
      const all = colours.filter((c) => c.gen === gen).map((c) => c.name)
      return { gen, all, missing: all.filter((c) => !owned.has(c)) }
    })
  const done = gens.filter((g) => !g.missing.length)
  const doneColours = done.flatMap((g) => g.all)
  const [current, ...later] = gens.filter((g) => g.missing.length)
  const outlook = outlookOf(verdict.state, feed.forecast, now)
  return (
    <Page title={`${owned.size} couleurs sur ${colours.length}`}>
      {outlook && (
        <p className="m s intro">
          {outlook.result[0]!.toUpperCase() + outlook.result.slice(1)}. {outlook.luck}
        </p>
      )}
      {done.length > 0 && (
        <details>
          <summary className="li m">
            <span>
              Génération{done.length > 1 ? 's' : ''} {spans(done.map((g) => g.gen))}
            </span>
            <span className="end">
              {doneColours.length} / {doneColours.length} <Icon name="circleTick" size={15} />
            </span>
          </summary>
          <Pics colours={doneColours} />
        </details>
      )}
      {current && (
        <section>
          <h2 className="li">
            <span>
              Génération {current.gen}, il en manque {current.missing.length}
            </span>
            <span>
              {current.all.length - current.missing.length} / {current.all.length}
            </span>
          </h2>
          <Pics colours={current.missing} />
        </section>
      )}
      {later.map((g) => (
        <details key={g.gen}>
          <summary className="li m">
            <span>Génération {g.gen}</span>
            <span>
              {g.all.length - g.missing.length} / {g.all.length}
            </span>
          </summary>
          <Pics colours={g.all} owned={owned} />
        </details>
      ))}
    </Page>
  )
}

export function Colour({
  feed,
  owned,
  setOwned
}: {
  feed: LiveFeed
  owned: ReadonlySet<string>
  setOwned: (color: string, has: boolean) => Promise<void>
}) {
  const { species, run } = useShell()
  const name = colourIdToName(species, Number(useParams().id))
  const colour = colorsOf(species).find((c) => c.name === name)
  if (!colour) return <Navigate to="/couleurs" replace />
  const has = owned.has(colour.name)
  // In the order of the name.
  const parents = [...(colour.parents ?? [])].sort(
    (a, b) => colour.name.indexOf(a) - colour.name.indexOf(b)
  )
  const count = (color: string) =>
    feed.mounts.filter((m) => m.color === color && m.status !== 'sterile').length
  return (
    <Page back="/couleurs">
      <div className="portrait">
        <MountPic species={species} color={colour.name} size={128} />
        <h1>{colour.name}</h1>
        <p className="m s">
          Génération {genOf(species, colour.name)}, {has ? 'obtenue' : 'pas encore obtenue'}
        </p>
      </div>
      {parents.length ? (
        <div className="mounts parents">
          {parents.map((parent, i) => [
            i > 0 && (
              <span key="x" className="m times">
                ×
              </span>
            ),
            <span key={parent}>
              <MountPic species={species} color={parent} size={56} />
              <br />
              {parent}
              <br />
              <span className="m s">{count(parent)} dans le troupeau</span>
            </span>
          ])}
        </div>
      ) : (
        <p className="m s portrait">Se capture en jeu.</p>
      )}
      <div className="grow" />
      <button
        type="button"
        className="u"
        onClick={() => void run(() => setOwned(colour.name, !has))}
      >
        <Icon name={has ? 'cross' : 'tick'} size={16} />
        {has ? 'Je ne l’ai pas' : 'Je l’ai déjà en jeu'}
      </button>
    </Page>
  )
}
