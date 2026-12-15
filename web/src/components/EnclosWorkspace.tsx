import type { Enclos, Meta, Mount } from '../types'
import { EnclosPane } from './EnclosPane'
import { MountPane } from './MountPane'
import { StablePanel } from './StablePanel'

/** Enclos, their mounts and the stable, as the game reports them. Read-only: the companion moves
 *  mounts, sets the bars and refuels; the reads keep this view in step. */
export function EnclosWorkspace({
  enclos,
  stable,
  activeId,
  meta,
  onSelect
}: {
  enclos: Enclos[]
  stable: Mount[]
  activeId: number | null
  meta: Meta
  onSelect: (id: number) => void
}) {
  const active = enclos.find((e) => e.id === activeId) ?? enclos[0]
  return (
    <div className="enclos-workspace">
      <EnclosPane enclos={enclos} activeId={active?.id ?? null} meta={meta} onSelect={onSelect} />
      <MountPane enclos={active} meta={meta} />
      <StablePanel stable={stable} />
    </div>
  )
}
