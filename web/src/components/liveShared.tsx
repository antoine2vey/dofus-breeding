import type { FuelKey } from '@dd/core'
import type { FeedCommand, FeedMount, LiveFeed } from '../api'

/** Bridge bar kinds (BRIDGE_CALIBRATION): kind → fuel key, label, colour. */
export const BARS: { kind: number; key: FuelKey; label: string; color: string }[] = [
  { kind: 0, key: 'serenityMinus', label: 'Sérénité −', color: '#c85fe0' },
  { kind: 1, key: 'serenityPlus', label: 'Sérénité +', color: '#d17ef0' },
  { kind: 2, key: 'endurance', label: 'Endurance', color: '#f0c43a' },
  { kind: 3, key: 'maturite', label: 'Maturité', color: '#4cb8f0' },
  { kind: 4, key: 'amour', label: 'Amour', color: '#f05a6e' },
  { kind: 5, key: 'xp', label: 'XP', color: '#f0b98a' }
]

/** Bar kind → number of occupied enclos where it is active, as last read in the game. */
export const activeBars = (feed: LiveFeed): Record<number, number> => {
  const read = [...(feed.bridge?.surveyed ?? []), feed.bridge?.openPaddock ?? []].flat()
  const active: Record<number, number> = {}
  for (const e of feed.enclos) {
    if (e.mountIds.length === 0) continue
    // The open paddock comes last: its read is the latest.
    const game = read.filter((p) => String(p.index) === e.gameId).at(-1)
    for (const { kind, key } of BARS)
      if (game ? game.checked.includes(kind) : e.focus.includes(key))
        active[kind] = (active[kind] ?? 0) + 1
  }
  return active
}

export const ago = (now: number, ts: number | null | undefined): string => {
  if (!ts) return '—'
  const s = Math.max(0, Math.round((now - ts) / 1000))
  return s < 60 ? `${s} s` : lasting(s * 1000)
}
/** A length of time, to the minute. */
export const lasting = (ms: number): string => {
  const min = Math.max(1, Math.round(ms / 60_000))
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')}`
}
export const clock = (ts: number | null | undefined): string =>
  ts ? new Date(ts).toLocaleTimeString('fr-FR') : '—'
export const hour = (ts: number): string =>
  new Date(ts).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })

export function Meter({
  value,
  max,
  color,
  mark
}: {
  value: number
  max: number
  color: string
  mark?: number
}) {
  const pct = Math.max(0, Math.min(100, (value / max) * 100))
  return (
    <div className="lv-meter">
      <div className="lv-meter-fill" style={{ width: `${pct}%`, background: color }} />
      {mark !== undefined && (
        <div className="lv-meter-mark" style={{ left: `${(mark / max) * 100}%` }} />
      )}
    </div>
  )
}

/** A queued action in words: « a-m-d-d → enclos 3 ». */
export const describe = (c: FeedCommand, nameOf: ReadonlyMap<string, FeedMount>): string => {
  const p = c.payload ?? {}
  const name = (uuid: unknown) => nameOf.get(String(uuid))?.name ?? String(uuid ?? '?').slice(0, 8)
  switch (c.kind) {
    case 'move':
      return `${name(p.uuid)} → ${p.destination ? `enclos ${p.destination}` : 'étable'}`
    case 'focus': {
      const bars = Array.isArray(p.bars) ? p.bars : []
      const labels = bars.map((k) => BARS.find((b) => b.key === k)?.label ?? String(k))
      return `Enclos ${p.paddock} : ${labels.length ? labels.join(' + ') : 'jauges coupées'}`
    }
    case 'breed':
      return `Accouplement ${name(p.a)} × ${name(p.b)}${p.intended ? ` pour ${p.intended}` : ''}`
    case 'clone':
      return `Clonage ${name(p.a)} + ${name(p.b)}`
    case 'rename':
      return `Renommage en ${p.name}`
    default:
      return c.kind
  }
}
