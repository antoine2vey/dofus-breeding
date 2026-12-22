import { type CycleInput, cycleNext, type Wave } from '@dd/core'
import { describe, expect, it } from 'vitest'

const wave = (phase: Wave['phase']): Wave => ({ phase, mountIds: [1, 2], startedAt: 0, phaseAt: 0 })
const base: CycleInput = {
  wave: null,
  waveMembersOut: true,
  breedingOn: false,
  cloningOn: false,
  openCommands: 0,
  canBreed: false,
  canClone: false,
  toRaise: 0
}

describe('cycleNext', () => {
  it('waits while a wave raises, then while it withdraws its members', () => {
    expect(cycleNext({ ...base, wave: wave('love'), canBreed: true }).kind).toBe('wait')
    expect(
      cycleNext({ ...base, wave: wave('done'), waveMembersOut: false, canBreed: true }).kind
    ).toBe('wait')
  })

  it('starts breeding once the wave is done and everyone is out (amour and XP full)', () => {
    expect(cycleNext({ ...base, wave: wave('done'), canBreed: true, toRaise: 5 })).toEqual({
      kind: 'start',
      step: 'breed'
    })
  })

  it('waits for a breeding run and for open commands', () => {
    expect(cycleNext({ ...base, breedingOn: true, canBreed: true }).kind).toBe('wait')
    expect(cycleNext({ ...base, openCommands: 2, canBreed: true }).kind).toBe('wait')
  })

  it('raises the newborns when no cross is left', () => {
    expect(
      cycleNext({
        ...base,
        wave: wave('done'),
        toRaise: 18,
        last: { step: 'breed', productive: true }
      })
    ).toEqual({
      kind: 'start',
      step: 'raise'
    })
  })

  it('never restarts a step that just achieved nothing', () => {
    expect(
      cycleNext({ ...base, canBreed: true, last: { step: 'breed', productive: false } }).kind
    ).toBe('complete')
    expect(
      cycleNext({ ...base, canBreed: true, toRaise: 3, last: { step: 'breed', productive: false } })
    ).toEqual({
      kind: 'start',
      step: 'raise'
    })
    expect(
      cycleNext({ ...base, toRaise: 3, last: { step: 'raise', productive: false } }).kind
    ).toBe('complete')
  })

  it('completes when there is nothing to cross or raise', () => {
    expect(cycleNext(base)).toEqual({
      kind: 'complete',
      why: 'plus rien à accoupler, cloner ou élever'
    })
  })

  it('clones after the breeding run, before the next wave', () => {
    const afterBreed = {
      ...base,
      wave: wave('done'),
      canClone: true,
      toRaise: 9,
      last: { step: 'breed' as const, productive: true }
    }
    expect(cycleNext(afterBreed)).toEqual({ kind: 'start', step: 'clone' })
    // a cross still possible goes first
    expect(cycleNext({ ...afterBreed, canBreed: true, last: undefined })).toEqual({
      kind: 'start',
      step: 'breed'
    })
    expect(cycleNext({ ...afterBreed, cloningOn: true }).kind).toBe('wait')
  })

  it('starts the next wave once the cloning run is over', () => {
    expect(
      cycleNext({
        ...base,
        wave: wave('done'),
        toRaise: 9,
        last: { step: 'clone', productive: true }
      })
    ).toEqual({
      kind: 'start',
      step: 'raise'
    })
    expect(
      cycleNext({ ...base, canClone: true, toRaise: 9, last: { step: 'clone', productive: false } })
    ).toEqual({
      kind: 'start',
      step: 'raise'
    })
  })
})
