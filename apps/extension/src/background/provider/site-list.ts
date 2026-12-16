import { buildNetwork } from '../../config/network'
import { activeSite, disconnectSite } from './connections'
import { announceDisconnect } from './site-events'

// The popup's list: sites connected to the active wallet on Saffron's network.
export async function connectedSites(): Promise<string[]> {
  return (await activeSite()).sites
}

export async function disconnectActiveSite(walletId: string, origin: string): Promise<void> {
  await disconnectSite(walletId, buildNetwork(), origin, 'active')
  await announceDisconnect(origin)
}
