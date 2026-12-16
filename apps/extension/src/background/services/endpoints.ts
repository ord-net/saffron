import {
  type ChainEndpoints,
  checkEndpointHealth,
  defaultEndpoints,
  type EndpointProblem,
  parseEndpointUrl,
} from '@saffron/chain'
import { buildNetwork, endpointsFor } from '../../config/network'
import { hasHostAccess } from '../../shared/host-access'
import { sessionKeys } from '../../shared/storage-keys'
import type { WalletNetwork } from '../../shared/wallet-types'
import { forgetSnapshots } from '../state/snapshot-store'
import { loadWalletState } from '../state/state-store'
import { removeStorage, sessionUpdatesSettled } from '../storage/extension-storage'
import { hostAccessMessage, removeUnusedHostAccess } from './host-access'
import { requireSameSession, watchForLock } from './session'
import { loadSettings, saveEndpoints } from './settings'

export type EndpointsChange = { network: WalletNetwork; endpoints: ChainEndpoints | null }

const changeListeners = new Set<() => void>()
let latestSave = 0
let generation = 0

export function endpointGeneration(): number {
  return generation
}

export function onEndpointsChanged(listener: () => void): void {
  changeListeners.add(listener)
}

// Custom endpoints are saved only once both servers pass the health check.
// Null, or the built-in URLs, go back to the built-in endpoints.
export async function setEndpoints({
  network,
  endpoints,
}: EndpointsChange): Promise<{ problems: EndpointProblem[] }> {
  if (network !== buildNetwork()) throw new Error("Saffron doesn't run that network")

  const custom = endpoints ? customEndpoints(network, endpoints) : null
  const saving = ++latestSave
  const lockedSince = watchForLock()

  if (custom) {
    if (!(await hasHostAccess(custom))) throw new Error(hostAccessMessage)

    const { problems } = await checkEndpointHealth(custom, network)

    if (problems.length > 0) return { problems }
  }

  const walletIds = (await loadWalletState()).wallets.map((wallet) => wallet.id)
  let changed = false

  // A slow health check must not undo a later choice or follow a reset into another vault.
  await saveEndpoints(network, custom, (current) => {
    requireSameSession(lockedSince)
    if (saving !== latestSave) throw new Error('Another choice of chain servers replaced this one.')
    changed = !sameEndpoints(endpointsFor(current, network), custom ?? defaultEndpoints[network])
  })

  if (changed) await forgetChainData(network, walletIds)
  await removeUnusedHostAccess(await loadSettings())

  return { problems: [] }
}

function customEndpoints(network: WalletNetwork, endpoints: ChainEndpoints): ChainEndpoints | null {
  const parsed = {
    esploraUrl: parseEndpointUrl(endpoints.esploraUrl),
    ordUrl: parseEndpointUrl(endpoints.ordUrl),
  }

  return sameEndpoints(parsed, defaultEndpoints[network]) ? null : parsed
}

function sameEndpoints(first: ChainEndpoints, second: ChainEndpoints): boolean {
  return first.esploraUrl === second.esploraUrl && first.ordUrl === second.ordUrl
}

// Nothing read from the old servers is shown, or used for the new ones, once the endpoints change.
async function forgetChainData(network: WalletNetwork, walletIds: string[]): Promise<void> {
  generation += 1
  for (const listener of changeListeners) listener()

  await Promise.all([
    forgetSnapshots(walletIds),
    removeStorage('session', sessionKeys.pendingPlan),
    sessionUpdatesSettled(),
  ])
  await removeStorage('session', [sessionKeys.walletTotals(network), sessionKeys.addressScans])
}
