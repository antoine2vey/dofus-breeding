import type { Species, SpeciesConfig } from '@dd/core'

export type { Species, SpeciesConfig }

export type FuelKey = 'serenityMinus' | 'serenityPlus' | 'endurance' | 'maturite' | 'amour' | 'xp'
export type StatKey = 'endurance' | 'maturite' | 'amour' | 'serenity'
// Focus is keyed by the bar now — every bar (serenity included) is checkable.
export type FocusKey = FuelKey

export interface Bar {
  key: FuelKey
  label: string
  /** null for the Feeder (XP): no mount stat, no goal. */
  target: StatKey | null
  sign: 1 | -1
  color: string
}

export interface Stats {
  endurance: number
  maturite: number
  amour: number
  serenity: number
}

export type Sex = 'M' | 'F'
export type ReproStatus = 'sterile' | 'fertile' | 'feconde'

export interface Mount {
  id: number
  species: Species
  name: string
  stats: Stats
  notified: boolean
  color: string
  sex: Sex
  status: ReproStatus
  keeper: boolean
  enclosId: number | null // null = in the stable (étable)
  /** Game UUID once linked by the live agent. */
  gameUuid?: string | null
  /** No longer in the game (the companion saw the whole herd without it). */
  gone?: boolean
  parentA: number | null
  parentB: number | null
  grandparents: string[]
}

/** Back-compat alias — `Mount` is the generic type; existing code may still say `Dragodinde`. */
export type Dragodinde = Mount

export interface Enclos {
  id: number
  name: string
  fuel: Record<FuelKey, number>
  focus: FocusKey[]
  /** Game enclos index once bound (move commands need it). */
  gameId?: string | null
  mounts: Mount[]
}

export interface SpeciesMeta {
  species: Species
  label: string
  icon: string
  accent: string
}

export interface Meta {
  fuelBars: Bar[]
  focusable: FocusKey[]
  maxFocus: number
  statMax: number
  serenityMin: number
  serenityMax: number
  serenityGoal: number
  tickMs: number
  maxEnclos: number
  maxMounts: number
  maxDragodindes: number // back-compat alias
  species: SpeciesMeta[]
}

export interface AppState {
  enclos: Enclos[]
  stable: Mount[]
  achievements: Record<Species, string[]>
  settings: {
    webhookConfigured: boolean
    webhookUrl: string
    /** An agent token exists, i.e. live sync is set up for this user. */
    liveConfigured: boolean
    speciesConfig: SpeciesConfig
  }
  meta: Meta
}

/** The only mount field set from the app: the keeper flag (every other fact comes from the game). */
export interface DragoPatch {
  keeper?: boolean
}
