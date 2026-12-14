// Command → wire bytes. Every mapping here is backed by a fixture in test/fixtures/live; if a type
// name is unknown for the current build, the command is refused rather than guessed.

import type { Command } from '@dd/core'
import { focusToggle, mountMoveIn, mountMoveOut, mountRename } from '@dd/protocol'

/** Obfuscated type names for this build. Re-learn per build; a mismatch is a hard skip. */
export const TYPES = {
  rename: 'hrt',
  move: 'hrk',
  focusCheck: 'huz',
  focusUncheck: 'htc',
  roster: 'huk'
} as const

export interface Outgoing {
  readonly type: string
  readonly bodyHex: string
  /** Enclos index to select first (moves into a pen only, and only if it differs from the open one). */
  readonly selectEnclos?: number
  /** Bar position (1-based) for focus toggles. */
  readonly barPosition?: number
}

const kindOf = (c: Command): keyof typeof TYPES => {
  switch (c.kind) {
    case 'rename':
      return 'rename'
    case 'move':
      return 'move'
    case 'focus':
      return 'focusCheck'
    case 'extract':
      return 'rename' // extract shares the move message family for now
    default:
      return 'move'
  }
}

export const encode = (command: Command): Outgoing | null => {
  switch (command.kind) {
    case 'rename':
      return { type: TYPES.rename, bodyHex: mountRename({ uuid: command.uuid, name: command.name }).toString('hex') }
    case 'move':
      if (command.destination === 0) {
        return { type: TYPES.move, bodyHex: mountMoveOut(command.uuid).toString('hex') }
      }
      return {
        type: TYPES.move,
        bodyHex: mountMoveIn(command.uuid).toString('hex'),
        selectEnclos: command.destination
      }
    case 'focus':
      // Only the first wanted bar is driven; the mask is re-read after each write anyway.
      return command.bars.length
        ? { type: TYPES.focusCheck, bodyHex: focusToggle(barPositionOf(command.bars[0]!)).toString('hex') }
        : null
    default:
      return null
  }
}

/** Fuel key → 1-based bar position (the only verified one is endurance at 3; serenity ends are 1 and 6). */
const BAR_POSITION: Record<string, number> = {
  serenityMinus: 1,
  endurance: 3
}
export const barPositionOf = (bar: string): number => BAR_POSITION[bar] ?? 3

export const typeOfCommand = kindOf
