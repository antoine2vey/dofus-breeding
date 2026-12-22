// Moves by group, against a small game (fake-game.ts): asserted on where the game's rides end up.
import { afterEach, describe, expect, it } from 'vitest'
import {
  type ClickRamp,
  moveRides,
  openPaddock,
  readOpenBars,
  setFocus
} from '../packages/live/src/bridge.js'
import { FAST, FakeGame } from './fake-game.js'

let game: FakeGame
afterEach(() => game.close())
const opts = { settleMs: 200, landMs: 500 }
const into = (uuids: string[], destination: number) =>
  uuids.map((uuid) => ({ uuid, destination, from: 0 }))
const outOf = (uuids: string[], from: number) =>
  uuids.map((uuid) => ({ uuid, destination: 0, from }))
const full: ClickRamp = { size: 10, need: 1, landed: 0 }

describe('moveRides', () => {
  it('puts ten rides in a paddock, each confirmed, opening it once', async () => {
    game = new FakeGame()
    const rides = game.many(12)
    const run = await moveRides(await game.client(), into(rides.slice(0, 10), 3), opts)
    expect(run.outcomes.map((o) => o.ok)).toEqual(Array(10).fill(true))
    expect(game.in(3).sort()).toEqual(rides.slice(0, 10).sort())
    expect(game.in(0)).toHaveLength(2)
    expect(run.opened).toHaveLength(1)
    expect(run.groups).toEqual([2, 4, 4])
  })

  it('takes rides out of a closed paddock, wherever the app has them come from', async () => {
    game = new FakeGame()
    const a = game.many(3, { at: 4 })
    const b = game.many(2, { at: 1 })
    const run = await moveRides(await game.client(), [...outOf(a, 4), ...into([b[0]!], 2)], opts)
    expect(run.outcomes.every((o) => o.ok)).toBe(true)
    expect(game.in(0).sort()).toEqual([...a].sort())
    expect(game.in(2)).toEqual([b[0]])
    expect(game.in(1)).toEqual([b[1]])
  })

  it('clicks nothing for a ride that is already there', async () => {
    game = new FakeGame()
    const [there, not] = [game.add({ at: 1 }).uuid, game.add().uuid]
    const run = await moveRides(await game.client(), into([there, not], 1), opts)
    expect(run.outcomes.map((o) => !!o.already)).toEqual([true, false])
    expect(game.clicked).toEqual([not])
  })

  it('tries again only the ride that was missed', async () => {
    game = new FakeGame()
    const rides = game.many(6)
    game.dropOnce.add(rides[2]!)
    const run = await moveRides(await game.client(), into(rides, 2), { ...opts, ramp: full })
    expect(run.outcomes.map((o) => o.ok)).toEqual(Array(6).fill(true))
    expect(game.in(2).sort()).toEqual([...rides].sort())
    expect(game.clicked).toHaveLength(6) // none of the landed ones twice
    expect(run.ramp.size).toBe(1)
  })

  it('never clicks again a ride that lands late', async () => {
    game = new FakeGame()
    const rides = game.many(3)
    game.moveDelay.set(rides[1]!, 400)
    const run = await moveRides(await game.client(), into(rides, 2), { ...opts, ramp: full })
    expect(run.outcomes.map((o) => o.ok)).toEqual([true, true, true])
    expect(game.in(2)).toHaveLength(3)
    expect(game.clicked).toHaveLength(3)
  })

  it('goes on one click at a time in a game that takes only one', async () => {
    game = new FakeGame()
    game.clicksAtOnce = 1
    const rides = game.many(5)
    const client = await game.client()
    const run = await moveRides(client, into(rides, 2), { ...opts, landMs: 300 })
    expect(run.outcomes.map((o) => o.ok)).toEqual(Array(5).fill(true))
    expect(game.in(2)).toHaveLength(5)
    expect(run.groups).toEqual([2, 1, 1, 1, 1])
    // Remembered from one job to the next.
    const more = await moveRides(client, outOf(rides.slice(0, 1), 2), { ...opts, ramp: run.ramp })
    expect(more.groups).toEqual([1])
  })

  it('gives up on a ride that never lands, after two clicks, and says so of it alone', async () => {
    game = new FakeGame()
    const rides = game.many(3)
    game.moveDelay.set(rides[0]!, 60_000)
    const run = await moveRides(await game.client(), into(rides, 2), { ...opts, landMs: 200 })
    expect(run.outcomes.map((o) => o.ok)).toEqual([false, true, true])
    expect(run.outcomes[0]!.error).toMatch(/never listed/)
    expect(game.clicked.filter((u) => u === rides[0])).toHaveLength(2)
  })

  it('never puts an eleventh ride in a paddock', async () => {
    game = new FakeGame()
    game.many(7, { at: 2 })
    const rides = game.many(5)
    const run = await moveRides(await game.client(), into(rides, 2), { ...opts, ramp: full })
    expect(run.outcomes.map((o) => o.ok)).toEqual([true, true, true, false, false])
    expect(run.outcomes[4]!.error).toMatch(/full/)
    expect(game.clicked).toHaveLength(3)
  })

  it('sends no more clicks once asked to stop, and gives the rest back', async () => {
    game = new FakeGame()
    const rides = game.many(6)
    const run = await moveRides(await game.client(), into(rides, 2), {
      ...opts,
      stopped: () => game.clicked.length > 0
    })
    expect(run.outcomes.map((o) => (o.ok ? 'moved' : o.unsent ? 'given back' : 'failed'))).toEqual([
      'moved',
      'moved',
      'given back',
      'given back',
      'given back',
      'given back'
    ])
    expect(game.in(2)).toHaveLength(2)
  })
})

describe('openPaddock', () => {
  it("goes on as soon as the paddock's own list and bars are in, not before", async () => {
    game = new FakeGame(3, { ...FAST, load: 250 })
    game.many(10, { at: 1 })
    game.many(10, { at: 2 })
    game.bars.get(2)!.add(3)
    const client = await game.client()
    const r = await openPaddock(client, 2, { settleMs: 5000 })
    expect(r).toMatchObject({ ok: true, seen: true })
    expect(r.ms).toBeLessThan(1500)
    expect(await readOpenBars(client)).toMatchObject({ index: 2, checked: [2] })
  })

  it('gives an empty paddock after an empty one its full time when only a list could tell', async () => {
    game = new FakeGame(3, { ...FAST, load: 60_000 })
    const r = await openPaddock(await game.client(), 2, { settleMs: 300, rides: true })
    expect(r).toMatchObject({ ok: true, seen: false })
    expect(r.ms).toBeGreaterThanOrEqual(300)
  })
})

it('setFocus: bars are clicked one at a time, off before on', async () => {
  game = new FakeGame()
  game.bars.get(2)!.add(2).add(6)
  const out = await setFocus(await game.client(), 2, ['endurance', 'xp'], { settleMs: 200 })
  expect(out.ok).toBe(true)
  // The game takes one gauge request at a time and drops the others.
  expect([...game.bars.get(2)!].sort()).toEqual([3, 6])
})
