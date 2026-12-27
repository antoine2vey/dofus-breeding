import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createReopen, DEFAULT_PADDOCK, REOPEN_FOR_MS } from '../packages/live/src/reopen.js'
import type { Place, World } from '../packages/live/src/supply.js'

const AT = 1_000_000_000
const MASTER: Place = { x: -18, y: 2 }
const same = (a: Place, b: Place) => a.x === b.x && a.y === b.y

describe('the breeding window after the app restarted a frozen game', () => {
  let dir = ''
  let file = ''
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dd-reopen-'))
    file = join(dir, 'reopen')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  /** The window opens from the maps in `openable` only. */
  const game = (start: Place | undefined, openable: Place[], over: Partial<World> = {}) => {
    const g = { here: start, clock: AT, awake: true, open: false, did: [] as string[] }
    const world = {
      place: async () => g.here,
      busy: async () => undefined,
      travel: async (to: Place) => {
        g.did.push(`travel ${to.x},${to.y}`)
        g.here = to
      },
      openPaddocks: async () => {
        if (!openable.some((p) => g.here && same(p, g.here))) throw new Error('no window')
        g.did.push(`open at ${g.here!.x},${g.here!.y}`)
        g.open = true
      },
      paddocksOpen: async () => g.open,
      ...over
    } as World
    const reopen = createReopen({
      file,
      world: () => world,
      alive: async () => {
        g.did.push('awake')
        return g.awake
      },
      stopped: () => false,
      relog: async () => void g.did.push('relog'),
      sleep: async (ms) => {
        g.clock += ms
      },
      now: () => g.clock,
      log: () => {}
    })
    return { g, reopen }
  }
  const restarted = (at = AT) => writeFileSync(file, String(at))

  it('does nothing when the app did not restart the game', async () => {
    const { g, reopen } = game(DEFAULT_PADDOCK, [DEFAULT_PADDOCK])
    await reopen.run()
    expect(g.did).toEqual([])
  })

  it('opens it where the character stands, once', async () => {
    restarted()
    const { g, reopen } = game(MASTER, [MASTER])
    await reopen.run()
    await reopen.run()
    expect(g.did).toEqual(['awake', 'open at -18,2'])
    expect(existsSync(file)).toBe(false)
  })

  it('goes to an enclos it opens from when this one refuses (level too low)', async () => {
    restarted()
    const { g, reopen } = game(MASTER, [DEFAULT_PADDOCK])
    await reopen.run()
    expect(g.did).toEqual(['awake', 'travel -19,2', 'open at -19,2'])
    expect(existsSync(file)).toBe(false)
  })

  it('prefers the map where it was last seen open', async () => {
    const last: Place = { x: -20, y: 2 }
    const { g, reopen } = game(last, [last])
    g.open = true
    await reopen.seenOpen()
    g.open = false
    g.here = MASTER
    restarted()
    await reopen.run()
    expect(g.did).toEqual(['awake', 'travel -20,2', 'open at -20,2'])
  })

  it('touches nothing while the client loads, not even the idle detector, then tries again', async () => {
    restarted()
    const { g, reopen } = game(undefined, [MASTER])
    await reopen.run()
    expect(g.did).toEqual([])
    g.here = MASTER
    await reopen.run()
    expect(g.did).toEqual([])
    g.clock += 60_000
    await reopen.run()
    expect(g.did).toEqual(['awake', 'open at -18,2'])
  })

  it('waits when the client cannot be read, in a fight, or without the idle reset', async () => {
    restarted()
    const unreadable = game(MASTER, [MASTER], { place: () => Promise.reject(new Error('loading')) })
    await unreadable.reopen.run()
    expect(unreadable.g.did).toEqual([])
    const fighting = game(MASTER, [MASTER], { busy: async () => 'en combat' })
    await fighting.reopen.run()
    expect(fighting.g.did).toEqual([])
    const asleep = game(MASTER, [MASTER])
    asleep.g.awake = false
    await asleep.reopen.run()
    expect(asleep.g.did).toEqual(['awake'])
    expect(existsSync(file)).toBe(true)
  })

  it('leaves the game alone when the restart is old, or the file says nothing', async () => {
    for (const text of [String(AT - REOPEN_FOR_MS), '', 'x']) {
      writeFileSync(file, text)
      const { g, reopen } = game(MASTER, [MASTER])
      await reopen.run()
      expect(g.did).toEqual([])
      expect(existsSync(file)).toBe(false)
    }
  })

  it('does not take the map of a login for the one where the window opens', async () => {
    restarted()
    const { g, reopen } = game(MASTER, [DEFAULT_PADDOCK])
    // The client has an open enclos in memory, its window is closed.
    await reopen.seenOpen()
    expect(await reopen.run()).toBe(true)
    expect(g.did).toEqual(['awake', 'travel -19,2', 'open at -19,2'])
  })

  it('asks again for a walk that does not start', async () => {
    restarted()
    let asked = 0
    const { g, reopen } = game(MASTER, [DEFAULT_PADDOCK], {
      travel: async (to) => {
        if (++asked === 2) g.here = to
      }
    })
    expect(await reopen.run()).toBe(true)
    expect(asked).toBe(2)
    expect(g.did).toEqual(['awake', 'open at -19,2'])
  })

  it('has the game started again after 3 failures, twice at most', async () => {
    restarted()
    const { g, reopen } = game(DEFAULT_PADDOCK, [])
    for (let i = 0; i < 12; i++) {
      expect(await reopen.run()).toBe(false)
      g.clock += 60_000
    }
    expect(g.did.filter((d) => d !== 'awake')).toEqual(['relog', 'relog'])
    expect(g.did.indexOf('relog')).toBe(3)
  })

  it('gives up a walk that does not arrive', async () => {
    restarted()
    const { g, reopen } = game(MASTER, [DEFAULT_PADDOCK], { travel: async () => {} })
    expect(await reopen.run()).toBe(false)
    expect(g.did).toEqual(['awake'])
    expect(existsSync(file)).toBe(true)
  })
})
