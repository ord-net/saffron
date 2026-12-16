import {
  type ChainEndpoints,
  ChainError,
  ChainRequestError,
  coinsSpentInMempool,
  type EsploraClient,
  type EsploraTransaction,
  type EsploraUtxo,
  forgetLockStartTimes,
  lockStartTimes,
  type OutputSpender,
  readCoinAssets,
  TooManyUtxosError,
  transactionCountOf,
} from '@saffron/chain'
import {
  type ChainTip,
  type CoinAssets,
  canPayForParent,
  chainTipOf,
  coinConfirmations,
  inputOutpoints,
  isPlainCoin,
  isUnlocked,
  lastRecoverableIndex,
  outpointOf,
  type ProtectionContext,
  protectionReasons,
  type UsedIndexes,
  type WalletUtxo,
  walletCoin,
} from '@saffron/core'
import { needsLockStartTimes } from '@saffron/miniscript'
import { buildNetwork, canFramePreviews } from '../../config/network'
import { sessionKeys } from '../../shared/storage-keys'
import { scanLagMilliseconds } from '../../shared/sync-age'
import type {
  MiniscriptPolicySummary,
  WalletNetwork,
  WalletSnapshot,
} from '../../shared/wallet-types'
import { awaitedChangeIndexes, storedUsedIndexes } from '../state/address-indexes'
import { patchSnapshot, storeSnapshot } from '../state/snapshot-store'
import { loadWalletState } from '../state/state-store'
import {
  type AccountState,
  accountStateFor,
  accountStateKey,
  type WalletRecord,
  type WalletState,
} from '../state/wallet-state'
import { readStorage } from '../storage/extension-storage'
import {
  discoverUsedIndexes,
  foundNewlyUsed,
  lastConfirmedIndex,
  recordUsedIndexes,
  unionIndexes,
  usedWalletAddresses,
} from './address-discovery'
import {
  type AddressHistory,
  acceptCoins,
  countedSpentCoins,
  forgetReads,
  historyCache,
  listedTransactionMap,
  loadHistories,
  rivalTransactions,
  saveReads,
} from './address-history'
import { AddressScanObservations, routineObservations } from './address-scan-observations'
import { type ChainClients, chainClients } from './chain-clients'
import { endpointGeneration, onEndpointsChanged } from './endpoints'
import { loadInscriptionDetails } from './inscription-details'
import { analyzeDescriptor } from './miniscript-analysis'
import { pendingOutpoints, releaseReplacedSpends } from './pending-spends'
import { policySummaryOf } from './policy-summary'
import { pastRecipients } from './recipient-check'
import { readOpenings } from './refresh'
import { onLock, requireSameSession } from './session'
import { type ProtectedWindowRead, updateAddresses, withProtectedWindowRead } from './shown-address'
import {
  type BumpContext,
  buildActivity,
  computeBalances,
  snapshotInscriptions,
  snapshotUtxos,
} from './snapshot'
import { coinOnPath, soloPathIndexes } from './spend-paths'
import { type WalletAddress, type WalletAddresses, walletAddresses } from './wallet-addresses'
import { recordWalletTotal } from './wallet-totals'
import { onWalletRemoved, requireActiveWallet } from './wallets'

export type SyncResult = ChainTip & {
  walletId: string
  network: WalletNetwork
  endpointGeneration: number
  syncedAt: number
  addresses: WalletAddresses
  used: UsedIndexes
  pastRecipients: string[]
  utxos: WalletUtxo[]
  snapshot: WalletSnapshot
  activitySource: ActivitySource
}

// What a sync built Activity from, which its older pages are built from too.
export type ActivitySource = {
  histories: AddressHistory[]
  ownAddresses: ReadonlySet<string>
  bumps: BumpContext
}

type RunningSync = { generation: number; result: Promise<SyncResult> }

export type WalletCoins = ChainTip & {
  addresses: WalletAddresses
  used: UsedIndexes
  utxos: WalletUtxo[]
}

// `accept` counts the read's coins, which are new until then. Its caller calls it once every read
// it makes for its answer has succeeded, so a sync that failed leaves them new, and the next one
// checks them again.
type CoinRead = WalletCoins & {
  histories: AddressHistory[]
  listed: ReadonlyMap<string, EsploraTransaction>
  walletAddressList: WalletAddress[]
  accept: () => Promise<void>
}

type UnspentCoin = { utxo: EsploraUtxo; walletAddress: WalletAddress }

export const ordUnreachableMessage = "Saffron can't reach the ord indexer."
export const ordFailedMessage = 'The ord indexer returned an error.'
export const esploraUnreachableMessage = "Saffron can't reach the Esplora server."
export const esploraFailedMessage = 'The Esplora server returned an error.'
export const tooManyCoinsMessage =
  'An address in this wallet has more coins than the server will list.'
export const movedCoinsMessage = "This wallet's coins moved while Saffron read them. Try again."

const results = new Map<string, SyncResult>()
const inFlight = new Map<string, RunningSync>()
const invalidatedSync = new Error('The sync was invalidated.')
let generation = 0

onLock(() => {
  invalidateSync()
  inFlight.clear()
  forgetLockStartTimes()
})
onWalletRemoved(invalidateSync)
onEndpointsChanged(() => {
  invalidateSync()
  forgetLockStartTimes()
})

export type DiscoveredUsedIndexes = Pick<UsedIndexes, 'receive' | 'change' | 'ordinals'> & {
  observed: AddressScanObservations
}

// One sync runs at a time per wallet and network, and callers share it. A sync
// that started before an invalidation is never returned, cached or stored.
export async function syncActiveWallet(): Promise<SyncResult> {
  const record = await requireActiveWallet()
  const network = buildNetwork()
  const key = accountStateKey(record.id, network)
  const running = inFlight.get(key)
  const current = running?.generation === generation ? running : startSync(key, record, network)
  const result = await current.result

  return current.generation === generation ? result : syncActiveWallet()
}

// Runs a fresh sync of the active wallet seeded with additional used indexes discovered past the
// gap limit. Those indexes are saved only after the full sync read succeeds.
export async function syncActiveWalletWithUsed(
  walletId: string,
  network: WalletNetwork,
  discovered: DiscoveredUsedIndexes,
  requireCurrent: () => void,
): Promise<SyncResult> {
  requireCurrent()

  const record = await requireActiveWallet()

  if (record.id !== walletId) throw new Error(otherWalletMessage)

  invalidateSync()

  const key = accountStateKey(record.id, network)
  const current = startSync(key, record, network, discovered)
  const result = await current.result

  requireCurrent()

  return current.generation === generation
    ? result
    : syncActiveWalletWithUsed(walletId, network, discovered, requireCurrent)
}

// After a broadcast or a lock change, a sync that read the old state is stale.
export function invalidateSync(): void {
  generation += 1
  results.clear()
}

// Rebuilds lock-dependent fields on the kept snapshot from the warm sync result so toggling a coin
// lock reflects immediately in session storage before the follow-up network sync lands.
export async function applyLockToSnapshot(
  record: WalletRecord,
  network: WalletNetwork,
  lockedOutpoints: readonly string[],
): Promise<void> {
  const warm = results.get(accountStateKey(record.id, network))

  invalidateSync()
  if (!warm) return

  const patchGeneration = generation
  const context: ProtectionContext = { lockedOutpoints: new Set(lockedOutpoints) }
  const [bumps, openings] = await Promise.all([
    bumpCoins(record, warm.utxos, context, warm),
    readOpenings(record, warm.utxos, context, warm),
  ])

  if (generation !== patchGeneration) return

  const balances = computeBalances(warm.utxos, context)
  const { activity } = buildActivity(
    warm.activitySource.histories,
    warm.activitySource.ownAddresses,
    warm.tipHeight,
    { sent: warm.activitySource.bumps.sent, ...bumps },
  )

  await patchSnapshot({ walletId: record.id, network }, (current) => {
    if (generation !== patchGeneration || current.syncedAt !== warm.syncedAt) return null

    const protectedByOutpoint = new Set<string>()
    const utxos = current.utxos.map((item, position) => {
      const coin = warm.utxos[position]
      if (!coin || outpointOf(coin) !== item.outpoint) {
        if (item.protectionReasons.length > 0) protectedByOutpoint.add(item.outpoint)
        return item
      }
      const reasons = protectionReasons(coin, context)
      if (reasons.length > 0) protectedByOutpoint.add(item.outpoint)
      return { ...item, plain: bumps.feeCoins.has(item.outpoint), protectionReasons: reasons }
    })
    const inscriptions = current.inscriptions.map((item) => {
      const next = protectedByOutpoint.has(item.outpoint)
      return item.protected === next ? item : { ...item, protected: next }
    })

    return { ...current, balances, utxos, inscriptions, activity, refresh: openings.refresh }
  })
}

export const otherWalletMessage = 'Saffron switched wallets. Try again.'

// The record a sync read, which must still be the active wallet.
export async function syncedWallet(sync: SyncResult): Promise<WalletRecord> {
  const record = await requireActiveWallet()

  if (record.id !== sync.walletId) throw new Error(otherWalletMessage)

  return record
}

// The active wallet's last sync since Saffron unlocked, or a sync now when there is none.
export function lastSyncResult(): Promise<SyncResult> {
  return recentSyncResult(Number.POSITIVE_INFINITY)
}

// A wallet's sync when it is no older than this, with nothing read.
export function freshSyncResult(
  walletId: string,
  network: WalletNetwork,
  maximumAgeMilliseconds: number,
): SyncResult | null {
  const cached = results.get(accountStateKey(walletId, network))

  return cached && Date.now() - cached.syncedAt < maximumAgeMilliseconds ? cached : null
}

export async function recentSyncResult(maximumAgeMilliseconds: number): Promise<SyncResult> {
  const record = await requireActiveWallet()

  return freshSyncResult(record.id, buildNetwork(), maximumAgeMilliseconds) ?? syncActiveWallet()
}

// The chain's tip as a wallet's last read had it, if it was read since Saffron unlocked.
export function lastSyncedTip(walletId: string, network: WalletNetwork): ChainTip | null {
  const result = results.get(accountStateKey(walletId, network))

  return result ? { tipHeight: result.tipHeight, tipMedianTime: result.tipMedianTime } : null
}

function startSync(
  key: string,
  record: WalletRecord,
  network: WalletNetwork,
  discovered?: DiscoveredUsedIndexes,
): RunningSync {
  const started: RunningSync = {
    generation,
    result: withProtectedWindowRead(key, 'sync', (read) =>
      syncWallet(record, network, generation, read, discovered),
    ),
  }

  inFlight.set(key, started)
  started.result
    .finally(() => {
      if (inFlight.get(key) === started) inFlight.delete(key)
    })
    .catch(() => undefined)

  return started
}

async function syncWallet(
  record: WalletRecord,
  network: WalletNetwork,
  syncGeneration: number,
  read: ProtectedWindowRead,
  discovered?: DiscoveredUsedIndexes,
): Promise<SyncResult> {
  const [clients, state] = await Promise.all([chainClients(network), loadWalletState()])
  const { result, used } = await readWallet(record, network, state, clients, discovered).catch(
    (error: unknown) => {
      throw syncError(error, clients.endpoints)
    },
  )

  if (syncGeneration !== generation) return result

  const confirmed = new Set(
    result.activitySource.histories
      .filter(({ stats }) => stats.confirmed.transactionCount > 0)
      .map(({ walletAddress }) => walletAddress.address),
  )
  const requireCurrent = () => {
    if (syncGeneration !== generation) throw invalidatedSync
  }
  await recordUsedIndexes(record.id, network, used, {
    receive: lastConfirmedIndex(
      used.receive,
      (index) => result.addresses.payment('receive', index),
      confirmed,
    ),
    ordinals: {
      read,
      index: lastConfirmedIndex(used.ordinals, result.addresses.ordinals, confirmed),
      requireCurrent,
      recheck: (through) =>
        checkProtectedWindow(
          network,
          accountStateFor(state, record.id, network),
          result.addresses,
          requireCurrent,
          through,
        ),
    },
  }).catch((error: unknown) => {
    if (error !== invalidatedSync) throw error
  })

  if (syncGeneration !== generation) return result

  const snapshot = await storeSnapshot(
    result.snapshot,
    state.wallets.map((wallet) => wallet.id),
  )

  if (syncGeneration !== generation) return result

  const stored = { ...result, snapshot }

  await recordWalletTotal(record.id, network, snapshot.balances.total)

  if (syncGeneration === generation) results.set(accountStateKey(record.id, network), stored)

  return stored
}

// Any wallet's coins, read without touching the active wallet's snapshot or sync.
export async function readWalletCoins(
  record: WalletRecord,
  network: WalletNetwork,
): Promise<WalletCoins> {
  const [clients, state] = await Promise.all([chainClients(network), loadWalletState()])
  const { addresses, used, tipHeight, tipMedianTime, utxos, accept } = await readCoins(
    record,
    network,
    state,
    clients,
  ).catch((error: unknown) => {
    throw syncError(error, clients.endpoints)
  })

  await accept()
  await recordUsedIndexes(record.id, network, used)

  return { addresses, used, tipHeight, tipMedianTime, utxos }
}

export function protectedReadGuard(lockedSince: () => boolean): () => void {
  const started = endpointGeneration()
  return () => {
    requireSameSession(lockedSince)
    if (started !== endpointGeneration())
      throw new ChainError('The chain servers changed. Try again.')
  }
}

export function refreshProtectedWindow(
  walletId: string,
  network: WalletNetwork,
  initial: AccountState,
  addresses: WalletAddresses,
  requireCurrent: () => void,
): Promise<number> {
  return withProtectedWindowRead(accountStateKey(walletId, network), 'provider', async (read) => {
    const check = (through: number) =>
      checkProtectedWindow(network, initial, addresses, requireCurrent, through)
    const { proven, complete } = await check(initial.confirmedOrdinalsIndex)
    const account = await updateAddresses(
      walletId,
      network,
      (current) => {
        const confirmedOrdinalsIndex = complete
          ? proven
          : Math.max(current.confirmedOrdinalsIndex, proven)
        return confirmedOrdinalsIndex === current.confirmedOrdinalsIndex
          ? current
          : { ...current, confirmedOrdinalsIndex }
      },
      { read, index: proven, requireCurrent, recheck: check },
    )
    return lastRecoverableIndex(account.confirmedOrdinalsIndex)
  })
}

// Each confirmed payment must be within reach of the previous one on a seed restore.
async function checkProtectedWindow(
  network: WalletNetwork,
  initial: AccountState,
  addresses: WalletAddresses,
  requireCurrent: () => void,
  through: number,
) {
  const used = new Set(initial.usedOrdinalsIndexes)
  const clients = await chainClients(network)

  async function checked<Result>(read: Promise<Result>): Promise<Result> {
    const result = await read.catch((error: unknown) => {
      requireCurrent()
      throw syncError(error, clients.endpoints)
    })
    requireCurrent()
    return result
  }

  const isConfirmed = async (address: string) =>
    (await checked(clients.esplora.addressStats(address))).confirmed.transactionCount > 0

  async function nextConfirmation(proven: number, checkedKnownThrough: number, limit: number) {
    // Try the farthest remembered payment first, then look for new payments in this gap.
    for (let index = limit; index > checkedKnownThrough; index -= 1) {
      if (used.has(index) && (await isConfirmed(addresses.ordinals(index).address))) return index
    }
    const unknown = new Map<string, number>()
    for (let index = limit; index > proven; index -= 1) {
      if (!used.has(index)) unknown.set(addresses.ordinals(index).address, index)
    }
    const found = await checked(clients.esplora.usedAddresses([...unknown.keys()]))
    for (const [address, index] of unknown) {
      if (found.has(address) && (await isConfirmed(address))) return index
    }
    return null
  }

  let proven = -1
  let checkedKnownThrough = -1
  let limit = lastRecoverableIndex(proven)
  let complete = false
  requireCurrent()
  while (proven < through || initial.chosenOrdinalsIndex > limit) {
    const next = await nextConfirmation(proven, checkedKnownThrough, limit)
    if (next === null) {
      complete = true
      break
    }
    checkedKnownThrough = limit
    proven = next
    limit = lastRecoverableIndex(proven)
  }
  await checked(clients.esplora.tip(network))
  return { proven, complete }
}

// Whether a transaction, in a block or in the mempool, pays or spends at the address now.
export async function addressIsUsed(network: WalletNetwork, address: string): Promise<boolean> {
  const clients = await chainClients(network)
  const count = await clients.esplora.addressTransactionCount(address).catch((error: unknown) => {
    throw syncError(error, clients.endpoints)
  })

  return count > 0
}

// By outpoint, the transaction spending each, null while nothing does.
export async function readOutputSpenders(
  network: WalletNetwork,
  outpoints: readonly string[],
): Promise<Map<string, OutputSpender | null>> {
  const clients = await chainClients(network)

  return clients.esplora.outputSpenders(outpoints).catch((error: unknown) => {
    throw syncError(error, clients.endpoints)
  })
}

// A page of an address's transactions in blocks, after the one named.
export async function readChainPage(
  network: WalletNetwork,
  address: string,
  after: string | null,
): Promise<EsploraTransaction[]> {
  const clients = await chainClients(network)

  return clients.esplora.addressChainPage(address, after).catch((error: unknown) => {
    throw syncError(error, clients.endpoints)
  })
}

export async function readTransaction(
  network: WalletNetwork,
  txid: string,
): Promise<EsploraTransaction | null> {
  const clients = await chainClients(network)

  return clients.esplora.transaction(txid).catch((error: unknown) => {
    throw syncError(error, clients.endpoints)
  })
}

// The coins a transaction spends, from its raw form.
export async function readTransactionInputs(
  network: WalletNetwork,
  txid: string,
): Promise<string[]> {
  return inputOutpoints(await readTransactionHex(network, txid))
}

export async function readTransactionHex(network: WalletNetwork, txid: string): Promise<string> {
  const clients = await chainClients(network)

  return clients.esplora.transactionHex(txid).catch((error: unknown) => {
    throw syncError(error, clients.endpoints)
  })
}

export const notOwnCoinsMessage =
  "Esplora doesn't show this transaction spending only this wallet's coins. If it was just sent, try again in a moment."

// The coins a transaction in the mempool spends, in its input order, as they were before it, so a
// replacement can spend them again. Every one must be the wallet's.
export async function readReplacedCoins(
  record: WalletRecord,
  network: WalletNetwork,
  coins: WalletCoins,
  replaced: { txid: string; inputs: readonly string[] },
): Promise<WalletUtxo[]> {
  const clients = await chainClients(network)
  const found = await coinsSpentInMempool(clients, replaced.inputs, {
    addresses: usedWalletAddresses(coins.addresses, coins.used),
    tipHeight: coins.tipHeight,
    readsLockStarts: await readsLockStarts(record),
    network: clients.network,
    spender: replaced.txid,
  }).catch((error: unknown) => {
    throw syncError(error, clients.endpoints)
  })
  const byOutpoint = new Map(found.map((coin) => [outpointOf(coin), coin]))

  return replaced.inputs.map((outpoint) => {
    const coin = byOutpoint.get(outpoint)

    if (!coin) throw new Error(notOwnCoinsMessage)

    return coin
  })
}

// The wallet's coins among these outpoints that a transaction in the mempool spends, as they were
// before it, so a replacement that pays more can spend them again. Coins Saffron's own sends spend
// stay out, as they do of every read.
export async function readCoinsSpentInMempool(
  record: WalletRecord,
  network: WalletNetwork,
  coins: WalletCoins,
  outpoints: readonly string[],
): Promise<WalletUtxo[]> {
  const clients = await chainClients(network)
  const pending = await pendingOutpoints({ walletId: record.id, network })

  return coinsSpentInMempool(
    clients,
    outpoints.filter((outpoint) => !pending.has(outpoint)),
    {
      addresses: usedWalletAddresses(coins.addresses, coins.used),
      tipHeight: coins.tipHeight,
      readsLockStarts: await readsLockStarts(record),
      network: clients.network,
    },
  ).catch((error: unknown) => {
    throw syncError(error, clients.endpoints)
  })
}

async function readWallet(
  record: WalletRecord,
  networkName: WalletNetwork,
  state: WalletState,
  clients: ChainClients,
  discovered?: DiscoveredUsedIndexes,
): Promise<{ result: SyncResult; used: UsedIndexes }> {
  const { endpoints, ord } = clients
  const accountState = accountStateFor(state, record.id, networkName)
  const [
    previous,
    {
      addresses,
      used,
      histories,
      listed,
      walletAddressList,
      tipHeight,
      tipMedianTime,
      utxos,
      accept,
    },
  ] = await Promise.all([
    readStorage<WalletSnapshot>('session', sessionKeys.snapshot(record.id, networkName)),
    readCoins(record, networkName, state, clients, discovered),
  ])
  const context: ProtectionContext = { lockedOutpoints: new Set(accountState.lockedOutpoints) }
  const [openings, details, bumps, miniscriptPolicy] = await Promise.all([
    readOpenings(record, utxos, context, { tipHeight, tipMedianTime }),
    loadInscriptionDetails(
      utxos.flatMap((utxo) => utxo.inscriptions),
      previous,
      ord,
    ),
    bumpCoins(record, utxos, context, { tipHeight, tipMedianTime }),
    miniscriptPolicyOf(record),
  ])
  const ownAddresses = new Set(walletAddressList.map((walletAddress) => walletAddress.address))

  await accept()

  const activitySource: ActivitySource = {
    histories,
    ownAddresses,
    bumps: { sent: accountState.sent, ...bumps },
  }
  const { activity, more } = buildActivity(histories, ownAddresses, tipHeight, activitySource.bumps)
  const snapshot: WalletSnapshot = {
    walletId: record.id,
    network: networkName,
    syncedAt: Date.now(),
    tipHeight,
    tipMedianTime,
    balances: computeBalances(utxos, context),
    utxos: snapshotUtxos(utxos, context, openings.openings, bumps.feeCoins),
    inscriptions: snapshotInscriptions(
      utxos,
      context,
      details,
      ord,
      canFramePreviews(networkName, endpoints.ordUrl),
    ),
    activity,
    moreActivity: more,
    refresh: openings.refresh,
    collections: null,
    miniscriptPolicy,
  }

  return {
    used,
    result: {
      walletId: record.id,
      network: networkName,
      endpointGeneration: endpointGeneration(),
      syncedAt: snapshot.syncedAt,
      tipHeight,
      tipMedianTime,
      addresses,
      used,
      pastRecipients: pastRecipients([...listed.values()], ownAddresses),
      utxos,
      snapshot,
      activitySource,
    },
  }
}

async function miniscriptPolicyOf(record: WalletRecord): Promise<MiniscriptPolicySummary | null> {
  if (record.kind !== 'miniscript') return null

  return policySummaryOf(record, await analyzeDescriptor(record.descriptor, record.network))
}

async function readCoins(
  record: WalletRecord,
  networkName: WalletNetwork,
  state: WalletState,
  clients: ChainClients,
  discovered?: DiscoveredUsedIndexes,
): Promise<CoinRead> {
  const { network, endpoints, esplora, ord } = clients
  const storedAccount = accountStateFor(state, record.id, networkName)
  const accountState = discovered ? withDiscoveredUsed(storedAccount, discovered) : storedAccount
  const accountKey = accountStateKey(record.id, networkName)
  const [cache, addresses] = await Promise.all([
    historyCache(`${accountKey} ${endpoints.esploraUrl}`),
    walletAddresses(record, network),
  ])
  const storedUsed = storedUsedIndexes(accountState)
  // Change addresses a broadcast of the wallet's own took are read alongside the ones known used,
  // so the sync after a send finds its change on the first pass instead of after the scan.
  const awaitedChange =
    addresses.layout === 'lanes'
      ? awaitedChangeIndexes(accountState).map((index) => ({
          index,
          walletAddress: addresses.payment('change', index),
        }))
      : []
  const knownAddresses = [
    ...usedWalletAddresses(addresses, storedUsed),
    ...awaitedChange.map(({ walletAddress }) => walletAddress),
  ]
  const observed = discovered
    ? new AddressScanObservations(discovered.observed)
    : routineObservations(
        accountKey,
        network,
        addresses,
        storedUsed,
        accountState.reservedChangeIndex,
        cache.histories.values(),
      )
  const readStartedAt = performance.now()
  const [scan, earlyRead] = await Promise.all([
    discoverUsedIndexes(addresses, accountState, esplora, observed).then((found) => ({
      used: found,
      endedAt: performance.now(),
    })),
    loadHistories(cache, knownAddresses, esplora),
  ])
  const { used } = scan
  const walletAddressList = usedWalletAddresses(addresses, used)
  const disputed = observed ? earlyRead.filter((history) => !observed.agreesWith(history)) : []
  for (const history of disputed) cache.histories.delete(history.walletAddress.address)
  const paidEarly = new Set(
    earlyRead
      .filter(({ stats }) => transactionCountOf(stats) > 0)
      .map(({ walletAddress }) => walletAddress.address),
  )
  const readUsed = {
    ...storedUsed,
    change: [
      ...storedUsed.change,
      ...awaitedChange
        .filter(({ walletAddress }) => paidEarly.has(walletAddress.address))
        .map(({ index }) => index),
    ],
  }
  // The addresses already known used are read while the scan runs, and a sync shows that read
  // unless the scan makes it wrong or old. A scan that found an address the read didn't show used
  // saw the chain after the read did: a coin the read lists may since be spent into the new
  // address, and both would count. A scan that ended long after the read began leaves it older
  // than the sync's end says: an address answers as it stood when asked, however long another
  // takes to. Every address is read after the scan then.
  const readBesideScan =
    foundNewlyUsed(readUsed, used) ||
    disputed.length > 0 ||
    scan.endedAt - readStartedAt > scanLagMilliseconds
      ? await loadHistories(cache, walletAddressList, esplora)
      : earlyRead
  const scope = { walletId: record.id, network: networkName }
  // What a read counts: its coins in the wallet's order, less those a send of the wallet's own
  // spent, which the server may still list.
  const countedIn = async (read: AddressHistory[]) => {
    const readByAddress = new Map(read.map((history) => [history.walletAddress.address, history]))
    const histories = walletAddressList.map(
      (walletAddress) => readByAddress.get(walletAddress.address) as AddressHistory,
    )

    const allOutpoints = new Set<string>()

    for (const { utxos } of histories) {
      for (const utxo of utxos) allOutpoints.add(outpointOf(utxo))
    }

    const pending = await releaseReplacedSpends(
      scope,
      allOutpoints,
      async (txid) => (await esplora.transaction(txid)) !== null,
    )
    const unspent: UnspentCoin[] = []
    const coins: EsploraUtxo[] = []

    for (const { walletAddress, utxos } of histories) {
      for (const utxo of utxos) {
        if (pending.has(outpointOf(utxo))) continue

        unspent.push({ utxo, walletAddress })
        coins.push(utxo)
      }
    }

    const listed = listedTransactionMap(histories)
    const spent = await countedSpentCoins(
      histories,
      coins,
      esplora,
      listed,
      observed?.spentOutpoints,
    )

    return { histories, listed, unspent, spent, rivals: rivalTransactions(histories, listed) }
  }
  const besideScan = await countedIn(readBesideScan)
  // Each address is read at its own moment, so a coin that moved between two of them meanwhile can
  // be listed where it was and paid where it went, and a payment replaced meanwhile can be listed
  // as it was and as it is now. The addresses are read once more then, anew where a read listed
  // what the reads disagree on, and a read that still counts a spent coin fails the sync, so no
  // coin counts twice. Two transactions that spend the same coin and are both listed by reads
  // made anew are the server's own answer: it can list a replaced one a moment longer.
  const rereadAnew = async () => {
    forgetReads(cache, besideScan.histories, besideScan.spent, besideScan.rivals)

    return countedIn(await loadHistories(cache, walletAddressList, esplora))
  }
  const counted =
    besideScan.spent.size > 0 || besideScan.rivals.size > 0 ? await rereadAnew() : besideScan
  // Rivals the first read listed too were read anew. Others came to light with the second read,
  // and one of each pair may be a last read that was reused, so they fail the sync as well.
  const settled =
    counted.spent.size === 0 && [...counted.rivals].every((txid) => besideScan.rivals.has(txid))

  if (!settled) throw new Error(movedCoinsMessage)
  if (observed) {
    // An address's own history can reveal a payment to another checked address after its bulk page.
    counted.listed.forEach(observed.observe)
    const found = await observed.usedIndexes()
    if (counted.histories.some((history) => !observed.agreesWith(history))) {
      throw new Error(movedCoinsMessage)
    }
    if (foundNewlyUsed(used, found)) {
      return readCoins(record, networkName, state, clients, { ...found, observed })
    }
  }

  const { histories, listed, unspent } = counted

  // The tip is read after the histories, so no block they list is above it. Keeping the reads that
  // session storage lacks overlaps with the tip and ord requests.
  const [tip, answers, lockStarts] = await Promise.all([
    esplora.tip(networkName),
    readCoinAssets(
      ord,
      unspent.map(({ utxo }) => utxo),
    ),
    coinLockStarts(
      record,
      unspent.map(({ utxo }) => utxo),
      esplora,
    ),
    saveReads(cache),
  ])

  const coinbases = new Set<string>()

  for (const transaction of listed.values()) {
    if (transaction.isCoinbase) coinbases.add(transaction.txid)
  }
  const utxos = unspent.map(({ utxo, walletAddress }, position) =>
    walletCoin(
      utxo,
      walletAddress,
      answers[position] as CoinAssets,
      {
        confirmations: coinConfirmations(utxo, tip.height, coinbases.has(utxo.txid)),
        lockStartTime: utxo.blockHash === null ? null : (lockStarts.get(utxo.blockHash) ?? null),
      },
      network,
    ),
  )

  return {
    addresses,
    used,
    histories,
    listed,
    walletAddressList,
    ...chainTipOf(tip),
    utxos,
    // Counting the coins changes their reads, which are kept again, so a service worker Chrome
    // starts anew checks no coin a sync counted.
    accept: async () => {
      const checkedGaps = observed?.checkedGaps(
        accountKey,
        addresses,
        used,
        accountState.reservedChangeIndex,
      )
      acceptCoins(cache, histories, checkedGaps)
      await saveReads(cache)
    },
  }
}

async function coinLockStarts(
  record: WalletRecord,
  coins: EsploraUtxo[],
  esplora: EsploraClient,
): Promise<Map<string, number>> {
  if (!(await readsLockStarts(record))) return new Map()

  return lockStartTimes(
    esplora,
    coins.flatMap((coin) => (coin.blockHash === null ? [] : [coin.blockHash])),
  )
}

// What bumps can spend, along a path the seed completes alone and open now: the plain coins that
// pay a fee, and the coins a child may take back where such coins pay for it. The portal bumps only
// its own proposals, so a seed that completes no path alone has none.
async function bumpCoins(
  record: WalletRecord,
  utxos: readonly WalletUtxo[],
  context: ProtectionContext,
  tip: ChainTip,
): Promise<{ feeCoins: ReadonlySet<string>; childCoins: ReadonlySet<string> }> {
  const feeCoins = new Set<string>()
  const childCoins = new Set<string>()

  for (const coins of await soloSpends(record, utxos)) {
    const open = coins.filter((coin) => isUnlocked(coin, tip))
    const payers = open.filter((coin) => isPlainCoin(coin, context))

    if (payers.length === 0) continue

    for (const coin of payers) feeCoins.add(outpointOf(coin))

    for (const coin of open) {
      if (canPayForParent(coin) && !context.lockedOutpoints.has(outpointOf(coin))) {
        childCoins.add(outpointOf(coin))
      }
    }
  }

  return { feeCoins, childCoins }
}

// The wallet's coins as each path the seed completes alone spends them, or as they are.
async function soloSpends(
  record: WalletRecord,
  utxos: readonly WalletUtxo[],
): Promise<WalletUtxo[][]> {
  if (record.kind !== 'miniscript') return [[...utxos]]

  const analysis = await analyzeDescriptor(record.descriptor, record.network)

  return soloPathIndexes(record, analysis).map((pathIndex) => {
    const path = analysis.paths[pathIndex]

    if (!path) throw new Error(`No spend path ${pathIndex}`)

    return utxos.map((utxo) => coinOnPath(utxo, { pathIndex, path }))
  })
}

// Only a wallet with a path that counts time since its coins confirmed reads when each lock began.
async function readsLockStarts(record: WalletRecord): Promise<boolean> {
  if (record.kind !== 'miniscript') return false

  return needsLockStartTimes(await analyzeDescriptor(record.descriptor, record.network))
}

function withDiscoveredUsed(
  accountState: AccountState,
  discovered: DiscoveredUsedIndexes,
): AccountState {
  return {
    ...accountState,
    usedReceiveIndexes: unionIndexes(accountState.usedReceiveIndexes, discovered.receive),
    usedChangeIndexes: unionIndexes(accountState.usedChangeIndexes, discovered.change),
    usedOrdinalsIndexes: unionIndexes(accountState.usedOrdinalsIndexes, discovered.ordinals),
  }
}

// A request without a status never got an answer: the network failed or it timed out.
export function syncError(error: unknown, endpoints: ChainEndpoints): unknown {
  if (error instanceof TooManyUtxosError) return new Error(tooManyCoinsMessage)
  if (!(error instanceof ChainRequestError)) return error

  const answered = error.status !== undefined

  if (error.url.startsWith(endpoints.ordUrl)) {
    return new ChainError(`${answered ? ordFailedMessage : ordUnreachableMessage} ${error.message}`)
  }

  return new ChainError(
    `${answered ? esploraFailedMessage : esploraUnreachableMessage} ${error.message}`,
  )
}
