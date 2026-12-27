// What a problem is about, when the page shows or offers more than its text.

import { DEFAULT_FUEL_STEPS } from './refuel.js'

export type NoticeAbout =
  /** The purchases' budget over 24 h holds a supply trip back. */
  | {
      readonly kind: 'budget'
      /** Kamas the budget is short of for the cheapest purchase needed. */
      readonly short: number
      /** When enough of the last 24 h's spending is forgotten (Unix ms). */
      readonly retryAt: number
    }
  /** Bars left without extracts: they run on slower, or stop. */
  | {
      readonly kind: 'extracts'
      /** `bar` by bridge bar kind, `paddock` by game index. */
      readonly lacking: ReadonlyArray<{ readonly bar: number; readonly paddock: number }>
    }

const isCount = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) > 0

/** As sent by the companion; undefined when it is not one of these. */
export const parseNoticeAbout = (raw: unknown): NoticeAbout | undefined => {
  if (typeof raw !== 'object' || raw === null) return undefined
  const { kind, short, retryAt, lacking } = raw as Record<string, unknown>
  if (kind === 'budget')
    return isCount(short) && isCount(retryAt) ? { kind, short, retryAt } : undefined
  if (kind !== 'extracts' || !Array.isArray(lacking) || !lacking.length) return undefined
  const bars: Array<{ bar: number; paddock: number }> = []
  for (const x of lacking) {
    const { bar, paddock } = (x ?? {}) as Record<string, unknown>
    if (!(bar === 0 || isCount(bar)) || bar >= DEFAULT_FUEL_STEPS.length || !isCount(paddock))
      return undefined
    bars.push({ bar, paddock })
  }
  return { kind, lacking: bars }
}
