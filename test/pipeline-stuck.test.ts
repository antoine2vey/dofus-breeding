import { describe, expect, it } from 'vitest'
import { stuckTargets } from '../src/Pipeline.js'

describe('pipeline — what repeated failures point at', () => {
  it('a failing move freezes its mount, a failing bar change its paddock', () => {
    const herd = [
      { id: 582, gameUuid: 'd08f90f9' },
      { id: 7, gameUuid: null }
    ]
    const r = stuckTargets(
      [
        'move {"uuid":"d08f90f9","destination":0,"from":3}',
        'focus {"paddock":2,"bars":["serenityPlus","xp"]}',
        'move {"uuid":"gone-by-hand","destination":0}',
        'move not json'
      ],
      herd
    )
    expect([...r.frozen]).toEqual([582])
    expect([...r.frozenPaddocks]).toEqual([2])
  })
})
