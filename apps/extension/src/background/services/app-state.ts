import type { SealedBox } from '@saffron/vault'
import { lockedAppState } from '../../shared/locked-state'
import { localKeys, sessionKeys } from '../../shared/storage-keys'
import type { RemoteAppState, Settings } from '../../shared/wallet-types'
import { restoreSnapshots } from '../state/snapshot-store'
import { hasCachedWalletState, loadWalletState } from '../state/state-store'
import { accountStateFor, addressBookFor, summarizeWallet } from '../state/wallet-state'
import { readStorage, readStorageEntries } from '../storage/extension-storage'
import { primaryOfSeveral } from './ordinals-addresses'
import {
  LockedError,
  parseVaultRecord,
  sessionFromStored,
  vaultStatusFrom,
  waitForSessionTurn,
  watchForLock,
} from './session'
import { settingsFromStored } from './settings'
import { ensureSeedFingerprints } from './wallets'

export async function appState(): Promise<RemoteAppState> {
  const lockedDuringRead = watchForLock()

  await waitForSessionTurn()

  const cachedStateReady = hasCachedWalletState()
  const localToRead = [localKeys.settings, localKeys.vault]

  if (!cachedStateReady) localToRead.push(localKeys.walletState)

  const [encodedDataKey, local] = await Promise.all([
    readStorage<string>('session', sessionKeys.dataKey),
    readStorageEntries<unknown>('local', localToRead),
  ])
  const vaultRecord = parseVaultRecord(local[localKeys.vault])
  const settings = settingsFromStored(local[localKeys.settings] as Partial<Settings> | undefined)
  const vault = vaultStatusFrom(vaultRecord, encodedDataKey)

  if (!vault.unlocked || !vaultRecord || !encodedDataKey || lockedDuringRead()) {
    return lockedAppState(vault, settings)
  }

  const session = sessionFromStored(vaultRecord.vaultId, encodedDataKey)
  const preloadedSealed = cachedStateReady
    ? undefined
    : ((local[localKeys.walletState] as SealedBox | undefined) ?? null)
  let state: Awaited<ReturnType<typeof loadWalletState>>

  try {
    state = await ensureSeedFingerprints(await loadWalletState(session, preloadedSealed))
    if (lockedDuringRead()) return lockedAppState(vault, settings)
    await restoreSnapshots(
      state.wallets.map((wallet) => wallet.id),
      session,
    )
  } catch (error) {
    if (error instanceof LockedError) return lockedAppState(vault, settings)

    throw error
  }

  if (lockedDuringRead()) return lockedAppState(vault, settings)

  const record = state.wallets.find((wallet) => wallet.id === state.activeWalletId)
  const accountState = record ? accountStateFor(state, record.id, settings.network) : null

  return {
    vault,
    settings,
    wallets: state.wallets.map(summarizeWallet),
    activeWalletId: state.activeWalletId,
    coinLabels: accountState?.coinLabels ?? {},
    stalledInscriptions: accountState?.stalledInscriptions ?? [],
    primaryOrdinalsAddress:
      record && accountState ? primaryOfSeveral(record, settings.network, accountState) : null,
    addressBook: addressBookFor(state, settings.network),
  }
}
