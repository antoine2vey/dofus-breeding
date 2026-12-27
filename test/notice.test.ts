import { type NoticeAbout, parseNoticeAbout } from '@dd/core'
import { describe, expect, it, vi } from 'vitest'
import { createNotices, extractsNotice, type Notices } from '../packages/live/src/notice.js'

const budget = (retryAt: number): NoticeAbout => ({ kind: 'budget', short: 500, retryAt })

describe('parseNoticeAbout', () => {
  it('gives back what the companion sends, and nothing more', () => {
    const extracts = { kind: 'extracts', lacking: [{ bar: 0, paddock: 3 }] }
    expect(parseNoticeAbout({ ...budget(9), more: 1 })).toEqual(budget(9))
    expect(parseNoticeAbout({ ...extracts, short: 4 })).toEqual(extracts)
    const trip = { kind: 'trip', craft: false, bars: [0, 3] }
    expect(parseNoticeAbout({ ...trip, lacking: [] })).toEqual(trip)
    const refuel = { kind: 'refuel', paddock: 3 }
    expect(parseNoticeAbout({ ...refuel, bars: [1] })).toEqual(refuel)
  })

  it('refuses anything else', () => {
    for (const raw of [
      undefined,
      null,
      'budget',
      {},
      { kind: 'other' },
      { kind: 'budget', short: 0, retryAt: 9 },
      { kind: 'budget', short: 1.5, retryAt: 9 },
      { kind: 'budget', short: 500 },
      { kind: 'trip', bars: [3] },
      { kind: 'trip', craft: true, bars: [6] },
      { kind: 'refuel', paddock: 0 },
      { kind: 'extracts' },
      { kind: 'extracts', lacking: [] },
      { kind: 'extracts', lacking: [null] },
      { kind: 'extracts', lacking: [{ bar: 6, paddock: 1 }] },
      { kind: 'extracts', lacking: [{ bar: -1, paddock: 1 }] },
      { kind: 'extracts', lacking: [{ bar: 1, paddock: 0 }] },
      {
        kind: 'extracts',
        lacking: [
          { bar: 1, paddock: 1 },
          { bar: '2', paddock: 1 }
        ]
      }
    ])
      expect(parseNoticeAbout(raw)).toBeUndefined()
  })
})

describe('createNotices', () => {
  const setUp = () => {
    const sent: Array<Parameters<Notices>> = []
    const send = vi.fn<Notices>(async (...said) => void sent.push(said))
    return { sent, send, notice: createNotices(send, ['extracts']) }
  }

  it('sends a text once, and again when only what it is about changed', async () => {
    const { sent, notice } = setUp()
    await notice('supply', 'Limite atteinte', undefined, budget(1))
    await notice('supply', 'Limite atteinte', undefined, budget(1))
    await notice('supply', 'Limite atteinte', undefined, budget(2))
    await notice('supply', null)
    await notice('supply', null)
    expect(sent.map(([, text, , about]) => [text, about])).toEqual([
      ['Limite atteinte', budget(1)],
      ['Limite atteinte', budget(2)],
      [null, undefined]
    ])
  })

  it('takes down what an earlier companion left up, and nothing never said', async () => {
    const { sent, notice } = setUp()
    await notice('extracts', null)
    await notice('supply', null)
    expect(sent.map(([key, text]) => [key, text])).toEqual([['extracts', null]])
  })

  it('sends again what the backend did not get', async () => {
    const { sent, send, notice } = setUp()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    send.mockRejectedValueOnce(new Error('down'))
    await notice('supply', 'un')
    await notice('supply', 'un')
    error.mockRestore()
    expect(sent.map(([, text]) => text)).toEqual(['un'])
  })
})

it('says which extracts each enclos lacks, in words and as data', () => {
  expect(extractsNotice(new Map())).toBeNull()
  expect(
    extractsNotice(
      new Map([
        [4, [3]],
        [2, [3, 5]]
      ])
    )
  ).toEqual({
    text: 'Extraits manquants, jauges ralenties : Maturité (enclos 2, 4) · XP (enclos 2)',
    about: {
      kind: 'extracts',
      lacking: [
        { bar: 3, paddock: 2 },
        { bar: 5, paddock: 2 },
        { bar: 3, paddock: 4 }
      ]
    }
  })
})
