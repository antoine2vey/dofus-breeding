// Dates and numbers as the page writes them.

const DAY_MS = 24 * 3600_000

export const hour = (at: number): string =>
  new Date(at).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })

/** « à 14:23 », « vers 14:23 » for a guess, « lundi à 14:23 » from a day ahead. */
export const atHour = (at: number, now: number, measured = true): string => {
  const day =
    at - now < DAY_MS ? '' : `${new Date(at).toLocaleDateString('fr-FR', { weekday: 'long' })} `
  return `${day}${measured ? 'à' : 'vers'} ${hour(at)}`
}

export const day = (at: number): string => {
  const d = new Date(at)
  const month = d.toLocaleDateString('fr-FR', { month: 'long' })
  return `${d.getDate() === 1 ? '1er' : d.getDate()} ${month}`
}

/** A length of time, to the minute. */
export const lasting = (ms: number): string => {
  const min = Math.max(1, Math.round(ms / 60_000))
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')}`
}

/** 1 200 000 */
export const grouped = (n: number): string => String(n).replace(/\B(?=(\d{3})+$)/g, '\u00a0')

/** An amount as typed, spaces allowed; null when it is not one. */
export const amount = (text: string): number | null => {
  const digits = text.replace(/\s/g, '')
  const n = Number(digits)
  return /^\d+$/.test(digits) && Number.isSafeInteger(n) ? n : null
}

/** An engine's text as a sentence, its numbers and punctuation kept on one line. */
export const sentence = (text: string): string => {
  const s = text.trim().replace(/ (?=[:;!?])|(?<=\d) (?=\d{3}\b)/g, '\u00a0')
  return s && `${s[0]!.toUpperCase()}${s.slice(1)}${/[.!?…]$/.test(s) ? '' : '.'}`
}
