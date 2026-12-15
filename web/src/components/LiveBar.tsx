import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api, type LiveStatus } from '../api'

const ago = (ts: number | null): string => {
  if (!ts) return 'jamais'
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000))
  if (s < 60) return `il y a ${s} s`
  if (s < 3600) return `il y a ${Math.round(s / 60)} min`
  return `il y a ${Math.round(s / 3600)} h`
}

const STATUS_LABEL = (s: LiveStatus): { cls: string; text: string } => {
  if (!s.linked) return { cls: 'live-off', text: 'Live · non configuré' }
  const fresh = s.lastSeenAt !== null && Date.now() - s.lastSeenAt < 90_000
  if (!fresh) return { cls: 'live-stale', text: 'Live · agent absent' }
  return { cls: 'live-ok', text: `Live · ${ago(s.lastSeenAt)}` }
}

/** Header live pill: is the companion talking, and how many game actions are queued. Opens the
 *  Live page. */
export function LiveBar() {
  const [status, setStatus] = useState<LiveStatus | null>(null)
  const navigate = useNavigate()

  useEffect(() => {
    const poll = async () => {
      try {
        setStatus(await api.liveStatus())
      } catch {
        /* transient */
      }
    }
    poll()
    const t = setInterval(poll, 10_000)
    return () => clearInterval(t)
  }, [])

  if (!status) return null
  const label = STATUS_LABEL(status)
  return (
    <div className="live-bar">
      <button className={`pill ${label.cls}`} title="Flux live" onClick={() => navigate('/live')}>
        {label.text}
      </button>
      {status.pendingCommands > 0 && (
        <span className="pill">{status.pendingCommands} action(s) en file</span>
      )}
    </div>
  )
}
