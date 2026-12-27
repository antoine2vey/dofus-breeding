import { Link } from 'react-router-dom'
import type { Step, Timeline } from '../timeline'
import type { LiveFeed } from '../types'
import { outlookOf } from '../verdict'
import { Owned, Page } from './shared'
import { StepRow } from './steps'

const Group = ({ title, steps, now }: { title: string; steps: ReadonlyArray<Step>; now: number }) =>
  steps.length > 0 && (
    <>
      <h2 className="when">{title}</h2>
      <div className="small">
        {steps.map((s, i) => (
          <StepRow key={`${s.kind}${s.title}${s.note ?? ''}`} step={s} now={now} first={!i} small />
        ))}
      </div>
    </>
  )

/** Everything known of what comes. */
export function Suite({
  timeline,
  feed,
  owned,
  total,
  now
}: {
  timeline: Timeline
  feed: LiveFeed
  owned: number
  total: number
  now: number
}) {
  const outlook = outlookOf({ kind: 'calm' }, feed.forecast, now)
  return (
    <Page title="La suite" footer={<Owned owned={owned} total={total} outlook={outlook} />}>
      <Group title="Aujourd’hui" steps={timeline.today} now={now} />
      <Group title="Demain et après" steps={timeline.later} now={now} />
      <p className="tools s m">
        <Link to="/enclos" className="u">
          Voir les enclos
        </Link>
      </p>
    </Page>
  )
}
