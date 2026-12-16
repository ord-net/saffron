import { groupClass, Notice } from '@saffron/ui'
import { useLayoutEffect, useState } from 'preact/hooks'
import { activeNetwork, activeWalletId, errorMessage, perform } from '../../stores/app'
import { SettingsSection } from './settings-section'

// Sites connected to the active wallet on this network. Disconnecting one takes effect at once;
// it can connect again only through its own request.
export function ConnectedSites() {
  const [sites, setSites] = useState<string[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const walletId = activeWalletId.value
  const network = activeNetwork.value

  async function run(action: () => Promise<unknown>, isCurrent = () => true) {
    setError(null)

    try {
      await action()
      const loaded = await perform('sites.list', null)
      if (isCurrent()) setSites(loaded)
    } catch (caught) {
      if (isCurrent()) setError(errorMessage(caught))
    }
  }

  useLayoutEffect(() => {
    let active = true
    if (walletId)
      run(
        async () => undefined,
        () => active,
      )
    return () => {
      active = false
    }
  }, [walletId, network])

  if (!walletId || sites === null) return null

  return (
    <SettingsSection title="Connected sites">
      {sites.length === 0 ? (
        <p class="text-sm text-content-muted">None</p>
      ) : (
        <ul aria-label="Connected sites" class={`flex flex-col divide-y divide-line ${groupClass}`}>
          {sites.map((site) => (
            <li
              key={site}
              class="flex min-h-10 items-center justify-between gap-3 px-3 py-2 text-sm"
            >
              <span class="min-w-0 break-all">{site}</span>
              <button
                type="button"
                onClick={() => run(() => perform('sites.disconnect', { walletId, origin: site }))}
                aria-label={`Disconnect ${site}`}
                class="text-xs font-semibold text-content-muted hover:text-danger"
              >
                Disconnect
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && <Notice>{error}</Notice>}
    </SettingsSection>
  )
}
