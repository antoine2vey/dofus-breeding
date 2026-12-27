import { describe, expect, it } from 'vitest'
import { type DoingCommand, doingNow } from '../src/Doing.js'

const T = 1000
const command = (
  kind: string,
  state: string,
  payload: Record<string, unknown> = {},
  createdAt = T
): DoingCommand => ({ kind, state, payload, createdAt })
const COLORS = new Map([
  [1, 'Doré'],
  [2, 'Ivoire'],
  [3, 'Ebène'],
  [4, 'Indigo']
])
const now = (x: Partial<Parameters<typeof doingNow>[0]>) =>
  doingNow({ breeding: null, cloning: null, commands: [], colorOf: (id) => COLORS.get(id), ...x })
const breeding = { on: true, startedAt: T, bred: 0 }

describe('doingNow', () => {
  it('is nothing when no run is on and nothing goes in an enclos', () => {
    expect(now({})).toBeNull()
    expect(now({ breeding: { ...breeding, on: false } })).toBeNull()
    expect(
      now({
        commands: [
          command('move', 'pending', { destination: 0 }),
          command('move', 'done', { destination: 3 }),
          command('rename', 'pending')
        ]
      })
    ).toBeNull()
  })

  it('shows the cross the companion is at, else the first one asked for', () => {
    // Newest first, as the queue gives them.
    const second = { aId: 3, bId: 4 }
    const first = { aId: 1, bId: 2 }
    const run = { ...breeding, total: 18 }
    expect(
      now({
        breeding: run,
        commands: [command('breed', 'pending', second), command('breed', 'pending', first)]
      })
    ).toEqual({ kind: 'breed', done: 0, total: 18, pair: ['Doré', 'Ivoire'] })
    expect(
      now({
        breeding: run,
        commands: [command('breed', 'sent', second), command('breed', 'pending', first)]
      })
    ).toMatchObject({ pair: ['Ebène', 'Indigo'] })
    expect(
      now({ breeding, commands: [command('breed', 'sent', { aId: 1, bId: 99 })] })
    ).toMatchObject({ total: null, pair: null })
  })

  it('counts the crosses of this run one by one, before the group has settled', () => {
    const commands = [
      command('breed', 'sent', { aId: 1, bId: 2 }),
      command('breed', 'done'),
      command('breed', 'done'),
      command('breed', 'failed'),
      command('clone', 'done'),
      command('breed', 'done', {}, T - 1)
    ]
    expect(now({ breeding, commands })).toMatchObject({ done: 2 })
    // The run remembers more than the latest commands show.
    expect(now({ breeding: { ...breeding, bred: 12 }, commands })).toMatchObject({ done: 12 })
  })

  it('counts the clonings, then names the enclos that take new mounts', () => {
    const cloning = { on: true, startedAt: T, cloned: 1, total: 4 }
    expect(now({ cloning, commands: [command('clone', 'done')] })).toEqual({
      kind: 'clone',
      done: 1,
      total: 4
    })
    const into = [5, 3, 5].map((destination) => command('move', 'sent', { destination }))
    expect(now({ commands: into })).toEqual({ kind: 'fill', enclos: [3, 5] })
    expect(now({ cloning, commands: into })).toMatchObject({ kind: 'clone' })
  })
})
