// Crosses and clonings in one session, against a small game (fake-game.ts): asserted on what the
// game was sent and what it holds in the end.
import { afterEach, describe, expect, it } from 'vitest'
import {
  breedPairs,
  type CloneEnd,
  type CrossAsk,
  type CrossEnd,
  childrenOf,
  clonePairs,
  type LabOptions
} from '../packages/live/src/bridge.js'
import { FakeGame } from './fake-game.js'

let game: FakeGame
afterEach(() => game.close())

/** `n` pairs of a male and a female, in the étable. */
const pairs = (n: number) =>
  Array.from({ length: n }, () => ({
    a: game.add({ sex: 'M' }).uuid,
    b: game.add({ sex: 'F' }).uuid
  }))
const breed = async (asks: CrossAsk[], opts: LabOptions = {}) => {
  const ends: CrossEnd[] = []
  await breedPairs(
    await game.client(),
    asks,
    async (_i, end) => {
      ends.push(end)
      return true
    },
    opts
  )
  return ends
}
const children = (end: CrossEnd) => (end.state === 'landed' ? end.seen.map((c) => c.uuid) : end)

describe('breedPairs', () => {
  for (const [name, underTab, keepTab] of [
    ['handing the window back between them', 'gone', false],
    ['with the tab kept open', 'live', true],
    ['with the tab kept open on a client that hides the paddock lists behind it', 'gone', true],
    ['with the tab kept open on a client that freezes the lists behind it', 'frozen', true]
  ] as const)
    it(`three crosses, each child to its own cross, ${name}`, async () => {
      game = new FakeGame()
      game.underTab = underTab
      game.many(20)
      const asks = pairs(3)
      const ends = await breed(asks, { keepTab })
      expect(game.validated.map(({ a, b }) => ({ a, b }))).toEqual(asks)
      const born = [...game.rides.values()].filter((r) => r.uuid.endsWith('c111'))
      expect(ends.map(children)).toEqual(born.map((r) => [r.uuid]))
      expect(game.shown).toBe('paddock')
    }, 15_000)

  it('goes on after twins, though the window keeps naming the second one', async () => {
    game = new FakeGame()
    const asks = pairs(3)
    game.twins.add(asks[0]!.a)
    const ends = await breed(asks, { showMs: 500 })
    const born = [...game.rides.keys()].filter((u) => u.endsWith('c111'))
    expect(ends.map(children)).toEqual([[born[0], born[1]], [born[2]], [born[3]]])
  }, 15_000)

  it('goes on after twins of an earlier session, the second one since put in an enclos', async () => {
    game = new FakeGame()
    const [first, next] = pairs(2)
    game.twins.add(first!.a)
    const [twins] = await breed([first!])
    const [, second] = children(twins!) as string[]
    game.rehouse(second!, 2)
    const [end] = await breed([next!], { showMs: 500 })
    expect(children(end!)).toEqual([[...game.rides.keys()].at(-1)])
  }, 15_000)

  it('stops at a pair the game refuses: window handed back, the later pairs unsent', async () => {
    game = new FakeGame()
    const asks = pairs(3)
    game.refused.add(asks[1]!.b)
    const ends = await breed(asks)
    expect(ends.map((e) => e.state)).toEqual(['landed', 'failed', 'unsent'])
    expect(game.validated).toHaveLength(1)
    expect(game.rides.get(asks[1]!.a)!.fertile).toBe(true)
    expect(game.shown).toBe('paddock')
  }, 15_000)

  it('never validates another pair than the one asked', async () => {
    game = new FakeGame()
    const asks = pairs(2)
    game.intruder = game.add({ sex: 'F' }).uuid
    const ends = await breed(asks)
    expect(game.validated).toEqual([])
    expect(ends.map((e) => e.state)).toEqual(['failed', 'unsent'])
    expect(game.shown).toBe('paddock')
  }, 15_000)

  it('sends a cross that got no answer once, and tells it by what the stable shows', async () => {
    game = new FakeGame()
    const asks = pairs(3)
    game.silent.set(asks[0]!.a, 'crossed')
    const ends = await breed(asks, { waitMs: 300 })
    expect(game.validated).toHaveLength(1)
    expect(ends.map((e) => e.state)).toEqual(['unsure', 'unsent', 'unsent'])
    const end = ends[0] as Extract<CrossEnd, { state: 'unsure' }>
    // The next read of the stable names the child: what it lists that was not there before.
    const child = [...game.rides.keys()].at(-1)!
    expect(childrenOf(game.in(0), end.known)).toEqual([child])
    expect(game.shown).toBe('paddock')
  })

  it('stops between two crosses when asked to', async () => {
    game = new FakeGame()
    const ends = await breed(pairs(3), { stopped: () => game.validated.length > 0 })
    expect(ends.map((e) => e.state)).toEqual(['landed', 'unsent', 'unsent'])
    expect(game.validated).toHaveLength(1)
  })

  it('opens the tab anew when it shows but takes no ride', async () => {
    game = new FakeGame()
    game.deafTabs = 1
    const ends = await breed(pairs(1))
    expect(ends.map((e) => e.state)).toEqual(['landed'])
    expect(game.validated).toHaveLength(1)
  })

  it('chooses the sex with an Animakina', async () => {
    game = new FakeGame()
    game.makinas = [{ id: 11, qty: 5, gen: 8, sexChoice: true }]
    const ends = await breed([
      { ...pairs(1)[0]!, sex: 'F' },
      { ...pairs(1)[0]!, sex: 'M' }
    ])
    expect(ends.map((e) => e.state === 'landed' && e.seen.map((c) => c.sex))).toEqual([
      ['F'],
      ['M']
    ])
    expect(game.makinas[0]!.qty).toBe(3)
  })

  it('spends the lowest Animakina that covers the cross, whatever its generation', async () => {
    game = new FakeGame()
    game.makinas = [
      { id: 13, qty: 1, gen: 10, sexChoice: true },
      { id: 11, qty: 1, gen: 3, sexChoice: true },
      { id: 12, qty: 1, gen: 9, sexChoice: true }
    ]
    await breed([{ ...pairs(1)[0]!, sex: 'F', targetGen: 4 }])
    expect(game.validated).toMatchObject([{ makina: 12, sex: 'F' }])
  })

  it('goes on to the next Animakina when the game refuses one, lower generations last', async () => {
    game = new FakeGame()
    game.makinas = [
      { id: 11, qty: 1, gen: 3, sexChoice: true },
      { id: 12, qty: 1, gen: 9, sexChoice: true }
    ]
    game.useless.add(12)
    const [end] = await breed([{ ...pairs(1)[0]!, sex: 'F', targetGen: 4 }])
    expect(end!.state).toBe('landed')
    expect(game.validated).toMatchObject([{ makina: 11, sex: 'F' }])
    expect(game.makinas.map((m) => m.qty)).toEqual([0, 1])
  }, 25_000)

  it('leaves the slots alone when no Optimakina was put in', async () => {
    game = new FakeGame()
    game.makinas = [{ id: 12, qty: 1, gen: 8, sexChoice: false }]
    // The one in stock is owed to a cross of a higher generation.
    const [end] = await breed([{ ...pairs(1)[0]!, optimakina: { targetGen: 7, ahead: [8] } }])
    expect(end).toMatchObject({
      state: 'landed',
      prepared: { optimakina: 'kept for higher generations' }
    })
    expect(game.validated).toMatchObject([{ makina: null }])
    expect(game.resets).toBe(1) // the finished result, nothing before it
  })

  it('takes a refused Optimakina out again before the Animakina', async () => {
    game = new FakeGame()
    game.makinas = [
      { id: 12, qty: 1, gen: 8, sexChoice: false },
      { id: 11, qty: 1, gen: 8, sexChoice: true }
    ]
    game.useless.add(12)
    const [end] = await breed([{ ...pairs(1)[0]!, optimakina: true, sex: 'F' }])
    expect(end!.state).toBe('landed')
    expect(game.validated).toMatchObject([{ makina: 11, sex: 'F' }])
    expect(game.makinas.map((m) => m.qty)).toEqual([1, 0])
  }, 15_000)
})

describe('clonePairs', () => {
  it('clones each pair once and says which ride of it is left', async () => {
    game = new FakeGame()
    const asks = pairs(3)
    for (const r of game.rides.values()) r.fertile = false
    const ends: CloneEnd[] = []
    await clonePairs(await game.client(), asks, async (_i, end) => {
      ends.push(end)
      return true
    })
    expect(ends.map((e) => e.state === 'landed' && [e.seen.listed, e.result?.uuid])).toEqual(
      asks.map(({ a }) => [[a], a])
    )
    expect([...game.rides.keys()].sort()).toEqual(asks.map(({ a }) => a).sort())
    expect(game.shown).toBe('paddock')
  })
})

describe('childrenOf', () => {
  const [x, y, z] = ['1', '2', '3'].map((n) => `0000000${n}-0000-4000-8000-000000000000`) as [
    string,
    string,
    string
  ]
  it('is what the window named once listed, else what is new', () => {
    expect(childrenOf([x, y, z], new Set([x]), [z, null])).toEqual([z])
    expect(childrenOf([x, y], new Set([x]), [null, null])).toEqual([y])
    expect(childrenOf([x], new Set([x]), [y, null])).toBeUndefined()
    expect(childrenOf([x, y], new Set([x]), [y, z])).toBeUndefined() // the second twin is to come
    expect(childrenOf([x, y, z], new Set([x, y]), [z, y])).toEqual([z]) // y: a twin born before
  })
})
