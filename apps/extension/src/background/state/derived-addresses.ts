import { openJson, type SealedBox, sealJson } from '@saffron/vault'
import { sessionKeys } from '../../shared/storage-keys'
import { onLock, sessionSealKey, type UnlockedSession } from '../services/session'
import type { WalletAddress } from '../services/wallet-addresses'
import { readStorage, removeStorage, writeSession } from '../storage/extension-storage'

// Standard accounts only. Each map grows by one entry per new chain and index.
type Derivations = Map<string, WalletAddress>
type KeptDerivations = { account: string; entries: [string, WalletAddress][] }

const accounts = new Map<string, Derivations>()
// About 60 KB sealed, enough for three gap windows and a few dozen used addresses.
export const maximumKeptAddresses = 128
const key = sessionKeys.derivedAddresses
let saved: { account: string; count: number } | null = null

onLock(() => {
  saved = null
})

export function derivedAddressesFor(account: string): Derivations {
  let addresses = accounts.get(account)
  if (!addresses) {
    addresses = new Map()
    accounts.set(account, addresses)
  }
  return addresses
}

// These addresses also go to Receive and change. Authenticate the account and its entries
// together before using any of them, even though Chrome keeps them only in session storage.
export async function restoreDerivedAddresses(
  session: UnlockedSession,
  lockedSince: () => boolean,
): Promise<void> {
  const box = await readStorage<SealedBox>('session', key)
  if (!box) return

  const { account, entries } = await openJson<KeptDerivations>(
    await sessionSealKey(session),
    session.vaultId,
    key,
    box,
  )
  if (lockedSince()) return

  const addresses = derivedAddressesFor(account)
  for (const [path, address] of entries) addresses.set(path, address)
  saved = { account, count: entries.length }
}

// Snapshot stores and removals run in order. The first entries never change, so a sync
// that added none within the limit has nothing to seal or write.
export async function keepDerivedAddresses(
  account: string,
  session: UnlockedSession,
  lockedSince: () => boolean,
): Promise<void> {
  const addresses = accounts.get(account)
  if (!addresses || lockedSince()) return

  const count = Math.min(addresses.size, maximumKeptAddresses)
  if (saved?.account === account && saved.count === count) return

  const entries: KeptDerivations['entries'] = []
  for (const entry of addresses) {
    entries.push(entry)
    if (entries.length === count) break
  }

  const box = await sealJson(await sessionSealKey(session), session.vaultId, key, {
    account,
    entries,
  } satisfies KeptDerivations)
  if (lockedSince()) return

  await writeSession(key, box)
  if (lockedSince()) return forgetDerivedAddresses()
  saved = { account, count }
}

export async function forgetDerivedAddresses(): Promise<void> {
  saved = null
  await removeStorage('session', key)
}
