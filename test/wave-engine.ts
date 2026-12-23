// The engine around the raising pipeline, as src/Engine.ts and src/Cycle.ts chain it, over the game
// of wave-game.ts: the same decisions (core waveFill, waveStep, cycleNext), a planner reduced to
// "raise the oldest fertile mounts, cross any two féconde, clone any two stérile".

import { type CycleStep, cycleNext } from '../packages/core/src/cycle.js'
import type { WaveMount } from '../packages/core/src/pipeline.js'
import {
  raisingIds,
  type Wave,
  waveFill,
  waveFrom,
  waveStep
} from '../packages/core/src/pipeline.js'
import type { Command, Engine, Ride, View } from './wave-game.js'

const oldest = (a: Ride, b: Ride) => a.since - b.since || a.id - b.id

/** The breeding and cloning runs, one command at a time, each on a settled herd. */
export class Runs {
  on: 'breed' | 'clone' | null = null
  done = 0
  last?: { step: CycleStep; productive?: boolean; at: number }
  constructor(
    readonly usable: (r: Ride) => boolean,
    readonly planner?: Planner
  ) {}

  pair(v: View, kind: 'breed' | 'clone'): [Ride, Ride] | null {
    if (this.planner) return this.planner.pair(v, kind)
    const ready = v.rides
      .filter((r) => r.state === (kind === 'breed' ? 'feconde' : 'sterile') && this.usable(r))
      .sort(oldest)
    const a = ready[0]
    const b = ready.find((r) => r !== a && (kind === 'clone' || r.sex !== a!.sex))
    return a && b ? [a, b] : null
  }
  start(kind: 'breed' | 'clone', now: number) {
    this.on = kind
    this.done = 0
    this.last = { step: kind, at: now }
  }
  step(v: View, blocked: boolean) {
    if (!this.on || blocked) return
    const pair = this.pair(v, this.on)
    if (!pair) {
      if (this.last?.step === this.on) this.last.productive = this.done > 0
      this.on = null
      return
    }
    const away = pair.filter((r) => r.stored !== null)
    if (away.length)
      for (const r of away) v.queue({ kind: 'move', id: r.id, to: null, from: r.stored })
    else {
      v.queue({ kind: this.on, a: pair[0].id, b: pair[1].id })
      this.done++
    }
  }
}

/** The real planner, in place of "the oldest first" (scripts/herd-sim.ts). */
export interface Planner {
  picks(v: View, wave: Wave | null): WaveMount[]
  pair(v: View, kind: 'breed' | 'clone'): [Ride, Ride] | null
}

export interface EngineOpts {
  readonly planner?: Planner
  /** The wave under way at the start. */
  readonly wave?: Wave
  /** A step is held (and done by hand as soon as the cycle asks): no refill, no overlap. */
  readonly held?: boolean
  /** Best riders first; none by default. */
  readonly riders?: (v: View, wave: Wave) => number[]
}

export class WaveEngine implements Engine {
  wave: Wave | null = null
  complete = false
  readonly runs: Runs
  constructor(readonly opts: EngineOpts = {}) {
    this.wave = opts.wave ?? null
    this.runs = new Runs((r) => !raisingIds(this.wave).has(r.id), opts.planner)
  }
  phase() {
    return this.wave?.phase ?? null
  }
  members() {
    return raisingIds(this.wave)
  }

  private picks(v: View) {
    if (this.opts.planner) return this.opts.planner.picks(v, this.wave)
    const byId = new Map(v.mounts.map((m) => [m.id, m]))
    const taken = this.members()
    return v.rides
      .filter((r) => r.state === 'fertile' && !taken.has(r.id))
      .sort(oldest)
      .map((r) => byId.get(r.id)!)
  }

  step(v: View) {
    const refill = !this.opts.held
    const more = !!this.runs.on || !!this.runs.pair(v, 'breed') || !!this.runs.pair(v, 'clone')
    if (this.wave && refill && this.wave.phase !== 'done')
      this.wave = waveFill(this.wave, this.picks(v), v.enclos, v.now, { more: true })
    const steps = v.open.some((c) => c.kind === 'move' || c.kind === 'focus')
    if (this.wave && !steps) {
      const r = waveStep(this.wave, v.mounts, v.enclos, v.now, {
        refill,
        ...(this.opts.riders ? { riders: this.opts.riders(v, this.wave) } : {})
      })
      this.wave = r.wave
      for (const m of r.moves) if (m.to === null) v.queue(moveOf(v, m.id, null))
      for (const f of r.focus) v.queue({ kind: 'focus', enclosId: f.enclosId, bars: f.bars })
      // A mount goes in once the game confirmed the enclos's bars (src/Pipeline.ts).
      const changing = new Set(r.focus.map((f) => f.enclosId))
      for (const m of r.moves)
        if (m.to !== null && !changing.has(m.to)) v.queue(moveOf(v, m.id, m.to))
    }
    const raising = !!this.wave && this.wave.phase !== 'done'
    const byId = new Map(v.rides.map((r) => [r.id, r]))
    const taken = this.members()
    const blocking = v.open.filter(
      (c) =>
        !(
          raising &&
          refill &&
          (c.kind === 'focus' ||
            (c.kind === 'move' && (taken.has(c.id) || byId.get(c.id)?.state === 'fertile')))
        )
    )
    this.runs.step(v, (raising && !refill) || blocking.length > 0)
    const last = this.runs.last
    const d = cycleNext({
      wave: this.wave,
      waveMembersOut: !this.wave || this.wave.mountIds.every((id) => byId.get(id)?.stored == null),
      breedingOn: this.runs.on === 'breed',
      cloningOn: this.runs.on === 'clone',
      openCommands: v.open.length,
      canBreed: !!this.runs.pair(v, 'breed'),
      canClone: !!this.runs.pair(v, 'clone'),
      toRaise: this.picks(v).length,
      overlap: refill,
      ...(last?.productive !== undefined && !((this.wave?.releasedAt ?? 0) > last.at)
        ? { last: { step: last.step, productive: last.productive } }
        : {})
    })
    this.complete = d.kind === 'complete'
    if (d.kind !== 'start') return
    if (d.step !== 'raise') return this.runs.start(d.step, v.now)
    this.wave = waveFrom(this.picks(v), v.enclos, v.now, { more: refill && more })
    this.runs.last = { step: 'raise', at: v.now, productive: this.wave.mountIds.length > 0 }
  }
}

const moveOf = (v: View, id: number, to: number | null): Command => ({
  kind: 'move',
  id,
  to,
  from: v.rides.find((r) => r.id === id)!.stored
})
