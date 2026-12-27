// The same strategies on the app's own detailed game (packages/core/src/wave-game.ts: ticks, moves,
// failed commands, the real enclos engine), to check what the fast model says. Slow: about a minute
// a game.
//
//   npx tsx scripts/strategy-lab/check.ts --db <copy of live.db> --strategies app,market
//     [--seeds 3] [--from 1] [--level 31] [--days 40]

import { drawChild } from '../../packages/core/src/forecast.js'
import type { Wave, WaveMount } from '../../packages/core/src/pipeline.js'
import { raisingIds } from '../../packages/core/src/pipeline.js'
import { type Planner, WaveEngine } from '../../packages/core/src/wave-engine.js'
import { DAY, type Ride, rng, simulation, type View } from '../../packages/core/src/wave-game.js'
import { arg, loadHerd } from './herd.js'
import { COLOURS, gen, type Mount, S, type Strategy, type World } from './model.js'
import { entryOf } from './strategies.js'

const level = Number(arg('level', '31'))
const { start, wave: startWave, focus } = loadHerd(arg('db', ''))

class Adapter implements Planner {
  readonly obtained = new Set([
    ...start.achievements,
    ...start.mounts.filter((m) => !m.received).map((m) => m.color)
  ])
  readonly sexes = new Map<string, 'M' | 'F'>()
  private readonly answers = new Map<string, { sig: string; value: unknown }>()
  constructor(readonly strategy: Strategy) {}
  private world(v: View, wave: Wave | null): World {
    const pens = new Map(
      (wave?.groups ?? [])
        .filter((g) => g.phase !== 'done')
        .flatMap((g) => g.mountIds.map((id) => [id, g.enclosId] as const))
    )
    const mounts = v.rides.map(
      (r): Mount => ({
        id: r.id,
        color: r.color!,
        parents: r.parents ?? [],
        sex: r.sex,
        // Raised still: no parent yet, whatever its gauges say.
        state: pens.has(r.id) && r.state === 'feconde' ? 'fertile' : r.state,
        pen: pens.get(r.id) ?? null,
        serenity: r.seen.stats.serenity,
        endurance: r.seen.stats.endurance,
        maturite: r.seen.stats.maturite,
        amour: r.seen.stats.amour,
        xp: 0
      })
    )
    return { now: v.now, mounts, obtained: this.obtained, optimakinas: new Map(), level }
  }
  private once<T>(key: string, w: World, extra: string, f: () => T): T {
    const sig = `${extra};${this.obtained.size};${w.mounts.map((m) => `${m.id}${m.state[2]}${m.pen ?? ''}`).join()}`
    const known = this.answers.get(key)
    if (known?.sig === sig) return known.value as T
    const value = f()
    this.answers.set(key, { sig, value })
    return value
  }
  private wave: Wave | null = null
  picks(v: View, wave: Wave | null): WaveMount[] {
    this.wave = wave
    const free =
      v.enclos.length -
      new Set((wave?.groups ?? []).filter((g) => g.phase !== 'done').map((g) => g.enclosId)).size
    if (!free) return []
    const w = this.world(v, wave)
    const ids = this.once('raise', w, String(free), () =>
      this.strategy.raise(w, free * 10).map((m) => m.id)
    )
    const at = new Map(v.mounts.map((m) => [m.id, m]))
    return ids.map((id) => at.get(id)!)
  }
  pair(v: View, kind: 'breed' | 'clone'): [Ride, Ride] | null {
    const w = this.world(v, this.wave)
    const ids = this.once(kind, w, '', (): [number, number] | null => {
      if (kind === 'clone') {
        const p = this.strategy.clone(w)[0]
        return p ? [p[0].id, p[1].id] : null
      }
      const c = this.strategy.breed(w)[0]
      if (c?.sex) this.sexes.set(`${c.m.id}-${c.f.id}`, c.sex)
      return c ? [c.m.id, c.f.id] : null
    })
    const at = new Map(v.rides.map((r) => [r.id, r]))
    return ids ? [at.get(ids[0])!, at.get(ids[1])!] : null
  }
}

const horizon = Number(arg('days', '40')) * DAY
for (const name of arg('strategies', 'app,market').split(','))
  for (
    let seed = Number(arg('from', '1'));
    seed < Number(arg('from', '1')) + Number(arg('seeds', '3'));
    seed++
  ) {
    const t0 = Date.now()
    const planner = new Adapter(entryOf(name).make())
    const missing = new Set(COLOURS.map((c) => c.name).filter((c) => !planner.obtained.has(c)))
    const got: Array<{ g: number; day: number }> = []
    const luck = rng(seed ^ 0x0dd5)
    const engine = new WaveEngine({ planner, wave: structuredClone(startWave) })
    const raised = raisingIds(startWave)
    const sim = simulation(engine, {
      seed,
      ms: horizon,
      start: start.mounts.map((m): Ride => {
        const stats = {
          endurance: m.endurance,
          maturite: m.maturite,
          amour: m.amour,
          serenity: m.serenity
        }
        const at = raised.has(m.id) ? m.pen : null
        return {
          id: m.id,
          sex: m.sex,
          state: m.state,
          at,
          s: { ...stats },
          seen: { stats, at: 0 },
          stored: at,
          since: 0,
          color: m.color,
          parents: m.parents
        }
      }),
      penIds: start.pens,
      prepare: (_r, bars) => {
        for (const [id, f] of focus) bars.set(id, f)
      },
      cloneKeeps: true,
      serenity: (r) => Math.round(r() * 10_000) - 5000,
      rate: () => 20,
      crossMs: 4000,
      failures: 0.02,
      until: () => !missing.size,
      child: (a, b, now) => {
        const color = drawChild(S, level, false, a, b, luck)
        planner.obtained.add(color)
        if (missing.delete(color)) got.push({ g: gen(color), day: now / DAY })
        const sex = planner.sexes.get(`${a.id}-${b.id}`) ?? planner.sexes.get(`${b.id}-${a.id}`)
        return { color, parents: [a.color!, b.color!], ...(sex ? { sex } : {}) }
      }
    })
    let idle: number | null = null
    let end = 'horizon'
    while (sim.step()) {
      if (!engine.complete) {
        idle = null
        continue
      }
      idle ??= sim.now()
      if (sim.now() - idle >= 40 * 60_000) {
        end = 'dry'
        break
      }
    }
    if (!missing.size) end = 'all'
    const r = sim.result()
    const by = (d: number) => got.filter((x) => x.day <= d).length
    console.log(
      `${name} seed ${seed}: ${end} on day ${((end === 'dry' ? idle! : sim.now()) / DAY).toFixed(1)}, new colours ${got.length} (d5 ${by(5)}, d10 ${by(10)}), gen 10 ${got.filter((x) => x.g === 10).length}, first on day ${got.find((x) => x.g === 10)?.day.toFixed(1) ?? '-'}, ${r.crosses} crosses, ${r.clonings} clonings, ${Math.round((Date.now() - t0) / 1000)} s`
    )
  }
