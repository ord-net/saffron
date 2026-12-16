import { type ChainEndpoints, type EndpointProblem, parseEndpointUrl } from '@saffron/chain'
import { Button, Notice, TextInput } from '@saffron/ui'
import { useEffect, useState } from 'preact/hooks'
import { browser } from 'wxt/browser'
import { endpointHostPatterns, endpointsFor } from '../../../config/network'
import { hasHostAccess } from '../../../shared/host-access'
import type { Settings } from '../../../shared/wallet-types'
import { describeEndpointProblem } from '../../format/endpoint-problem'
import { errorMessage, perform, refreshAppState } from '../../stores/app'
import { serverDraft } from '../../stores/server-draft'
import { surface } from '../../stores/surface'

export const popupClosesMessage =
  'Chrome closes the popup to ask for access. Reopen Saffron and press Save.'

export function EndpointSettings({ settings }: { settings: Settings }) {
  const current = endpointsFor(settings, settings.network)
  const custom = settings.endpoints[settings.network] !== undefined
  const draft = serverDraft.value?.network === settings.network ? serverDraft.value : null
  const esploraUrl = draft?.esploraUrl ?? current.esploraUrl
  const ordUrl = draft?.ordUrl ?? current.ordUrl
  const [saving, setSaving] = useState(false)
  const [problems, setProblems] = useState<EndpointProblem[]>([])
  const [error, setError] = useState<string | null>(null)
  const [needsHostAccess, setNeedsHostAccess] = useState(false)
  const esplora = parsed(esploraUrl)
  const ord = parsed(ordUrl)
  const changed = esplora.url !== current.esploraUrl || ord.url !== current.ordUrl
  const ready = changed && esplora.url !== null && ord.url !== null

  useEffect(() => {
    setNeedsHostAccess(false)

    if (surface.value !== 'popup' || !changed || !esplora.url || !ord.url) return

    let latest = true

    hasHostAccess({ esploraUrl: esplora.url, ordUrl: ord.url }).then((granted) => {
      if (latest) setNeedsHostAccess(!granted)
    })

    return () => {
      latest = false
    }
  }, [changed, esplora.url, ord.url])

  function edit(fields: Partial<ChainEndpoints>) {
    const next = { esploraUrl, ordUrl, ...fields }
    const unchanged = next.esploraUrl === current.esploraUrl && next.ordUrl === current.ordUrl

    serverDraft.value = unchanged ? null : { network: settings.network, ...next }
  }

  async function save(endpoints: ChainEndpoints | null) {
    setSaving(true)
    setError(null)
    setProblems([])

    try {
      // Chrome asks only during the click, so this comes before anything else.
      if (endpoints) await browser.permissions.request({ origins: endpointHostPatterns(endpoints) })

      const result = await perform('settings.setEndpoints', {
        network: settings.network,
        endpoints,
      })

      setProblems(result.problems)

      if (result.problems.length === 0) {
        serverDraft.value = null
        await refreshAppState()
      }
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div class="flex flex-col gap-3">
      <TextInput
        label="Esplora URL"
        value={esploraUrl}
        monospace
        error={esplora.error}
        onValueChange={(value) => edit({ esploraUrl: value })}
      />
      <TextInput
        label="ord URL"
        value={ordUrl}
        monospace
        error={ord.error}
        onValueChange={(value) => edit({ ordUrl: value })}
      />
      <p class="text-xs text-content-muted">They see every address Saffron looks up.</p>

      {problems.length > 0 && (
        <Notice tone="warning">
          Saffron can't use these servers:
          <ul class="mt-1 list-disc pl-4">
            {problems.map((problem) => (
              <li key={problem.kind}>{describeEndpointProblem(problem)}</li>
            ))}
          </ul>
        </Notice>
      )}

      {needsHostAccess && <Notice tone="info">{popupClosesMessage}</Notice>}

      {error && <Notice>{error}</Notice>}

      {(changed || custom) && (
        <div class="flex gap-2">
          {changed && (
            <Button
              size="small"
              disabled={!ready || saving}
              loading={saving}
              onClick={() =>
                esplora.url && ord.url && save({ esploraUrl: esplora.url, ordUrl: ord.url })
              }
            >
              Save
            </Button>
          )}
          {custom && (
            <Button variant="ghost" size="small" disabled={saving} onClick={() => save(null)}>
              Use built-in servers
            </Button>
          )}
        </div>
      )}
    </div>
  )
}

function parsed(value: string): { url: string | null; error: string | null } {
  try {
    return { url: parseEndpointUrl(value), error: null }
  } catch (caught) {
    return { url: null, error: errorMessage(caught) }
  }
}
