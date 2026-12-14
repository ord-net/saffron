import {
  addressOrNull,
  gapLimit,
  lastIssuableIndex,
  lastRecoverableIndex,
  lastScannedIndex,
  networks,
  outputTypeOf,
  parseAddress,
} from '@saffron/core'
import type { WalletNetwork } from '../../shared/wallet-types'
import { storedUsedIndexes, withReservedReceiveIndexes } from '../state/address-indexes'
import { loadWalletState, stateUpdatesSettled } from '../state/state-store'
import { accountStateFor, type WalletState } from '../state/wallet-state'
import { derivationPause } from './derivation-slice'
import { requireSameSession } from './session'
import { shownPaymentIndex, updateAddresses } from './shown-address'
import { walletAddresses } from './wallet-addresses'

type Reservation = 'reserve' | 'market-payout'

// Local payouts need their exact indexes. A restore warning only needs one match per wallet.
export async function localPayouts(
  state: WalletState,
  network: WalletNetwork,
  outputs: readonly { address: string | null }[],
  purpose: Reservation | 'past-restore-window',
) {
  const payouts: { id: string; name: string; indexes: number[] }[] = []
  const reserving = purpose !== 'past-restore-window'
  const paid = new Set(outputs.flatMap(({ address }) => (address === null ? [] : [address])))
  if (paid.size === 0) return payouts

  const bitcoinNetwork = networks[network]
  let miniscriptOutput: boolean | undefined
  function hasMiniscriptOutput(): boolean {
    if (miniscriptOutput !== undefined) return miniscriptOutput
    for (const address of paid) {
      try {
        const { outputType } = parseAddress(address, bitcoinNetwork)
        if (outputType === 'p2wsh' || outputType === 'p2tr') {
          miniscriptOutput = true
          return true
        }
      } catch {
        // Ignore non-standard or other-network addresses.
      }
    }
    miniscriptOutput = false
    return false
  }

  for (const wallet of state.wallets) {
    if (wallet.kind === 'private-key' || (wallet.kind !== 'mnemonic' && wallet.network !== network))
      continue
    const current = accountStateFor(state, wallet.id, network)
    // A seller payout or royalty can name an earlier issued address.
    const first =
      purpose === 'reserve'
        ? shownPaymentIndex(current)
        : purpose === 'market-payout'
          ? 0
          : lastRecoverableIndex(current.confirmedReceiveIndex) + 1
    const used = storedUsedIndexes(current)
    const lastKnown = lastScannedIndex(used.receive, gapLimit, used.handedOutReceive)
    const last = reserving ? Math.min(lastKnown, lastIssuableIndex) : lastKnown
    if (first > last) continue
    // Miniscript wallets receive on p2wsh or p2tr, so skip them when no output can match
    // (avoiding loading the miniscript WASM engine unnecessarily).
    if (wallet.kind === 'miniscript' && !hasMiniscriptOutput()) continue
    const addresses = await walletAddresses(wallet, bitcoinNetwork)
    const candidates = new Set(paid)
    if (wallet.kind !== 'miniscript') {
      // Standard receive addresses on one network all have the same encoded length.
      const length = addresses.payment('receive', last).address.length
      for (const address of candidates) {
        if (address.length !== length) candidates.delete(address)
      }
    } else if (last - first >= gapLimit) {
      const type = outputTypeOf(addresses.payment('receive', 0).spend)
      for (const address of candidates) {
        if (addressOrNull(address, bitcoinNetwork)?.outputType !== type) candidates.delete(address)
      }
    }
    if (!candidates.size) continue
    const indexes: number[] = []
    const pauseIfNeeded = derivationPause()
    for (let index = last; index >= first; index -= 1) {
      if (candidates.delete(addresses.payment('receive', index).address)) {
        indexes.push(index)
        if (!reserving || !candidates.size) break
      }
      const pause = pauseIfNeeded()
      if (pause) await pause
    }
    if (indexes.length) payouts.push({ id: wallet.id, name: wallet.name, indexes })
  }
  return payouts
}

// A signature can be broadcast elsewhere, and Esplora may never answer a broadcast. Advance
// Receive before either leaves Saffron, and keep those addresses out of its copy and QR flows.
export async function reserveLocalPayouts(
  network: WalletNetwork,
  outputs: readonly { address: string | null }[],
  lockedSince: () => boolean,
  purpose: Reservation = 'reserve',
): Promise<void> {
  const payouts = await localPayouts(await loadWalletState(), network, outputs, purpose)
  for (const { id, indexes } of payouts) {
    await updateAddresses(id, network, (account) => {
      requireSameSession(lockedSince)
      // A sync can find a payment while the outputs are being matched across wallets.
      const used = new Set(account.usedReceiveIndexes)
      const unpaid = indexes.filter((index) => !used.has(index))
      return withReservedReceiveIndexes(account, unpaid)
    })
  }
  await stateUpdatesSettled()
  requireSameSession(lockedSince)
}
