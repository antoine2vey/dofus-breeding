// How a step of the timeline looks: its picture from the game on its own colour.

import type { CSSProperties } from 'react'
import { heroText, type Step, type StepKind, whenText } from '../timeline'
import { MountPic, useShell } from './shared'

const FILES = import.meta.glob<string>('../steps/*.webp', {
  eager: true,
  query: '?url',
  import: 'default'
})

/** The colour behind each picture, and its file when it has not the step's own name. */
const LOOK: Record<StepKind, readonly [tint: string, file?: string]> = {
  endurance: ['#c79a22'],
  maturite: ['#2489c9'],
  serenite: ['#c9a227'],
  amour: ['#d2467a'],
  pret: ['#d9752b'],
  croisements: ['#d2467a'],
  clonages: ['#4f9e3a'],
  montures: ['#a8703a'],
  recharge: ['#2489c9'],
  achat: ['#b8964a'],
  fabrication: ['#4f9e3a'],
  pause: ['#6a6fc0'],
  retour: ['#6a6fc0'],
  recap: ['#5865f2'],
  capture: ['#97744f'],
  couleur: ['#c9a227'],
  toutes: ['#c9a227', 'coupe'],
  rien: ['#c9a227', 'serenite']
}
const tint = (kind: StepKind) => ({ '--tint': LOOK[kind][0] }) as CSSProperties

function Pic({ file, size, className }: { file: string; size: number; className?: string }) {
  return (
    <img
      className={className}
      src={FILES[`../steps/${file}.webp`]}
      width={size}
      height={size}
      alt=""
    />
  )
}

/** The mount of a step that is about one, else the step's own picture. */
function StepPic({ step, size }: { step: Step; size: number }) {
  const { species } = useShell()
  return step.color ? (
    <MountPic species={species} color={step.color} size={size} />
  ) : (
    <Pic file={LOOK[step.kind][1] ?? step.kind} size={size} />
  )
}

export function Hero({ step, now }: { step: Step; now: number }) {
  const { species } = useShell()
  return (
    <div className="hero">
      <span className="glow" style={tint(step.kind)}>
        {step.pair ? (
          <span className="pairing">
            <MountPic species={species} color={step.pair[0]} size={88} />
            <Pic file="coeur" size={34} className="beat" />
            <MountPic species={species} color={step.pair[1]} size={88} />
          </span>
        ) : (
          <span className="float">
            <StepPic step={step} size={92} />
          </span>
        )}
      </span>
      <b role="status">{step.title}</b>
      <span className="m">{heroText(step, now)}</span>
    </div>
  )
}

export function StepRow({
  step,
  now,
  first = false,
  small = false
}: {
  step: Step
  now: number
  /** Nothing leads to it. */
  first?: boolean
  small?: boolean
}) {
  return (
    <div className={`step${first ? ' first' : ''}${step.when === 'next' ? ' at-once' : ''}`}>
      <span className="tile" style={tint(step.kind)}>
        <StepPic step={step} size={small ? 25 : 33} />
      </span>
      <span className="grow">
        {step.title}
        {step.note && <small>{step.note}</small>}
      </span>
      <span className="m">{whenText(step.when, now)}</span>
    </div>
  )
}
