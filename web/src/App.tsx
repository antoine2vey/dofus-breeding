import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { api, type LiveFeed, type Me, setUnauthorizedHandler } from './api'
import { DesktopSettings } from './components/DesktopSettings'
import { DiagnosticTab } from './components/DiagnosticTab'
import { FuelTab } from './components/FuelTab'
import { HerdTab } from './components/HerdTab'
import { HomeTab } from './components/HomeTab'
import { ago } from './components/liveShared'
import { PurchasePanel } from './components/PurchasePanel'
import { SettingsDialog } from './components/SettingsDialog'
import { SuccesTab } from './components/SuccesTab'
import { type DesktopStatus, desktop, isDesktop } from './desktop'
import type { AppState, Species } from './types'

type SettingsSection = 'webhook' | 'species' | 'live'
type Tab = 'home' | 'fuel' | 'herd' | 'diagnostic'
const TABS: ReadonlyArray<readonly [Tab, string]> = [
  ['home', 'Accueil'],
  ['fuel', 'Carburant'],
  ['herd', 'Troupeau'],
  ['diagnostic', 'Diagnostic']
]

/** Logged-out landing — the only thing reachable without a Better Auth session. */
function LoginWall() {
  return (
    <div className="login-wall">
      <h1>🐉 Élevage</h1>
      <p>
        Suis ta reproduction de montures (dragodinde · muldo · volkorne). Connecte-toi avec Discord
        pour commencer.
      </p>
      <button type="button" className="discord-btn" onClick={() => api.signInDiscord()}>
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
  const [automateOpen, setAutomateOpen] = useState(false)
  const [tab, setTab] = useState<Tab>('home')
  const [feed, setFeed] = useState<LiveFeed | null>(null)
  const [lost, setLost] = useState('')
  const [status, setStatus] = useState<DesktopStatus | null>(null)
  const [now, setNow] = useState(Date.now())
  // The selected species drives the live feed and the succès popup. Persisted across reloads.
  const [species, setSpecies] = useState<Species>(
    () => (localStorage.getItem('dd-species') as Species) || 'dragodinde'
  )
  useEffect(() => {
    localStorage.setItem('dd-species', species)
  }, [species])

  // Resolve auth once on mount; any later 401 (expired session) flips back to the login wall. The
  // desktop app has no sign-in: it only waits for its engine to answer.
  useEffect(() => {
    let timer = 0
    const check = () =>
      api
        .me()
        .then((m) => {
          if (!m && isDesktop) throw new Error('refusé')
          setMe(m)
        })
        .catch(() => {
          if (isDesktop) timer = window.setTimeout(check, 1000)
          else setMe(null)
        })
    if (!isDesktop) setUnauthorizedHandler(() => setMe(null))
    void check()
    return () => clearTimeout(timer)
  }, [])

  // Pushed by the engine on every change.
  useEffect(() => {
    if (!me) return
    setFeed(null)
    return api.liveStream(
      species,
      (f) => {
        setFeed(f)
        setLost('')
      },
      setLost
    )
  }, [me, species])
  // Ages keep counting between two events.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])
  // The first time, the species the desktop app raises.
  const raised = status?.options.species
  useEffect(() => {
    if (raised && !localStorage.getItem('dd-species-chosen')) setSpecies(raised as Species)
  }, [raised])
  // The app's own processes and the game.
  useEffect(() => {
    if (!isDesktop) return
    const load = () =>
      desktop
        .status()
        .then(setStatus)
        .catch(() => {})
    void load()
    const t = setInterval(load, 3000)
    return () => clearInterval(t)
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

  // The herd and the settings: at start, on opening the herd, and while it is shown each time the
  // game was read. Mutations refresh by themselves.
  const readAt = tab === 'herd' ? feed?.bridge?.at : undefined
  // biome-ignore lint/correctness/useExhaustiveDependencies: readAt is what asks for it again
  useEffect(() => {
    if (me) void refresh()
  }, [refresh, me, tab, readAt])

  // Keep the active species valid — if the persisted one is disabled, fall back to dragodinde.
  useEffect(() => {
    if (state && !state.settings.speciesConfig[species]?.enabled) setSpecies('dragodinde')
  }, [state, species])

  if (me === null) return <LoginWall />
  if (!me || !state)
    return (
      <div className="loading">
        {isDesktop ? 'Démarrage du moteur…' : 'Chargement…'}
        {status?.engine.lastError && <p>{status.engine.lastError}</p>}
      </div>
    )

  const { enclos, stable, achievements, meta, settings } = state
  const done = (achievements[species] ?? []).length
  // Species available in the selector: those enabled in settings (dragodinde is always present).
  const enabledSpecies = meta.species.filter(
    (s) => s.species === 'dragodinde' || settings.speciesConfig[s.species]?.enabled
  )

  return (
    <>
      <header>
        <h1>Élevage</h1>
        {enabledSpecies.length > 1 && (
          <select
            className="species-selector"
            value={species}
            onChange={(e) => {
              localStorage.setItem('dd-species-chosen', '1')
              setSpecies(e.target.value as Species)
            }}
            title="Espèce active"
          >
            {enabledSpecies.map((s) => (
              <option key={s.species} value={s.species}>
                {s.icon} {s.label}
              </option>
            ))}
          </select>
        )}
        <nav className="tabs">
          {TABS.map(([key, label]) => (
            <button
              type="button"
              key={key}
              className={tab === key ? 'on' : ''}
              aria-current={tab === key ? 'page' : undefined}
              onClick={() => setTab(key)}
            >
              {label}
            </button>
          ))}
        </nav>
        <div className="settings">
          <button type="button" className="ghost" onClick={() => setSuccesOpen(true)}>
            Succès <span className="muted">{done}</span>
          </button>
          <button type="button" className="ghost" onClick={() => setBuyOpen(true)}>
            Acheter
          </button>
          <details className="menu">
            <summary>Réglages</summary>
            {/* biome-ignore lint/a11y/noStaticElementInteractions: only closes the menu after one of its buttons */}
            {/* biome-ignore lint/a11y/useKeyWithClickEvents: a button pressed by key clicks too */}
            <div onClick={(e) => e.currentTarget.parentElement?.removeAttribute('open')}>
              {isDesktop && (
                <button type="button" onClick={() => setAutomateOpen(true)}>
                  Automate
                </button>
              )}
              <button type="button" onClick={() => setSettingsSection('species')}>
                Espèces et objectifs
              </button>
              <button type="button" onClick={() => setSettingsSection('webhook')}>
                Alertes Discord {settings.webhookConfigured ? '✓' : ''}
              </button>
              {feed?.naming && (
                <button
                  type="button"
                  title="La boucle reconnaît les montures sans leur nom : il ne sert qu’à les lire en jeu."
                  onClick={() =>
                    void api
                      .setRename(species, !feed.naming?.rename)
                      .then((r) =>
                        setFeed(
                          (f) =>
                            f && { ...f, naming: { letters: {}, ...f.naming, rename: r.rename } }
                        )
                      )
                  }
                >
                  Renommage en jeu : {feed.naming.rename ? 'activé' : 'coupé'}
                </button>
              )}
              {!isDesktop && (
                <>
                  <button type="button" onClick={() => setSettingsSection('live')}>
                    Agent {settings.liveConfigured ? '✓' : ''}
                  </button>
                  <button type="button" onClick={() => api.signOut()}>
                    Déconnexion
                  </button>
                </>
              )}
            </div>
          </details>
        </div>
      </header>

      <main className="single">
        {lost && (
          <div className="hm-alert problem" role="alert">
            Plus de nouvelles du moteur ({lost}), nouvel essai en cours
            {feed ? `. Dernières données il y a ${ago(now, feed.now)}.` : '.'}
          </div>
        )}
        {tab === 'herd' ? (
          <HerdTab enclos={enclos} stable={stable} onChanged={refresh} />
        ) : !feed ? (
          <div className="pane">Chargement…</div>
        ) : tab === 'home' ? (
          <HomeTab
            species={species}
            feed={feed}
            status={status}
            now={now}
            onCycle={(cycle) => setFeed((f) => f && { ...f, cycle })}
          />
        ) : tab === 'fuel' ? (
          <FuelTab feed={feed} status={status} now={now} />
        ) : (
          <DiagnosticTab species={species} feed={feed} status={status} />
        )}
      </main>

      {status && (
        <Modal open={automateOpen} onClose={() => setAutomateOpen(false)}>
          <DesktopSettings status={status} species={enabledSpecies} feed={feed} />
        </Modal>
      )}

      <Modal open={succesOpen} onClose={() => setSuccesOpen(false)}>
        <SuccesTab
          species={species}
          achievements={achievements[species] ?? []}
          onChanged={refresh}
        />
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
    // biome-ignore lint/a11y/useKeyWithClickEvents: a click outside closes it; Escape already does
    <dialog
      ref={ref}
      className="wide"
      onClose={onClose}
      onClick={(e) => e.target === ref.current && onClose()}
    >
      <div className="modal-close">
        <button type="button" className="ghost" onClick={onClose}>
          ✕
        </button>
      </div>
      {children}
    </dialog>
  )
}
