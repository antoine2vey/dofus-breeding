import type { Species } from '@dd/core'
import { nameToColourId } from '@dd/protocol'
import { type CSSProperties, createContext, type ReactNode, useContext, useEffect } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import type { DesktopOptions } from '../types'
import { type Outlook, titleOf, toneOf, type Verdict } from '../verdict'

const FILES = import.meta.glob<string>('../icons/*.webp', {
  eager: true,
  query: '?url',
  import: 'default'
})

/** A game icon, in the colour of the text beside it. */
export function Icon({ name, size = 18 }: { name: string; size?: number }) {
  const style = { '--file': `url("${FILES[`../icons/${name}.webp`]}")`, '--size': `${size}px` }
  return <i className="ic" aria-hidden="true" style={style as CSSProperties} />
}

export function MountPic({
  species,
  color,
  size
}: {
  species: Species
  color: string
  size: number
}) {
  return (
    <img
      className="mount"
      src={`/mounts/${nameToColourId(species, color)}.webp`}
      width={size}
      height={size}
      alt={color}
      loading="lazy"
    />
  )
}

/** « 36 couleurs sur 120, toutes vers le 13 janvier », at the bottom. */
export function Owned({
  owned,
  total,
  outlook
}: {
  owned: number
  total: number
  outlook: Outlook | null
}) {
  return (
    <>
      <Icon name="success" size={15} />
      <Link to="/couleurs" className="u">
        {owned} couleurs sur {total}
      </Link>
      {outlook && `, ${outlook.result}`}
    </>
  )
}

/** One line of a page: what it is, and its value. */
export function Row({
  icon,
  label,
  note,
  htmlFor,
  children
}: {
  icon: string
  label: string
  note?: string | undefined
  htmlFor?: string
  children: ReactNode
}) {
  const text = (
    <>
      {label}
      {note && <span className="m s note">{note}</span>}
    </>
  )
  return (
    <div className="li">
      <span className="what">
        <Icon name={icon} size={20} />
        {htmlFor ? <label htmlFor={htmlFor}>{text}</label> : <span>{text}</span>}
      </span>
      {children}
    </div>
  )
}

/** What every page needs of the app. */
export interface Shell {
  species: Species
  setSpecies: (s: Species) => void
  verdict: Verdict
  /** Do it, and say so on the page when it fails. */
  run: (what: () => Promise<unknown>) => Promise<void>
  /** Why the last action failed; '' after one that did not. */
  error: string
  saveOptions: (patch: Partial<DesktopOptions>) => Promise<void>
}
export const ShellContext = createContext<Shell | null>(null)
export const useShell = (): Shell => {
  const shell = useContext(ShellContext)
  if (!shell) throw new Error('no shell')
  return shell
}

/** Any screen but the first: a problem's line, the way back, and the page itself. */
export function Page({
  title,
  back = '/',
  footer,
  children
}: {
  title?: string
  back?: string
  footer?: ReactNode
  children: ReactNode
}) {
  const { verdict, error } = useShell()
  const navigate = useNavigate()
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) navigate(back)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [back, navigate])
  const tone = toneOf(verdict.state)
  return (
    <>
      {(tone === 'red' || tone === 'amber') && (
        <Link to="/" className={`warn ${tone}`}>
          {titleOf(verdict.state)}
        </Link>
      )}
      <main className="sheet">
        <div className="page">
          {title && <h1>{title}</h1>}
          {children}
          {error && (
            <p role="alert" className="red s">
              {error}
            </p>
          )}
        </div>
        {footer && <footer className="under">{footer}</footer>}
        <Link to={back} className="corner" aria-label="Fermer">
          <Icon name="cross" size={12} />
        </Link>
      </main>
    </>
  )
}
