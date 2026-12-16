import { isScannedIndex, networks } from '@saffron/core'
import { ProviderError, providerErrorCodes } from '@saffron/provider'
import { buildNetwork } from '../../config/network'
import { backupFirstMessage } from '../../shared/miniscript-backup'
import type { WalletNetwork } from '../../shared/wallet-types'
import { WalletChangedError } from '../router'
import { requireUnlockedCoins } from '../services/coin-control'
import {
  chosenOrdinalsAddress,
  primaryOfSeveral,
  primaryOrdinalsAddress,
  primaryOrdinalsIndex,
} from '../services/ordinals-addresses'
import {
  inSessionTurn,
  LockedError,
  requireSameSession,
  requireSession,
  watchForLock,
} from '../services/session'
import { askSiteAgain } from '../services/site-window'
import { StaleReviewError } from '../services/stale-review'
import { otherWalletMessage, protectedReadGuard, refreshProtectedWindow } from '../services/sync'
import { walletAddresses } from '../services/wallet-addresses'
import { loadWalletState, stateUpdatesSettled, updateAccountState } from '../state/state-store'
import {
  type AccountState,
  accountStateFor,
  needsBackup,
  otherNetworkMessage,
  type WalletRecord,
  type WalletState,
} from '../state/wallet-state'
import { requireSiteOrigin } from './site-documents'

export type ActiveSite = { record: WalletRecord | null; network: WalletNetwork; sites: string[] }

export type ConnectedWallet = {
  record: WalletRecord
  network: WalletNetwork
  lockedSince: () => boolean
}

export const lockedMessage = 'Saffron is locked. Unlock it, then try again.'
export const notConnectedMessage = "This site isn't connected to Saffron. Ask to connect first."

// A site connects to one wallet; a Ledger or miniscript wallet, only where its keys are for the
// network Saffron runs, and a miniscript wallet once its backup is saved.
export function connectProblem(record: WalletRecord | null, network: WalletNetwork): string | null {
  if (!record) return `Add a wallet to Saffron. ${askSiteAgain}`
  if (record.kind === 'mnemonic' || record.kind === 'private-key') return null
  if (record.network !== network) return `${otherNetworkMessage} ${askSiteAgain}`
  if (needsBackup(record)) return `${backupFirstMessage} ${askSiteAgain}`

  return null
}

// A miniscript wallet's coins spend along a path the seed completes alone, so a site gets its
// addresses and the sends Saffron builds, and nothing that hands it a key or a coin to sign.
export const scriptWalletMessage =
  "A miniscript wallet gives sites no key, and signs only the sends Saffron builds: sendBitcoin and sendInscription (WBIP's sendTransfer and ord_sendInscriptions)."

export function scriptWalletError(): ProviderError {
  return new ProviderError({ code: providerErrorCodes.unsupported, message: scriptWalletMessage })
}

// While Saffron is unlocked, a site that isn't connected, or is connected to a miniscript wallet,
// hears so at once; while it is locked, the window unlocks it first, then checks.
export async function requireKeyWalletUnlessLocked(origin: string): Promise<void> {
  await requireConnectionUnlessLocked(origin, (record) => {
    if (record.kind === 'miniscript') throw scriptWalletError()
  })
}

export async function isUnlocked(): Promise<boolean> {
  return requireSession().then(
    () => true,
    (error: unknown) => {
      if (error instanceof LockedError) return false

      throw error
    },
  )
}

// The active wallet, the network, and the sites connected to that wallet there.
export async function activeSite(): Promise<ActiveSite> {
  return activeSiteIn(await loadWalletState())
}

function activeSiteIn(state: WalletState): ActiveSite {
  const network = buildNetwork()
  const record = state.wallets.find((wallet) => wallet.id === state.activeWalletId) ?? null
  const sites = record ? accountStateFor(state, record.id, network).connectedSites : []

  return { record, network, sites }
}

// What a connected site's calls act on: the active wallet, on Saffron's network.
export async function connectedRecord(origin: string): Promise<ConnectedWallet> {
  const lockedSince = watchForLock()
  if (!(await isUnlocked())) throw lockedError()

  const { record, network, sites } = await activeSite()
  requireSameSession(lockedSince)

  if (!record || !sites.includes(origin)) throw notConnectedError()

  return { record, network, lockedSince }
}

// Events announce the effective primary already recorded by an address change.
export async function accountOf(record: WalletRecord, network: WalletNetwork): Promise<string> {
  return (await chosenOrdinalsAddress(record, network)).address
}

export async function checkedPrimary(
  wallet: ConnectedWallet,
  origin?: string,
  beforeHistoryRead?: (address: string) => Promise<void>,
) {
  const { record, network, lockedSince } = wallet
  const addresses = await walletAddresses(record, networks[network])
  let account = await readSiteAccount(wallet, origin)
  const index = account.chosenOrdinalsIndex
  if (addresses.ordinalsChain && !isScannedIndex([], index)) {
    const requireCurrent = protectedReadGuard(lockedSince)
    if (beforeHistoryRead)
      await beforeHistoryRead(primaryOrdinalsAddress(addresses, account).address)
    const limit = await refreshProtectedWindow(
      record.id,
      network,
      account,
      addresses,
      requireCurrent,
    )
    account = await readSiteAccount(wallet, origin)
    requireCurrent()
    if (primaryOrdinalsIndex(account) > Math.min(index, limit))
      throw new StaleReviewError(otherAccountMessage)
  }
  return primaryOrdinalsAddress(addresses, account)
}

export function authorizedSiteAccount(
  wallet: ConnectedWallet,
  state: WalletState,
  origin?: string,
) {
  requireSameSession(wallet.lockedSince)
  const network = buildNetwork()
  const account = state.activeWalletId
    ? accountStateFor(state, state.activeWalletId, network)
    : null
  if (origin !== undefined && !account?.connectedSites.includes(origin)) throw notConnectedError()
  if (!account || state.activeWalletId !== wallet.record.id || network !== wallet.network)
    throw new Error(otherWalletMessage)
  return account
}

// Recheck access after chain reads, recovery-window updates or key derivation.
export async function readSiteAccount(
  wallet: ConnectedWallet,
  origin: string | undefined,
  shownAccount?: string,
) {
  await stateUpdatesSettled()
  const account = authorizedSiteAccount(wallet, await loadWalletState(), origin)
  if (shownAccount !== undefined) requireStoredPrimary(wallet, account, shownAccount)
  return account
}

function requireStoredPrimary(
  { record, network }: ConnectedWallet,
  account: AccountState,
  shown: string,
): void {
  const primary = primaryOfSeveral(record, network, account)
  if (primary !== null) requireShownAccount(shown, primary)
}

export async function connectSite(
  wallet: ConnectedWallet,
  origin: string,
  shownAccount: string,
): Promise<void> {
  const { record, network, lockedSince } = wallet
  const requireCurrent = protectedReadGuard(lockedSince)
  await requireSiteOrigin(origin)
  // Saving the grant completes approval. A later primary change or lock is a separate action.
  const saved = await inSessionTurn(() =>
    updateAccountState(record.id, network, (current, state) => {
      requireCurrent()
      if (state.activeWalletId !== record.id) throw switchedError()
      requireStoredPrimary(wallet, current, shownAccount)
      return { ...current, connectedSites: [...new Set([...current.connectedSites, origin])] }
    }),
  )
  if (!saved.connectedSites.includes(origin)) throw switchedError() // the wallet was removed
}

export async function disconnectSite(
  walletId: string,
  network: WalletNetwork,
  origin: string,
  scope: 'active' | 'any',
): Promise<void> {
  // A removed wallet skips the update, so Settings must see the same refusal as for a switch.
  let inScope = scope === 'any'
  await updateAccountState(walletId, network, (current, state) => {
    if (state.activeWalletId === walletId) inScope = true
    if (!inScope) return current

    return { ...current, connectedSites: current.connectedSites.filter((site) => site !== origin) }
  })
  if (!inScope) throw new WalletChangedError()
}

export function lockedError(): ProviderError {
  return new ProviderError({ code: providerErrorCodes.locked, message: lockedMessage })
}

export function notConnectedError(): ProviderError {
  return new ProviderError({ code: providerErrorCodes.unauthorized, message: notConnectedMessage })
}

// While Saffron is unlocked, a site that isn't connected hears so at once; while it is locked,
// the window unlocks it first, then checks.
export async function requireConnectionUnlessLocked(
  origin: string,
  checkWallet?: (record: WalletRecord) => void,
): Promise<void> {
  if (!(await isUnlocked())) return

  const { record, sites } = await activeSite()

  if (!record || !sites.includes(origin)) throw notConnectedError()
  checkWallet?.(record)
}

export const switchedMessage = `Saffron switched wallets while this window was open. ${askSiteAgain}`

export function switchedError(): StaleReviewError {
  return new StaleReviewError(switchedMessage)
}

export const otherAccountMessage = `The wallet's protected address changed while this window was open. ${askSiteAgain}`

// Approving gives or signs with the address the window showed, or not at all.
export function requireShownAccount(shown: string, account: string): void {
  if (shown !== account) throw new StaleReviewError(otherAccountMessage)
}

export const disconnectedMessage =
  'This site was disconnected while this window was open. Reject this request.'

// Check the grant and the coins the signatures commit to against the same wallet state.
export async function requireActiveSite(
  walletId: string,
  network: WalletNetwork,
  origin?: string,
  committedInputs?: readonly string[],
): Promise<WalletRecord> {
  const state = await loadWalletState()
  const active = activeSiteIn(state)

  if (!active.record || active.record.id !== walletId || active.network !== network) {
    throw switchedError()
  }
  if (origin !== undefined && !active.sites.includes(origin)) throw new Error(disconnectedMessage)
  if (committedInputs)
    requireUnlockedCoins(accountStateFor(state, walletId, network), committedInputs)

  return active.record
}

// A site that asks to disconnect leaves every wallet it was connected to.
export async function disconnectEverywhere(origin: string): Promise<boolean> {
  const state = await loadWalletState()
  const network = buildNetwork()
  const connected = state.wallets.filter((record) =>
    accountStateFor(state, record.id, network).connectedSites.includes(origin),
  )

  for (const { id } of connected) await disconnectSite(id, network, origin, 'any')

  return connected.length > 0
}
