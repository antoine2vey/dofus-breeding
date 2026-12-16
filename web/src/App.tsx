import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { api, type Me, setUnauthorizedHandler } from './api'
import { HerdTab } from './components/HerdTab'
import { PurchasePanel } from './components/PurchasePanel'
import { SettingsDialog } from './components/SettingsDialog'
import { LiveTab } from './components/LiveTab'
import { SuccesTab } from './components/SuccesTab'
import type { AppState, Species } from './types'

type SettingsSection = 'webhook' | 'species' | 'live'

/** Logged-out landing — the only thing reachable without a Better Auth session. */
function LoginWall() {
  return (
    <div className="login-wall">
      <h1>🐉 Élevage</h1>
      <p>
        Suis ta reproduction de montures (dragodinde · muldo · volkorne). Connecte-toi avec Discord
        pour commencer.
      </p>
      <button className="discord-btn" onClick={() => api.signInDiscord()}>
        Se connecter avec Discord
      </button>
    </div>
  )
}

export default function App() {
  const [state, setState] = useState<AppState | null>(null)
  const [me, setMe] = useState<Me | null | undefined>(undefined) // undefined = checking
  const [settingsSection, setSettingsSection] = useState<SettingsSection | null>(null)
  const [succesOpen, setSuccesOpen] = useState(false)
  const [buyOpen, setBuyOpen] = useState(false)
  // The selected species drives the live feed and the succès popup. Persisted across reloads.
  const [species, setSpecies] = useState<Species>(
    () => (localStorage.getItem('dd-species') as Species) || 'dragodinde'
  )
  useEffect(() => {
    localStorage.setItem('dd-species', species)
  }, [species])

  // Resolve auth once on mount; any later 401 (expired session) flips back to the login wall.
  useEffect(() => {
    setUnauthorizedHandler(() => setMe(null))
    api
      .me()
      .then(setMe)
      .catch(() => setMe(null))
  }, [])

  // Monotonic guard: drop out-of-order /api/state responses so a slow poll can't clobber a fresh
  // optimistic edit (e.g. a Succès toggle) with stale data.
  const reqSeq = useRef(0)
  const refresh = useCallback(async () => {
    const seq = ++reqSeq.current
    try {
      const data = await api.getState()
      if (seq !== reqSeq.current) return // a newer refresh superseded this one
      setState(data)
    } catch {
      /* transient: keep last state */
    }
  }, [])

  useEffect(() => {
    if (!me) return // only poll once signed in
    refresh()
    const t = setInterval(refresh, 3000)
    return () => clearInterval(t)
  }, [refresh, me])

  // Keep the active species valid — if the persisted one is disabled, fall back to dragodinde.
  useEffect(() => {
    if (state && !state.settings.speciesConfig[species]?.enabled) setSpecies('dragodinde')
  }, [state, species])

  if (me === undefined) return <div className="loading">Loading…</div>
  if (me === null) return <LoginWall />
  if (!state) return <div className="loading">Loading…</div>

  const { enclos, stable, achievements, meta, settings } = state
  const done = (achievements[species] ?? []).length
  // Species available in the selector: those enabled in settings (dragodinde is always present).
  const enabledSpecies = meta.species.filter(
    (s) => s.species === 'dragodinde' || settings.speciesConfig[s.species]?.enabled
  )

  return (
    <>
      <header>
        <h1>🐉 Élevage</h1>
        {enabledSpecies.length > 1 && (
          <select
            className="species-selector"
            value={species}
            onChange={(e) => setSpecies(e.target.value as Species)}
            title="Espèce active"
          >
            {enabledSpecies.map((s) => (
              <option key={s.species} value={s.species}>
                {s.icon} {s.label}
              </option>
            ))}
          </select>
        )}
        <div className="settings">
          <button className="ghost" title="Succès débloqués en jeu" onClick={() => setSuccesOpen(true)}>
            🏆 Succès <span className="muted">{done}</span>
          </button>
          <button className="ghost" title="Quoi acheter pour finir l'étape plus vite" onClick={() => setBuyOpen(true)}>
            🛒 Acheter
          </button>
          <button
            className="ghost"
            title="Agent live (dofus)"
            onClick={() => setSettingsSection('live')}
          >
            🔌 Agent {settings.liveConfigured && <span className="cfg-check">✓</span>}
          </button>
          <button className="ghost" title="Espèces" onClick={() => setSettingsSection('species')}>
            🧬 Espèces
          </button>
          <button
            className="ghost"
            title="Webhook Discord"
            onClick={() => setSettingsSection('webhook')}
          >
            🔔 Webhook {settings.webhookConfigured && <span className="cfg-check">✓</span>}
          </button>
          {me && <span className="pill">{me.name ?? 'connecté'}</span>}
          <button className="ghost" onClick={() => api.signOut()}>
            Déconnexion
          </button>
        </div>
      </header>

      <main className="single">
        <LiveTab species={species} />
        <details className="pane herd-fold">
          <summary>
            🐴 Troupeau — {stable.length + enclos.reduce((n, e) => n + e.mounts.length, 0)} montures
            (keeper modifiable)
          </summary>
          <HerdTab enclos={enclos} stable={stable} onChanged={refresh} />
        </details>
      </main>

      <Modal open={succesOpen} onClose={() => setSuccesOpen(false)}>
        <SuccesTab species={species} achievements={achievements[species] ?? []} onChanged={refresh} />
      </Modal>

      <Modal open={buyOpen} onClose={() => setBuyOpen(false)}>
        <PurchasePanel species={species} open={buyOpen} />
      </Modal>

      <SettingsDialog
        open={settingsSection !== null}
        section={settingsSection ?? 'webhook'}
        onClose={() => setSettingsSection(null)}
        onConfigured={() => refresh()}
        webhookUrl={settings.webhookUrl}
        speciesConfig={settings.speciesConfig}
        speciesMeta={meta.species}
      />
    </>
  )
}

/** A native modal <dialog>: Esc or a click on the backdrop closes it. */
function Modal({
  open,
  onClose,
  children
}: {
  open: boolean
  onClose: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const d = ref.current
    if (!d) return
    if (open && !d.open) d.showModal()
    if (!open && d.open) d.close()
  }, [open])
  return (
    <dialog
      ref={ref}
      className="wide"
      onClose={onClose}
      onClick={(e) => e.target === ref.current && onClose()}
    >
      <div className="modal-close">
        <button className="ghost" onClick={onClose}>✕</button>
      </div>
      {children}
    </dialog>
  )
}
