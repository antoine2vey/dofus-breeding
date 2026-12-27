import { type CycleInput, cycleNext, refusedAfter, type Wave } from '@dd/core'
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
        toRaise: 18
      })
    ).toEqual({
      kind: 'start',
      step: 'raise'
    })
  })

  it('never restarts a step that achieved nothing', () => {
    expect(cycleNext({ ...base, canBreed: true, toRaise: 3, refused: ['breed'] })).toEqual({
      kind: 'start',
      step: 'raise'
    })
    expect(cycleNext({ ...base, toRaise: 3, refused: ['raise'] }).kind).toBe('stuck')
    expect(
      cycleNext({ ...base, canBreed: true, canClone: true, refused: ['breed', 'clone'] })
    ).toEqual({ kind: 'stuck', steps: ['breed', 'clone'], raising: false })
  })

  it('remembers a refused step until another one achieves something', () => {
    const breed = refusedAfter([], { step: 'breed', productive: false, refused: true })
    expect(refusedAfter(breed, { step: 'clone' })).toEqual(['breed'])
    expect(refusedAfter(breed, { step: 'clone', productive: false })).toEqual(['breed'])
    const both = refusedAfter(breed, { step: 'clone', productive: false, refused: true })
    expect(both).toEqual(['breed', 'clone'])
    expect(refusedAfter(both, { step: 'raise', productive: true })).toEqual([])
  })

  it('does not call a step refused that merely had nothing to do', () => {
    expect(refusedAfter([], { step: 'breed', productive: false })).toEqual([])
    const nothing = { step: 'breed' as const, productive: false }
    expect(cycleNext({ ...base, canBreed: true, toRaise: 3, last: nothing })).toEqual({
      kind: 'start',
      step: 'raise'
    })
    expect(cycleNext({ ...base, canBreed: true, last: nothing }).kind).toBe('stuck')
    const raising = { ...base, wave: wave('build'), waveMembersOut: false, overlap: true }
    expect(cycleNext({ ...raising, canBreed: true, last: nothing }).kind).toBe('wait')
  })

  it('is dry when there is nothing to cross, clone or raise, whatever the steps gave', () => {
    expect(cycleNext(base)).toEqual({ kind: 'dry' })
    expect(cycleNext({ ...base, refused: ['breed'] }).kind).toBe('dry')
  })

  it('clones after the breeding run, before the next wave', () => {
    const afterBreed = {
      ...base,
      wave: wave('done'),
      canClone: true,
      toRaise: 9
    }
    expect(cycleNext(afterBreed)).toEqual({ kind: 'start', step: 'clone' })
    // a cross still possible goes first
    expect(
      cycleNext({ ...base, wave: wave('done'), canClone: true, toRaise: 9, canBreed: true })
    ).toEqual({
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
        toRaise: 9
      })
    ).toEqual({
      kind: 'start',
      step: 'raise'
    })
    expect(cycleNext({ ...base, canClone: true, toRaise: 9, refused: ['clone'] })).toEqual({
      kind: 'start',
      step: 'raise'
    })
  })
})

describe('cycleNext with overlap', () => {
  const both: CycleInput = { ...base, canBreed: true, canClone: true, toRaise: 12, overlap: true }
  const during: CycleInput = {
    ...both,
    wave: wave('build'),
    waveMembersOut: false,
    openCommands: 4
  }

  it('fills the enclos first, then breeds and clones beside them', () => {
    expect(cycleNext(both)).toEqual({ kind: 'start', step: 'raise' })
    expect(cycleNext(during)).toEqual({ kind: 'start', step: 'breed' })
    expect(cycleNext({ ...during, breedingOn: true }).kind).toBe('wait')
    expect(cycleNext({ ...during, canBreed: false })).toEqual({ kind: 'start', step: 'clone' })
    expect(cycleNext({ ...during, canBreed: false, canClone: false }).kind).toBe('wait')
    expect(cycleNext({ ...during, refused: ['breed', 'clone'] })).toEqual({
      kind: 'stuck',
      steps: ['breed', 'clone'],
      raising: true
    })
  })

  it('starts the enclos even while crosses go on, once there are mounts to fill one', () => {
    expect(cycleNext({ ...both, breedingOn: true })).toEqual({ kind: 'start', step: 'raise' })
    expect(cycleNext({ ...both, breedingOn: true, toRaise: 9 }).kind).toBe('wait')
    expect(cycleNext({ ...both, toRaise: 9 })).toEqual({ kind: 'start', step: 'breed' })
    expect(cycleNext({ ...both, canBreed: false, canClone: false, toRaise: 3 })).toEqual({
      kind: 'start',
      step: 'raise'
    })
  })

  it('goes one step after the other without it', () => {
    expect(cycleNext({ ...both, overlap: false })).toEqual({ kind: 'start', step: 'breed' })
    expect(cycleNext({ ...during, overlap: false }).kind).toBe('wait')
  })
})
