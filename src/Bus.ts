// "Something changed for this user": what the live stream (Http.ts) waits for before it sends the
// page a new snapshot, instead of the page asking every 2 s.

const listeners = new Map<string, Set<() => void>>()

export const publish = (uid: string): void => {
  for (const f of listeners.get(uid) ?? []) f()
}

/** Call `f` on every change; returns how to stop. */
export const subscribe = (uid: string, f: () => void): (() => void) => {
  const set = listeners.get(uid) ?? new Set()
  listeners.set(uid, set)
  set.add(f)
  return () => {
    set.delete(f)
    if (!set.size) listeners.delete(uid)
  }
}
