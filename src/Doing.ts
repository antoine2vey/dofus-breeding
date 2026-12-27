// What the app does in the game right now, for the first screen: worked out from the breeding and
// cloning runs and the commands not confirmed yet. Pure.

/** A command as the live feed sends it. */
export interface DoingCommand {
  readonly kind: string
  /** 'sent': the companion is at it. */
  readonly state: string
  readonly createdAt: number
  readonly payload: Record<string, unknown> | null
}

interface Run {
  readonly on: boolean
  readonly startedAt: number
  readonly total?: number
}

export type Doing =
  | {
      readonly kind: 'breed'
      readonly done: number
      readonly total: number | null
      /** The colours of the two being crossed, or next to be. */
      readonly pair: readonly [string, string] | null
    }
  | { readonly kind: 'clone'; readonly done: number; readonly total: number | null }
  /** New mounts go in these enclos, by game index. */
  | { readonly kind: 'fill'; readonly enclos: ReadonlyArray<number> }

const isOpen = (c: DoingCommand) => c.state === 'pending' || c.state === 'sent'

/** `commands`: the latest ones, newest first. */
export const doingNow = (x: {
  readonly breeding: (Run & { readonly bred: number }) | null
  readonly cloning: (Run & { readonly cloned: number }) | null
  readonly commands: ReadonlyArray<DoingCommand>
  readonly colorOf: (id: number) => string | undefined
}): Doing | null => {
  // A run counts a group of crosses once all of it has settled; its commands say more.
  const done = (kind: string, run: Run, counted: number) =>
    Math.max(
      counted,
      x.commands.filter(
        (c) => c.kind === kind && c.state === 'done' && c.createdAt >= run.startedAt
      ).length
    )
  if (x.breeding?.on) {
    const run = x.breeding
    const open = x.commands.filter((c) => c.kind === 'breed' && isOpen(c)).reverse()
    const { aId, bId } = (open.find((c) => c.state === 'sent') ?? open[0])?.payload ?? {}
    const [a, b] = [aId, bId].map((id) => (typeof id === 'number' ? x.colorOf(id) : undefined))
    return {
      kind: 'breed',
      done: done('breed', run, run.bred),
      total: run.total ?? null,
      pair: a && b ? [a, b] : null
    }
  }
  if (x.cloning?.on)
    return {
      kind: 'clone',
      done: done('clone', x.cloning, x.cloning.cloned),
      total: x.cloning.total ?? null
    }
  const into = x.commands.flatMap((c) =>
    c.kind === 'move' && isOpen(c) && Number(c.payload?.destination) > 0
      ? [Number(c.payload!.destination)]
      : []
  )
  return into.length ? { kind: 'fill', enclos: [...new Set(into)].sort((a, b) => a - b) } : null
}
