import { useRef, useState } from 'react'
import { api } from '../api'
import { Icon, Page, useShell } from './shared'

const WHY: Record<string, string> = {
  'no-webhook': 'aucune adresse enregistrée',
  'invalid-url': 'ce n’est pas une adresse',
  'request-failed': 'Discord n’a pas répondu',
  'http-401': 'Discord refuse cette adresse',
  'http-404': 'ce webhook n’existe plus'
}

export function Discord({ saved, reload }: { saved: string; reload: () => void }) {
  const { run } = useShell()
  const [url, setUrl] = useState(saved)
  const [answer, setAnswer] = useState('')
  const known = useRef(saved)
  const saving = useRef<Promise<unknown>>(Promise.resolve())
  const save = () => {
    const next = url.trim()
    if (next === known.current) return
    if (next && !/^https:\/\/\S+$/.test(next)) {
      setAnswer('Ce n’est pas une adresse de webhook.')
      return
    }
    const before = known.current
    known.current = next
    setAnswer('')
    saving.current = run(async () => {
      await api.setWebhook(next).catch((e) => {
        known.current = before
        throw e
      })
      setAnswer(next ? 'Adresse enregistrée.' : 'Alertes coupées.')
      reload()
    })
  }
  const test = async () => {
    await saving.current
    // Refused as an address, or not saved: the page says so already.
    if (known.current !== url.trim()) return
    setAnswer('Envoi…')
    const { ok, reason = '' } = await api.testNotify().catch((e) => {
      setAnswer('')
      throw e
    })
    setAnswer(ok ? 'Message envoyé.' : `Pas envoyé : ${WHY[reason] ?? reason}.`)
  }
  return (
    <Page title="Alertes Discord" back="/reglages">
      <p className="m s intro">Pannes, nouvelles couleurs, récapitulatif du matin.</p>
      <input
        type="url"
        className="wide"
        aria-label="Adresse du webhook"
        placeholder="Adresse du webhook"
        autoComplete="off"
        spellCheck={false}
        value={url}
        onChange={(e) => setUrl(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => e.key === 'Enter' && save()}
      />
      <button type="button" className="u test" onClick={() => void run(test)}>
        <Icon name="send" size={16} />
        Envoyer un essai
      </button>
      <p role="status" className="m s">
        {answer}
      </p>
    </Page>
  )
}
