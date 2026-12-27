import { colorsOf, normalizeSpecies, type Species } from '@dd/core'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Navigate, Route, Routes, useLocation } from 'react-router-dom'
import { api, setUnauthorizedHandler } from './api'
import { desktop, isDesktop } from './desktop'
import { Colour, Colours } from './pages/Colours'
import { Discord } from './pages/Discord'
import { Enclos } from './pages/Enclos'
import { Home, type Pressed } from './pages/Home'
import { Journal } from './pages/Journal'
import { FuelSteps, Settings } from './pages/Settings'
import { Suite } from './pages/Suite'
import { type Shell, ShellContext } from './pages/shared'
import { timelineOf } from './timeline'
import type { AppState, DesktopOptions, DesktopStatus, LiveFeed, Me } from './types'
import { verdictOf } from './verdict'

const NOW_EVERY_MS = 5000
const STATUS_EVERY_MS = 3000
/** Colours born meanwhile show up this late at most. */
const STATE_EVERY_MS = 60_000
/** A reconnection says nothing; a start takes longer. */
const LOST_AFTER_MS = 5000
const START_MS = 30_000
/** The companion restarts by itself after a crash, and each time the options change. */
const DOWN_AFTER_MS = 20_000
const CRASHED_AGAIN_MS = 15_000

/** Has `bad` been true for this long? */
const useLasting = (bad: boolean, ms: number): boolean => {
  const [lasted, setLasted] = useState(false)
  useEffect(() => {
    if (!bad) return
    const t = setTimeout(() => setLasted(true), ms)
    return () => {
      clearTimeout(t)
      setLasted(false)
    }
  }, [bad, ms])
  return bad && lasted
}

/** Logged-out landing: the only thing reachable without a session. */
function LoginWall() {
  return (
    <main className="sheet home">
      <div className="say">
        <h1>Élevage</h1>
        <p>Connecte-toi pour voir ton troupeau.</p>
        <button type="button" className="go" onClick={() => void api.signInDiscord()}>
          Se connecter avec Discord
        </button>
      </div>
    </main>
  )
}

/** Who is signed in: undefined while checking, null for nobody. Any later 401 is nobody again. The
 *  desktop app has no sign-in: it only waits for its engine to answer. */
const useSession = (): Me | null | undefined => {
  const [me, setMe] = useState<Me | null | undefined>(undefined)
  useEffect(() => {
    let timer = 0
    const check = () =>
      api
        .me()
        .then((m) => {
          if (!m && isDesktop) throw new Error('refused')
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
  return me
}

/** The app's own processes, its options and the game; null on the hosted version. */
const useDesktop = () => {
  const [status, setStatus] = useState<DesktopStatus | null>(null)
  const latest = useRef(status)
  latest.current = status
  // An answer asked for before a save still holds the old options.
  const saves = useRef(0)
  const load = useCallback(async () => {
    const before = saves.current
    const s = await desktop.status().catch(() => null)
    if (s && before === saves.current) setStatus(s)
  }, [])
  useEffect(() => {
    if (!isDesktop) return
    void load()
    const t = setInterval(load, STATUS_EVERY_MS)
    return () => clearInterval(t)
  }, [load])
  /** Shown at once. A change restarts the companion, so what is already so is not sent. */
  const saveOptions = useCallback(
    async (patch: Partial<DesktopOptions>) => {
      const was = latest.current
      if (!was) return
      const options = { ...was.options, ...patch }
      if (JSON.stringify(options) === JSON.stringify(was.options)) return
      saves.current++
      latest.current = { ...was, options }
      setStatus(latest.current)
      try {
        await desktop.setOptions(options)
      } finally {
        saves.current++
        await load()
      }
    },
    [load]
  )
  return { status, saveOptions }
}

export default function App() {
  const me = useSession()
  const { status, saveOptions } = useDesktop()
  const [state, setState] = useState<AppState | null>(null)
  const [feed, setFeed] = useState<LiveFeed | null>(null)
  const [broken, setBroken] = useState(false)
  const [error, setError] = useState('')
  const [now, setNow] = useState(Date.now())
  const [pressed, setPressed] = useState<Pressed | null>(null)
  const { pathname } = useLocation()

  const [chosen, setChosen] = useState(() => normalizeSpecies(localStorage.getItem('dd-species')))
  // The desktop app raises one species: its options say which.
  const species = isDesktop ? status && normalizeSpecies(status.options.species) : chosen
  const setSpecies = (s: Species) => {
    if (isDesktop) return void run(() => saveOptions({ species: s }))
    localStorage.setItem('dd-species', s)
    setChosen(s)
  }

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), NOW_EVERY_MS)
    return () => clearInterval(t)
  }, [])

  useEffect(() => {
    if (!me || !species) return
    setFeed(null)
    return api.liveStream(
      species,
      (f) => {
        setFeed(f)
        setNow(Date.now())
        setBroken(false)
      },
      () => setBroken(true)
    )
  }, [me, species])

  // Out-of-order answers are dropped, so a slow one cannot undo what was just changed.
  const asked = useRef(0)
  const reload = useCallback(async () => {
    const mine = ++asked.current
    const s = await api.getState().catch(() => null)
    if (s && mine === asked.current) setState(s)
  }, [])
  // biome-ignore lint/correctness/useExhaustiveDependencies: each page opened looks again
  useEffect(() => {
    if (!me) return
    void reload()
    const t = setInterval(reload, STATE_EVERY_MS)
    return () => clearInterval(t)
  }, [me, reload, pathname])

  // biome-ignore lint/correctness/useExhaustiveDependencies: another page starts without it
  useEffect(() => setError(''), [pathname])
  const run = useCallback(async (what: () => Promise<unknown>) => {
    setError('')
    try {
      await what()
    } catch (e) {
      setError(`Ça n’a pas marché : ${e instanceof Error ? e.message : String(e)}`)
    }
  }, [])
  // A colour just born: the list of those obtained is one short.
  const born = feed?.born?.at
  useEffect(() => {
    if (born) void reload()
  }, [born, reload])
  const setCycle = (cycle: LiveFeed['cycle']) => setFeed((f) => f && { ...f, cycle })
  const setOwned = async (color: string, has: boolean) => {
    if (!species) return
    // The whole list is sent: the one to change is the engine's, which adds to it at each birth.
    const { achievements } = await api.getState()
    const others = (achievements[species] ?? []).filter((c) => c !== color)
    await api.setAchievements(species, has ? [...others, color] : others)
    await reload()
  }

  const lost = useLasting(me !== null && (broken || !feed), feed ? LOST_AFTER_MS : START_MS)
  const companion = status?.companion
  const justCrashed = !!companion?.crashes && now - (companion.startedAt ?? now) < CRASHED_AGAIN_MS
  const companionDown = useLasting(
    !!companion && (!companion.running || justCrashed),
    DOWN_AFTER_MS
  )

  const owned = useMemo(
    () => new Set(species ? (state?.achievements[species] ?? []) : []),
    [state, species]
  )
  if (me === null) return <LoginWall />
  if (!species || (!lost && !(feed && state)))
    return (
      <main className="sheet home">
        <div className="say">
          <p>{isDesktop ? 'Démarrage du moteur…' : 'Chargement…'}</p>
          {status?.engine.lastError && <p className="s">{status.engine.lastError}</p>}
        </div>
      </main>
    )

  const total = colorsOf(species).length
  const verdict = verdictOf({ feed, status, lost, companionDown, owned: owned.size, total, now })
  const recap = !!state?.settings.webhookUrl
  const timeline =
    feed && verdict.state.kind === 'calm' ? timelineOf(feed, { now, owned, total, recap }) : null
  const shell: Shell = { species, setSpecies, verdict, run, error, saveOptions }
  const home = (
    <Home
      species={species}
      feed={feed}
      timeline={timeline}
      status={status}
      owned={owned.size}
      total={total}
      now={now}
      setCycle={setCycle}
      pressed={pressed}
      setPressed={setPressed}
    />
  )
  return (
    <ShellContext.Provider value={shell}>
      <Routes>
        <Route path="/" element={home} />
        <Route path="/journal" element={<Journal />} />
        {feed && state && (
          <>
            <Route path="/enclos" element={<Enclos feed={feed} now={now} />} />
            {timeline && (
              <Route
                path="/suite"
                element={
                  <Suite
                    timeline={timeline}
                    feed={feed}
                    owned={owned.size}
                    total={total}
                    now={now}
                  />
                }
              />
            )}
            <Route path="/couleurs" element={<Colours feed={feed} owned={owned} now={now} />} />
            <Route
              path="/couleurs/:id"
              element={<Colour feed={feed} owned={owned} setOwned={setOwned} />}
            />
            <Route
              path="/reglages"
              element={
                <Settings
                  feed={feed}
                  options={status?.options ?? null}
                  agent={state.settings.liveConfigured}
                  reload={reload}
                  setCycle={setCycle}
                />
              }
            />
            {status && <Route path="/paliers" element={<FuelSteps options={status.options} />} />}
            <Route
              path="/discord"
              element={<Discord saved={state.settings.webhookUrl} reload={reload} />}
            />
          </>
        )}
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </ShellContext.Provider>
  )
}
