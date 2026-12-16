// Colour id → name, verified against the game (2026-12-14 capture). Ids are per species; only the
// dragodinde table is known so far. An unknown id is never guessed — callers fall back to decoding
// the mount's name with `parseName`.
//
// The map is deliberately partial: a wrong colour silently corrupts the plan, a missing one only
// means "decode from the name".

import type { Species } from '@dd/core'

export const DRAGODINDE_COLOUR_IDS: Readonly<Record<number, string>> = {
  3: 'Ebène',
  10: 'Rousse',
  15: 'Turquoise', // 2026-12-16: first Turquoise bred (family "Dragodinde Turquoise", parents 53 × 76)
  16: 'Ivoire',
  17: 'Indigo',
  18: 'Dorée',
  19: 'Pourpre',
  20: 'Amande',
  22: 'Orchidée',
  33: 'Amande et Dorée',
  38: 'Amande et Rousse',
  46: 'Dorée et Rousse',
  51: 'Ebène et Indigo',
  53: 'Ebène et Orchidée',
  65: 'Indigo et Pourpre',
  76: 'Orchidée et Pourpre'
}

export function colourIdToName(species: Species, id: number | undefined): string | undefined {
  if (id === undefined) return undefined
  if (species !== 'dragodinde') return undefined
  return DRAGODINDE_COLOUR_IDS[id]
}

export function nameToColourId(species: Species, name: string): number | undefined {
  if (species !== 'dragodinde') return undefined
  for (const [id, n] of Object.entries(DRAGODINDE_COLOUR_IDS)) if (n === name) return Number(id)
  return undefined
}
