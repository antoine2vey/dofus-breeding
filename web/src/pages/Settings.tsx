import { SPECIES, type Species } from '@dd/core'
import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { api } from '../api'
import { isDesktop } from '../desktop'
import { amount, grouped } from '../format'
import type { DesktopOptions, LiveFeed } from '../types'
import { BARS } from './bars'
import { Icon, Page, Row, useShell } from './shared'

const SPECIES_ICON: Record<Species, string> = {
  muldo: 'seemyool',
  dragodinde: 'dragoturkey',
  volkorne: 'rhineetle'
}

/** Kamas, saved on Enter and when the field is left. */
function Kamas({
  icon,
  label,
  note,
  value,
  onSave
}: {
  icon: string
  label: string
  note?: string | undefined
  value: number
  onSave: (n: number) => void
}) {
  const [typed, setTyped] = useState<string | null>(null)
  const id = `kamas-${icon}`
  return (
    <Row icon={icon} label={label} note={note} htmlFor={id}>
      <input
        id={id}
        inputMode="numeric"
        autoComplete="off"
        value={typed ?? grouped(value)}
        onChange={(e) => setTyped(e.target.value)}
        onBlur={() => {
          const n = typed === null ? null : amount(typed)
          setTyped(null)
          if (n !== null && n !== value) onSave(n)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur()
          if (e.key === 'Escape' && typed !== null) {
            e.preventDefault()
            setTyped(null)
          }
        }}
      />
    </Row>
  )
}

/** The key the companion on the game's PC sends its reads with. */
function Agent({ configured, onChanged }: { configured: boolean; onChanged: () => void }) {
  const { run } = useShell()
  const [token, setToken] = useState('')
  const create = async () => {
    setToken((await api.liveToken()).token)
    onChanged()
  }
  const revoke = async () => {
    await api.liveTokenRevoke()
    setToken('')
    onChanged()
  }
  return (
    <>
      <Row icon="cog" label="Agent" note={configured ? 'jeton actif' : undefined}>
        <span className="pair">
          {configured && (
            <button type="button" className="u" onClick={() => void run(revoke)}>
              révoquer
            </button>
          )}
          <button type="button" className="u" onClick={() => void run(create)}>
            {configured ? 'nouveau jeton' : 'générer un jeton'}
          </button>
        </span>
      </Row>
      {token && (
        <div className="token">
          <input
            className="wide"
            readOnly
            aria-label="Jeton de l’agent"
            value={token}
            onFocus={(e) => e.currentTarget.select()}
          />
          <p className="m s">
            Copie-le maintenant dans DD_LIVE_TOKEN, il n’est montré qu’une fois.
          </p>
        </div>
      )}
    </>
  )
}

export function Settings({
  feed,
  options,
  agent,
  reload,
  setCycle
}: {
  feed: LiveFeed
  /** Null on the hosted version. */
  options: DesktopOptions | null
  /** An agent token exists. */
  agent: boolean
  reload: () => void
  setCycle: (cycle: LiveFeed['cycle']) => void
}) {
  const { species, setSpecies, run, saveOptions, verdict } = useShell()
  const navigate = useNavigate()
  const [asked, setAsked] = useState(false)
  const save = (patch: Partial<DesktopOptions>) => void run(() => saveOptions(patch))
  const stop = async () => {
    setCycle((await api.cycle(species, 'stop')).cycle)
    navigate('/')
  }
  const stopped = verdict.state.kind === 'stopped' || !feed.cycle?.on
  return (
    <Page title="Réglages">
      <div className="list">
        <Row icon={SPECIES_ICON[species]} label="Espèce" htmlFor="species">
          <select
            id="species"
            className="u"
            value={species}
            onChange={(e) => setSpecies(e.target.value as Species)}
          >
            {(Object.keys(SPECIES_ICON) as Species[]).map((s) => (
              <option key={s} value={s}>
                {SPECIES[s].label}
              </option>
            ))}
          </select>
        </Row>
        {options && (
          <>
            <Kamas
              icon="kamas"
              label="Budget par jour"
              note={
                feed.spentYesterday === null ? undefined : `${grouped(feed.spentYesterday)} hier`
              }
              value={options.restock ? options.dailyBudget : 0}
              onSave={(n) => save(n ? { restock: true, dailyBudget: n } : { restock: false })}
            />
            <Kamas
              icon="chest"
              label="Kamas à garder"
              value={options.kamasReserve}
              onSave={(kamasReserve) => save({ kamasReserve })}
            />
            <Row icon="flask" label="Paliers de carburant">
              <Link to="/paliers" className="u">
                {options.fuelSteps.join(' ')}
              </Link>
            </Row>
          </>
        )}
        <Row icon="bellOn" label="Alertes Discord">
          <Link to="/discord" className="u">
            modifier
          </Link>
        </Row>
        <Row icon="page" label="Journal">
          <Link to="/journal" className="u">
            ouvrir
          </Link>
        </Row>
        {!isDesktop && (
          <>
            <Agent configured={agent} onChanged={reload} />
            <Row icon="cross" label="Compte">
              <button type="button" className="u" onClick={() => void run(api.signOut)}>
                Se déconnecter
              </button>
            </Row>
          </>
        )}
      </div>
      <div className="grow" />
      {!stopped && (
        <button
          type="button"
          className={asked ? undefined : 'm'}
          // The second click of a double click confirms nothing.
          onClick={(e) => (asked ? e.detail < 2 && void run(stop) : setAsked(true))}
          onBlur={() => setAsked(false)}
        >
          <Icon name="shutDown" size={20} />
          {asked ? 'Confirmer l’arrêt' : 'Arrêter l’élevage'}
        </button>
      )}
    </Page>
  )
}

/** Each save restarts the companion: a few bars changed in a row are saved together. */
const SAVE_AFTER_MS = 1500

export function FuelSteps({ options }: { options: DesktopOptions }) {
  const { run, saveOptions } = useShell()
  const [chosen, setChosen] = useState<number[] | null>(null)
  const steps = chosen ?? options.fuelSteps
  const saveNow = useRef(() => {})
  saveNow.current = () => {
    if (!chosen) return
    setChosen(null)
    if (chosen.join() !== options.fuelSteps.join())
      void run(() => saveOptions({ fuelSteps: chosen as unknown as DesktopOptions['fuelSteps'] }))
  }
  useEffect(() => {
    if (!chosen) return
    const t = setTimeout(() => saveNow.current(), SAVE_AFTER_MS)
    return () => clearTimeout(t)
  }, [chosen])
  useEffect(() => () => saveNow.current(), [])
  return (
    <Page title="Paliers de carburant" back="/reglages">
      <p className="m s intro">1 économe, 4 rapide</p>
      {BARS.map(({ key, icon, name }, bar) => (
        <fieldset key={key}>
          <legend className="sr">{name}</legend>
          <div className="li">
            <span className="what" aria-hidden="true">
              <Icon name={icon} size={20} />
              {name}
            </span>
            <span className="seg">
              {[1, 2, 3, 4].map((step) => (
                <label key={step}>
                  <input
                    type="radio"
                    name={key}
                    checked={steps[bar] === step}
                    onChange={() => setChosen(steps.map((s, i) => (i === bar ? step : s)))}
                  />
                  <span>{step}</span>
                </label>
              ))}
            </span>
          </div>
        </fieldset>
      ))}
    </Page>
  )
}
