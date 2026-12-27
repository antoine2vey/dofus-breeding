import type { FuelKey } from '@dd/core'

/** The bars of an enclos, in the order of the bridge's bar kinds. `label`: as part of a line. */
export const BARS: ReadonlyArray<{ key: FuelKey; icon: string; name: string; label: string }> = [
  { key: 'serenityMinus', icon: 'minus', name: 'Sérénité, baisse', label: 'sérénité' },
  { key: 'serenityPlus', icon: 'plus', name: 'Sérénité, hausse', label: 'sérénité' },
  { key: 'endurance', icon: 'thunder', name: 'Endurance', label: 'endurance' },
  { key: 'maturite', icon: 'water', name: 'Maturité', label: 'maturité' },
  { key: 'amour', icon: 'heart', name: 'Amour', label: 'amour' },
  { key: 'xp', icon: 'experience', name: 'XP', label: 'XP' }
]
