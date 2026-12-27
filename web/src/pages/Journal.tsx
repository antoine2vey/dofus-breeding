import { useEffect, useState } from 'react'
import { api } from '../api'
import { desktop, isDesktop } from '../desktop'
import type { LiveDetail } from '../types'
import { toneOf } from '../verdict'
import { Icon, Page, useShell } from './shared'

const REFRESH_MS = 3000

const isRead = (line: string) => /rides \((partial|whole) herd\)/.test(line)
/** Newest first. Of the reads in a row, one every few seconds, only the last. */
const recent = (lines: string[]): string[] =>
  lines.filter((l, i) => !(isRead(l) && isRead(lines[i + 1] ?? ''))).reverse()

const Lines = ({ of }: { of: string[] }) => (
  <ol className="log">
    {recent(of).map((line, i) => (
      // biome-ignore lint/suspicious/noArrayIndexKey: the same line can come twice
      <li key={i} className={/^✗|error|failed/i.test(line) ? 'bad' : undefined}>
        {line}
      </li>
    ))}
  </ol>
)

export function Journal() {
  const { species, verdict, run } = useShell()
  const [detail, setDetail] = useState<LiveDetail | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let timer = 0
    let left = false
    const load = async () => {
      await api
        .liveDetail(species)
        .then((d) => {
          if (left) return
          setDetail(d)
          setFailed(false)
        })
        .catch(() => setFailed(true))
      if (!left) timer = window.setTimeout(load, REFRESH_MS)
    }
    void load()
    return () => {
      left = true
      clearTimeout(timer)
    }
  }, [species])

  const logs = detail?.logs
  const errors = logs?.errors ?? []
  return (
    <Page title="Journal" back={toneOf(verdict.state) === 'red' ? '/' : '/reglages'}>
      {failed && <p className="m s">Le journal ne répond pas, nouvel essai en cours.</p>}
      {detail && !logs && <p className="m s">Le journal est sur le PC où tourne le compagnon.</p>}
      {logs && <Lines of={logs.companion} />}
      {errors.length > 0 && (
        <>
          <h2>Erreurs</h2>
          <Lines of={errors.slice(-20)} />
        </>
      )}
      <div className="grow" />
      {isDesktop && (
        <div className="tools">
          <button
            type="button"
            className="u"
            onClick={() =>
              void run(() => Promise.all([desktop.restart('engine'), desktop.restart('companion')]))
            }
          >
            <Icon name="rotate" size={16} />
            Redémarrer l’app
          </button>
          <button type="button" className="u" onClick={() => void run(desktop.openDataDir)}>
            <Icon name="folder" size={16} />
            Ouvrir le dossier
          </button>
        </div>
      )}
    </Page>
  )
}
