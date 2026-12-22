import { useEffect, useRef, useState } from 'react'
import { api } from '../api'
import type { Species, SpeciesConfig, SpeciesMeta } from '../types'

/** One dialog, one section at a time — opened from the dedicated header buttons (Webhook / Live /
 *  Espèces). */
export function SettingsDialog({
  open,
  section,
  onClose,
  onConfigured,
  webhookUrl,
  speciesConfig,
  speciesMeta
}: {
  open: boolean
  section: 'webhook' | 'species' | 'live'
  onClose: () => void
  onConfigured: (configured: boolean) => void
  webhookUrl?: string
  speciesConfig: SpeciesConfig
  speciesMeta: SpeciesMeta[]
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const [url, setUrl] = useState('')
  const [msg, setMsg] = useState('')
  // Local, editable copy of the per-species config so number/checkbox edits feel instant; saved on
  // each change (the parent refresh via onConfigured re-seeds it when the dialog re-opens).
  const [cfg, setCfg] = useState<SpeciesConfig>(speciesConfig)
  const [speciesMsg, setSpeciesMsg] = useState('')
  const [liveToken, setLiveToken] = useState('')
  const [liveMsg, setLiveMsg] = useState('')

  useEffect(() => {
    const dlg = ref.current
    if (!dlg) return
    if (open && !dlg.open) dlg.showModal()
    if (!open && dlg.open) dlg.close()
  }, [open])

  // Pre-fill the webhook field with the saved URL each time the webhook dialog opens.
  useEffect(() => {
    if (open && section === 'webhook') setUrl(webhookUrl ?? '')
  }, [open, section, webhookUrl])

  // Re-seed the editable species config whenever the dialog (re)opens on that section.
  useEffect(() => {
    if (open && section === 'species') setCfg(speciesConfig)
  }, [open, section, speciesConfig])

  const save = async () => {
    const r = await api.setWebhook(url.trim())
    onConfigured(r.webhookConfigured)
    onClose()
  }
  const test = async () => {
    setMsg('Envoi…')
    if (url.trim()) {
      const r = await api.setWebhook(url.trim())
      onConfigured(r.webhookConfigured)
    }
    const r = await api.testNotify()
    setMsg(r.ok ? '✓ Message envoyé sur Discord.' : `✗ Échec : ${r.reason ?? 'raison inconnue'}`)
  }
  // Patch one species' settings in the local copy and persist the whole config immediately.
  const patchSpecies = async (
    sp: Species,
    patch: Partial<SpeciesConfig[Species]>
  ): Promise<void> => {
    const updated: SpeciesConfig = { ...cfg, [sp]: { ...cfg[sp], ...patch } }
    setCfg(updated)
    const r = await api.setSpeciesConfig(updated)
    if (r.speciesConfig) setCfg(r.speciesConfig)
    setSpeciesMsg('✓ Enregistré')
    onConfigured(r.webhookConfigured)
  }

  return (
    <dialog ref={ref} onClose={onClose} className={section === 'species' ? 'wide' : undefined}>
      {section === 'webhook' && (
        <>
          <h2>Alertes Discord</h2>
          <p className="hint">
            Un message part quand le jeu ne répond plus, que le pilote auto s'arrête, qu'une action
            échoue à répétition ou que des extraits manquent. Salon Discord → Modifier →
            Intégrations → Webhooks → Nouveau webhook → Copier l'URL.
          </p>
          <input
            type="url"
            placeholder="https://discord.com/api/webhooks/..."
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
          <div className="row">
            <button type="button" onClick={save}>
              Enregistrer
            </button>
            <button type="button" className="ghost" onClick={test}>
              Test
            </button>
            <button type="button" className="ghost" onClick={onClose}>
              Fermer
            </button>
          </div>
          {msg && <p className="hint">{msg}</p>}
        </>
      )}
      {section === 'live' && (
        <>
          <h2>Agent live (dofus)</h2>
          <p className="hint">
            L'agent observe le trafic du client et remplit l'app tout seul (cheptel, carburant,
            naissances, succès). Rien n'est envoyé au jeu tant que l'injection n'est pas activée. Le
            jeton n'est affiché qu'une fois.
          </p>
          {liveToken ? (
            <>
              <input
                type="text"
                readOnly
                value={liveToken}
                onFocus={(e) => e.currentTarget.select()}
              />
              <p className="hint">
                Colle-le dans l'agent : <code>DD_LIVE_TOKEN</code>. Régénérer invalide l'ancien.
              </p>
            </>
          ) : (
            <p className="hint">Aucun jeton affiché — génère-en un, ou révoque celui qui existe.</p>
          )}
          <div className="row">
            <button
              type="button"
              onClick={async () => {
                const r = await api.liveToken()
                setLiveToken(r.token)
                setLiveMsg('✓ Jeton créé — copie-le maintenant.')
                onConfigured(true)
              }}
            >
              {liveToken ? 'Régénérer' : 'Générer un jeton'}
            </button>
            <button
              type="button"
              className="ghost"
              onClick={async () => {
                await api.liveTokenRevoke()
                setLiveToken('')
                setLiveMsg('Jeton révoqué — l’ancien agent est déconnecté.')
                onConfigured(false)
              }}
            >
              Révoquer
            </button>
            <button type="button" className="ghost" onClick={onClose}>
              Fermer
            </button>
          </div>
          {liveMsg && <p className="hint">{liveMsg}</p>}
          <p className="hint">
            Lancement, sur le PC où tourne le jeu :{' '}
            <code>
              DD_LIVE_BACKEND=&lt;url&gt; DD_LIVE_TOKEN=… node packages/live/dist/cli.js --bridge
              --species muldo
            </code>
          </p>
        </>
      )}

      {section === 'species' && (
        <>
          <h2>Espèces & objectifs</h2>
          <p className="hint">
            Active les espèces que tu élèves et règle, pour chacune, la génération visée, le niveau,
            l'optimakina et la priorité (poids de l'arbitre cross-espèces).
          </p>
          <div className="species-settings">
            {speciesMeta.map((sm) => {
              const sp = sm.species
              const s = cfg[sp]
              return (
                <fieldset
                  key={sp}
                  className={`species-settings-row${s.enabled ? '' : ' off'}`}
                  style={{ borderColor: sm.accent }}
                >
                  <legend>
                    <label className="species-enable">
                      <input
                        type="checkbox"
                        checked={s.enabled}
                        onChange={(e) => patchSpecies(sp, { enabled: e.target.checked })}
                      />
                      <span style={{ color: sm.accent }}>
                        {sm.icon} {sm.label}
                      </span>
                    </label>
                  </legend>
                  <div className="plan-controls">
                    <label>
                      Génération visée
                      <input
                        type="number"
                        min={1}
                        value={s.targetGen}
                        onChange={(e) =>
                          patchSpecies(sp, { targetGen: Number(e.target.value) || 0 })
                        }
                      />
                    </label>
                    <label>
                      Niveau
                      <input
                        type="number"
                        min={1}
                        value={s.level}
                        onChange={(e) => patchSpecies(sp, { level: Number(e.target.value) || 0 })}
                      />
                    </label>
                    <label>
                      Priorité
                      <input
                        type="number"
                        min={0}
                        value={s.priority}
                        onChange={(e) =>
                          patchSpecies(sp, { priority: Number(e.target.value) || 0 })
                        }
                      />
                    </label>
                    <label className="inline-check">
                      <input
                        type="checkbox"
                        checked={s.optimakina}
                        onChange={(e) => patchSpecies(sp, { optimakina: e.target.checked })}
                      />
                      Optimakina
                    </label>
                  </div>
                </fieldset>
              )
            })}
          </div>
          <div className="row">
            <button type="button" className="ghost" onClick={onClose}>
              Fermer
            </button>
          </div>
          {speciesMsg && <p className="hint">{speciesMsg}</p>}
        </>
      )}
    </dialog>
  )
}
