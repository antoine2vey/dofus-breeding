import type { Forecast } from '@dd/core'
import { describe, expect, it } from 'vitest'
import type { DesktopStatus, GameRestart, LiveFeed } from '../web/src/types.js'
import {
  goesOn,
  outlookOf,
  raisedBudget,
  titleOf,
  toneOf,
  verdictOf,
  type World
} from '../web/src/verdict.js'

const MIN = 60_000
const NOW = new Date(2026, 11, 27, 11, 48).getTime()

const forecast: Forecast = {
  at: NOW,
  games: 8,
  horizonMs: 60 * 24 * 60 * MIN,
  total: 120,
  missing: 84,
  all: 8,
  unfinished: 0,
  endMs: { low: 9 * 24 * 60 * MIN, mid: 17 * 24 * 60 * MIN, high: 60 * 24 * 60 * MIN },
  gained: { low: 84, mid: 84, high: 84 },
  captures: [],
  last: []
}
const group = (enclosId: number, minutes: number | null, measured = true) => ({
  enclosId,
  phase: 'love',
  eta: minutes === null ? null : { phaseMs: 0, waveMs: minutes * MIN, measured }
})
const feed = (patch: Partial<LiveFeed> = {}): LiveFeed => ({
  now: NOW,
  species: 'muldo',
  pausedUntil: null,
  problems: [],
  spentYesterday: null,
  cycle: { on: true, message: 'vague en cours : amour' },
  forecast,
  wave: { enclos: [group(1, 90), group(2, 30)] },
  breeding: null,
  cloning: null,
  enclos: [1, 2].map((id) => ({ id, gameId: String(id), focus: [], mountIds: [] })),
  mounts: [],
  ...patch
})
const desktop = (
  options: Partial<DesktopStatus['options']> = {},
  game: Partial<DesktopStatus['game']> = {}
): DesktopStatus => {
  const service = { running: true, startedAt: NOW, crashes: 0, lastError: null }
  return {
    options: {
      species: 'muldo',
      automate: true,
      refuel: true,
      fuelSteps: [3, 3, 2, 2, 2, 1],
      restock: true,
      craft: true,
      dailyBudget: 1_000_000,
      kamasReserve: 5_000_000,
      optimakina: false,
      autoInject: true,
      autoRestart: true,
      autoPause: false,
      ...options
    },
    game: { running: true, bridge: true, note: null, restart: null, ...game },
    engine: service,
    engineAnswers: true,
    companion: service,
    dataDir: ''
  }
}
const say = (patch: Partial<World> = {}) =>
  verdictOf({
    feed: feed(),
    status: desktop(),
    lost: false,
    companionDown: false,
    owned: 36,
    total: 120,
    now: NOW,
    ...patch
  })
const problem = (key: string, text = key, about?: LiveFeed['problems'][number]['about']) => ({
  key,
  level: 'problem' as const,
  text,
  ...(about ? { about } : {})
})
const restart = (kind: GameRestart['kind']) => ({ restart: { kind, since: NOW - 39 * MIN } })

const SILENT = problem('game', 'Aucune lecture du jeu depuis 4 min')
const LACKING = [{ bar: 3, paddock: 3 }]
const EXTRACTS = problem('extracts', 'Extraits manquants', { kind: 'extracts', lacking: LACKING })
const BUDGET = problem('supply', 'Limite de dépense atteinte', {
  kind: 'budget',
  short: 150_000,
  retryAt: NOW + 6 * 60 * MIN
})
const HALTED = { on: false, halted: true, message: 'arrêté : le petit n’est pas né' }

describe('verdictOf, one state at a time', () => {
  it('is calm when nothing is wrong', () => {
    expect(say()).toEqual({
      state: { kind: 'calm', enclos: { at: NOW + 30 * MIN, measured: true }, doing: null },
      next: null
    })
  })

  it('says the engine is lost, whatever was last received', () => {
    expect(say({ lost: true, feed: feed({ problems: [EXTRACTS] }) })).toEqual({
      state: { kind: 'lost' },
      next: null
    })
    expect(say({ feed: null }).state.kind).toBe('lost')
  })

  it.each([
    'failed',
    'will-not-close',
    'return-failed'
  ] as const)('needs the player after %s', (kind) => {
    const status = desktop({}, { running: false, ...restart(kind) })
    expect(say({ status, feed: feed({ problems: [SILENT] }) })).toEqual({
      state: { kind: 'relaunch-failed', why: kind, since: NOW - 39 * MIN },
      next: null
    })
  })

  it.each([
    'frozen',
    'returning',
    'asked'
  ] as const)('repairs by itself while the game is %s, unread or not', (kind) => {
    const status = desktop({}, { running: false, ...restart(kind) })
    expect(say({ status, feed: feed({ problems: [SILENT] }) }).state).toEqual({
      kind: 'restarting',
      why: kind,
      since: NOW - 39 * MIN
    })
  })

  it('tells a closed game from one that is not read', () => {
    const silent = feed({ problems: [SILENT] })
    expect(say({ feed: silent, status: desktop({}, { running: false }) }).state.kind).toBe(
      'game-closed'
    )
    expect(
      say({ feed: silent, status: desktop({}, { note: 'le jeu ne répond pas' }) }).state
    ).toEqual({ kind: 'game-unread', note: 'le jeu ne répond pas' })
    expect(say({ feed: silent, status: null }).state).toEqual({ kind: 'game-unread', note: null })
  })

  it('sees a closed game before the engine misses its reads, unless nothing needs it', () => {
    const status = desktop({}, { running: false })
    expect(say({ status }).state.kind).toBe('game-closed')
    expect(say({ status, feed: feed({ pausedUntil: NOW + MIN }) }).state.kind).toBe('calm')
    expect(say({ status, feed: feed({ pausedUntil: NOW - 5 * MIN }) }).state.kind).toBe('calm')
    expect(say({ status, feed: feed({ pausedUntil: NOW - 20 * MIN }) }).state.kind).toBe(
      'game-closed'
    )
    expect(
      say({ status, feed: feed({ cycle: { on: true, dry: true, message: '' } }) }).state.kind
    ).toBe('dry')
  })

  it('says the app no longer acts', () => {
    expect(say({ companionDown: true }).state.kind).toBe('idle')
    expect(say({ feed: feed({ problems: [problem('keep-alive')] }) }).state.kind).toBe('idle')
  })

  it('gives the reason of a halt, and does not call it stopped as well', () => {
    const problems = [problem('halted:12', 'Pilote auto arrêté : le petit n’est pas né')]
    expect(say({ feed: feed({ cycle: HALTED, problems }) })).toEqual({
      state: { kind: 'halted', why: 'le petit n’est pas né' },
      next: null
    })
  })

  it('joins the budget and the empty bars into one decision', () => {
    expect(say({ feed: feed({ problems: [EXTRACTS, BUDGET] }) })).toEqual({
      state: { kind: 'budget', short: 150_000, retryAt: NOW + 6 * 60 * MIN, lacking: LACKING },
      next: null
    })
  })

  it('joins the empty bars and what came of buying some', () => {
    const supply = problem('supply', 'Carburant manquant : Maturité pas en vente.')
    expect(say({ feed: feed({ problems: [EXTRACTS, supply] }) })).toEqual({
      state: { kind: 'extracts', lacking: LACKING, text: supply.text, purchasesOff: false },
      next: null
    })
    const status = desktop({ restock: false })
    expect(say({ status, feed: feed({ problems: [EXTRACTS] }) }).state).toMatchObject({
      purchasesOff: true
    })
  })

  it('never drops a problem it does not know, nor takes news for one', () => {
    const problems = [problem('brand-new', 'Quelque chose')]
    expect(say({ feed: feed({ problems }) }).state).toEqual({
      kind: 'check',
      text: 'Quelque chose'
    })
    const news = { key: 'supply-done', level: 'info' as const, text: 'Ravitaillement' }
    expect(say({ feed: feed({ problems: [news] }) }).state.kind).toBe('calm')
  })

  it('is stopped without a cycle, or when the app may not act', () => {
    for (const w of [
      { feed: feed({ cycle: null }) },
      { feed: feed({ cycle: { on: false, message: 'arrêté' } }) },
      { status: desktop({ automate: false }) }
    ])
      expect(say(w).state).toEqual({ kind: 'stopped', enclos: 2 })
    expect(say({ feed: feed(), status: null }).state.kind).toBe('calm')
  })

  it('asks for the word an old hold still waits for', () => {
    const cycle = { on: true, holdSteps: ['breed'], message: 'en pause avant les accouplements' }
    expect(say({ feed: feed({ cycle }) }).state).toEqual({ kind: 'held', text: cycle.message })
  })

  it('asks for captures when dry, unless every colour is there', () => {
    const captures = [{ color: 'Doré', count: 4 }]
    const dry = feed({
      cycle: { on: true, dry: true, message: '' },
      forecast: { ...forecast, captures }
    })
    expect(say({ feed: dry }).state).toEqual({ kind: 'dry', captures })
    expect(say({ feed: dry, owned: 120 }).state).toEqual({ kind: 'complete' })
  })
})

describe('verdictOf, several at once', () => {
  const all = feed({
    cycle: HALTED,
    problems: [
      problem('stuck'),
      BUDGET,
      EXTRACTS,
      problem('supply-halt'),
      problem('halted:1'),
      problem('keep-alive')
    ]
  })
  it('puts the worst first and names the one after it', () => {
    const status = desktop({}, restart('failed'))
    expect(titleOf(say({ status, feed: all }).state)).toBe('Dofus ne se relance pas.')
    expect(say({ status, feed: all }).next?.kind).toBe('idle')
    expect(say({ feed: all })).toMatchObject({ state: { kind: 'idle' }, next: { kind: 'halted' } })
  })
  it('goes on down the list as each is solved', () => {
    const order: string[] = []
    const left = [...all.problems]
    for (const gone of ['keep-alive', 'halted:1', 'supply-halt', 'supply', 'stuck']) {
      const cycle = left.some((p) => p.key === 'halted:1') ? HALTED : feed().cycle
      order.push(say({ feed: feed({ cycle, problems: left }) }).state.kind)
      left.splice(
        left.findIndex((p) => p.key === gone),
        1
      )
    }
    order.push(say({ feed: feed({ problems: left }) }).state.kind)
    expect(order).toEqual(['idle', 'halted', 'supply-halt', 'budget', 'extracts', 'extracts'])
  })
  it('never says all is well while a problem is open', () => {
    for (const p of all.problems) {
      const { state } = say({ feed: feed({ problems: [p] }) })
      expect(toneOf(state)).not.toBe('white')
    }
  })
  it('is stopped rather than restarting, and says what else is wrong', () => {
    const status = desktop({}, restart('asked'))
    const cycle = { on: false, message: 'arrêté' }
    expect(say({ status, feed: feed({ cycle }) })).toMatchObject({
      state: { kind: 'stopped' },
      next: null
    })
  })
})

describe('the calm line', () => {
  it('waits for the last enclos when a held step keeps them from taking new mounts', () => {
    const cycle = { on: true, holdSteps: ['breed'], message: 'vague en cours : amour' }
    expect(say({ feed: feed({ cycle }) }).state).toMatchObject({
      enclos: { at: NOW + 90 * MIN }
    })
  })
  it('counts from when the engine worked it out, and keeps a guess a guess', () => {
    const wave = { enclos: [group(1, 30, false), { ...group(2, 5), phase: 'done' }] }
    expect(say({ now: NOW + 10 * MIN, feed: feed({ wave }) }).state).toMatchObject({
      enclos: { at: NOW + 30 * MIN, measured: false }
    })
  })
  it('says what goes on when no enclos has a time', () => {
    const none = { wave: { enclos: [group(1, null)] } }
    const doing = (patch: Partial<LiveFeed>) => {
      const { state } = say({ feed: feed({ ...none, ...patch }) })
      return state.kind === 'calm' && state.enclos === null ? state.doing : 'not calm'
    }
    expect(doing({})).toBeNull()
    expect(doing({ breeding: { on: true } })).toBe('breeding')
    expect(doing({ cloning: { on: true } })).toBe('cloning')
    expect(doing({ pausedUntil: NOW + 1 })).toEqual({ pausedUntil: NOW + 1 })
    expect(doing({ problems: [{ key: 'supply-trip', level: 'info', text: '' }] })).toBe('trip')
  })
})

describe('what is written', () => {
  const title = (lacking: { bar: number; paddock: number }[]) =>
    titleOf({ kind: 'extracts', lacking, text: null, purchasesOff: false })
  it('names the enclos and the bars', () => {
    expect(title([{ bar: 3, paddock: 3 }])).toBe('L’enclos 3 n’a plus de Maturité.')
    expect(
      title([
        { bar: 3, paddock: 3 },
        { bar: 2, paddock: 3 }
      ])
    ).toBe('L’enclos 3 n’a plus d’Endurance ni de Maturité.')
    expect(
      title([
        { bar: 4, paddock: 1 },
        { bar: 4, paddock: 2 }
      ])
    ).toBe('2 enclos n’ont plus d’Amour.')
    expect(
      title([
        { bar: 4, paddock: 1 },
        { bar: 3, paddock: 2 }
      ])
    ).toBe('2 enclos manquent d’extraits.')
  })

  it('raises the budget by whole steps, as few as cover what is short', () => {
    expect(raisedBudget(1_000_000, 1)).toBe(1_200_000)
    expect(raisedBudget(1_000_000, 200_000)).toBe(1_200_000)
    expect(raisedBudget(1_000_000, 200_001)).toBe(1_400_000)
  })

  it('gives the date of the last colour, or how many there will be', () => {
    const { state } = say()
    expect(outlookOf(state, forecast, NOW)).toEqual({
      result: 'toutes vers le 13 janvier',
      luck: 'Selon la chance, entre le 5 janvier et le 25 février.'
    })
    // The middle game is what is told, also when some games fall short.
    expect(outlookOf(state, { ...forecast, all: 5, unfinished: 3 }, NOW)).toEqual({
      result: 'toutes vers le 13 janvier',
      luck: 'Selon la chance, dès le 5 janvier ou après le 25 février.'
    })
    const dry = { ...forecast, all: 7, gained: { ...forecast.gained, low: 80 } }
    expect(outlookOf(state, dry, NOW)?.luck).toBe('Selon la chance, entre 116 et 120.')
    const some = { ...forecast, all: 1, gained: { low: 74, mid: 82, high: 84 } }
    expect(outlookOf(state, some, NOW)).toEqual({
      result: '118 sur 120 vers le 13 janvier',
      luck: 'Selon la chance, entre 110 et 120.'
    })
  })

  it('promises no date when nothing goes on, or when it is past', () => {
    const { state } = say()
    expect(outlookOf(state, null, NOW)).toBeNull()
    expect(outlookOf(state, forecast, NOW + 18 * 24 * 60 * MIN)).toBeNull()
    const stopped = say({ feed: feed({ cycle: null }) }).state
    const broken = say({ companionDown: true }).state
    const dry = say({ feed: feed({ cycle: { on: true, dry: true, message: '' } }) }).state
    for (const s of [stopped, broken, dry]) {
      expect(outlookOf(s, forecast, NOW)).toBeNull()
      expect(goesOn(s)).toBe(false)
    }
  })
})
