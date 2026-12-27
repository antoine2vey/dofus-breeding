// A calm feed, for the tests of the first screen.
import type { Forecast } from '@dd/core'
import type { LiveFeed } from '../web/src/types.js'

export const MIN = 60_000
export const DAY = 24 * 60 * MIN
export const NOW = new Date(2026, 11, 27, 11, 48).getTime()
/** What a round takes in these feeds. */
export const ROUND = 330 * MIN

export const forecast: Forecast = {
  at: NOW,
  games: 8,
  horizonMs: 60 * DAY,
  total: 120,
  missing: 84,
  all: 8,
  unfinished: 0,
  endMs: { low: 9 * DAY, mid: 17 * DAY, high: 60 * DAY },
  gained: { low: 84, mid: 84, high: 84 },
  captures: [],
  first: [],
  last: []
}
export const group = (
  enclosId: number,
  minutes: number | null,
  measured = true,
  phase = 'love',
  phaseMinutes = minutes ?? 0
) => ({
  enclosId,
  phase,
  roundMs: ROUND,
  mountIds: [] as readonly number[],
  eta: minutes === null ? null : { phaseMs: phaseMinutes * MIN, waveMs: minutes * MIN, measured }
})
export const feed = (patch: Partial<LiveFeed> = {}): LiveFeed => ({
  now: NOW,
  species: 'muldo',
  pausedUntil: null,
  problems: [],
  spentYesterday: null,
  cycle: { on: true, message: 'vague en cours : amour' },
  forecast,
  wave: { enclos: [group(1, 90), group(2, 30)] },
  doing: null,
  born: null,
  enclos: [1, 2].map((id) => ({ id, gameId: String(id), focus: [], mountIds: [] })),
  mounts: [],
  ...patch
})
