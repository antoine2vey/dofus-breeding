// What the companion tells the player through the app and Discord.

import type { NoticeAbout } from '@dd/core'

/** `text` null: it is over. */
export type Notices = (
  key: string,
  text: string | null,
  level?: 'info',
  about?: NoticeAbout
) => Promise<void>

/** An enclos is being filled. The backend knows this key: it is only for the page. */
export const REFUEL_NOTICE = 'refuel'

/** By bridge bar kind. */
export const BAR_NAMES = ['Sérénité −', 'Sérénité +', 'Endurance', 'Maturité', 'Amour', 'XP']

/** Sends only what changed. `keys`: those a companion before this one may have left up. The backend
 *  may be away, so this never throws: what it did not get is sent again the next time it is said. */
export const createNotices = (send: Notices, keys: ReadonlyArray<string>): Notices => {
  const nothing = JSON.stringify([null])
  const said = new Map(keys.map((key) => [key, '']))
  return async (key, text, level, about) => {
    const now = JSON.stringify(about ? [text, about] : [text])
    if ((said.get(key) ?? nothing) === now) return
    await send(key, text, level, about).then(
      () => said.set(key, now),
      (err: Error) => console.error(`notice failed: ${err.message}`)
    )
  }
}

/** `lacking`: by enclos, the bars it has no extracts for. */
export const extractsNotice = (
  lacking: ReadonlyMap<number, ReadonlyArray<number>>
): { readonly text: string; readonly about: NoticeAbout } | null => {
  const all = [...lacking]
    .sort(([a], [b]) => a - b)
    .flatMap(([paddock, bars]) => bars.map((bar) => ({ bar, paddock })))
  if (!all.length) return null
  const list = [...new Set(all.map(({ bar }) => bar))].map((bar) => {
    const paddocks = all.filter((x) => x.bar === bar).map((x) => x.paddock)
    return `${BAR_NAMES[bar]} (enclos ${paddocks.join(', ')})`
  })
  return {
    text: `Extraits manquants, jauges ralenties : ${list.join(' · ')}`,
    about: { kind: 'extracts', lacking: all }
  }
}
