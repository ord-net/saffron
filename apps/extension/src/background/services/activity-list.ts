import {
  ChainError,
  type EsploraTransaction,
  historyPageSize,
  mapWithConcurrency,
  requestConcurrency,
} from '@saffron/chain'
import type { ActivityList, WalletNetwork } from '../../shared/wallet-types'
import type { AddressHistory } from './address-history'
import { onEndpointsChanged } from './endpoints'
import { onLock, watchForLock } from './session'
import {
  type ActivityReach,
  activityReach,
  buildActivity,
  completeFrom,
  type LoadedHistory,
  listsWhole,
} from './snapshot'
import {
  lastSyncResult,
  otherWalletMessage,
  protectedReadGuard,
  readChainPage,
  syncedWallet,
} from './sync'
import { onWalletRemoved, requireActiveWallet } from './wallets'

// The pages of an address's history in blocks read after a sync's read of it. They go on from that
// read's last transaction, so they are kept by the read's own list, and go when the read does, as
// at a lock. `sinceInBlocks` names the transactions a page listed that the read lists as
// unconfirmed, which stay as the read has them. `last` is the transaction the next page is asked
// after, and `ended` says a page came back short, so the history is whole.
type OlderPages = {
  transactions: EsploraTransaction[]
  sinceInBlocks: ReadonlySet<string> // txids
  last: string | null
  ended: boolean
}

let olderPages = new WeakMap<readonly EsploraTransaction[], OlderPages>()

export const repeatedHistoryMessage =
  "The Esplora server listed a transaction twice in an address's history."

export const shortHistoryMessage =
  'The Esplora server listed fewer transactions of an address than it counts there.'

let reading: Promise<unknown> = Promise.resolve()
// The reads the last list was built from, whose pages a sync's new reads may go on with.
let lastListed: readonly AddressHistory[] = []

onLock(forgetListedReads)
onWalletRemoved(forgetListedReads)
onEndpointsChanged(forgetListedReads)

function forgetListedReads(): void {
  lastListed = []
  olderPages = new WeakMap()
}

// The wallet's newest `count` transactions, read as far back as that takes: Activity's first page
// is the sync's, and each Load more asks for a page more. One call reads at a time, so two never
// read the same page of an address, and each lists the wallet that was active when it was asked.
export async function listActivity(count: number): Promise<ActivityList> {
  if (!Number.isSafeInteger(count) || count < 1) throw new Error('count must be a whole number')

  const { id } = await requireActiveWallet()
  const listed = reading.then(() => readActivity(count, id))

  reading = listed.catch(() => undefined)

  return listed
}

// A sync's reads list each address's newest transactions, so the wallet's history has no gaps only
// down to the highest block one of them stops at (`completeFrom`). The addresses that stop there
// are read a page further, until the list holds `count` or every address is read whole.
async function readActivity(count: number, walletId: string): Promise<ActivityList> {
  const requireCurrent = protectedReadGuard(watchForLock())
  const sync = await lastSyncResult()

  if (sync.walletId !== walletId) throw new Error(otherWalletMessage)

  await syncedWallet(sync)

  const { histories, ownAddresses, bumps } = sync.activitySource

  requireCurrent()
  takeOverOlderPages(histories)

  for (;;) {
    const reads = histories.map(withOlderPages)
    const reach = activityReach(reads.map(({ read }) => read))
    const behind = reach.transactions.length >= count ? [] : readsBehind(reads, reach)

    if (behind.length === 0) {
      return buildActivity(
        reads.map(({ read }) => read),
        ownAddresses,
        sync.tipHeight,
        bumps,
        count,
      )
    }

    await mapWithConcurrency(behind, requestConcurrency, ({ history, read }) =>
      readOlderPage(sync.network, history, read, requireCurrent),
    )
    requireCurrent()
  }
}

// A sync reads an address again while one of its transactions waits, and that read lists the same
// transactions in blocks as the one before unless another arrived. So a new read that ends at the
// transaction the last one ended at goes on with its pages. A read that lists none in a block has
// pages from the chain's newest, which a later one can't go on from, and pages that left out a
// transaction their read listed as unconfirmed would lack it under a read that lists it no more.
function takeOverOlderPages(histories: readonly AddressHistory[]): void {
  if (histories === lastListed) return

  const before = new Map(lastListed.map((history) => [history.walletAddress.address, history]))

  for (const history of histories) {
    const earlier = before.get(history.walletAddress.address)
    const pages = earlier ? olderPages.get(earlier.transactions) : undefined

    if (!earlier || !pages || olderPages.has(history.transactions)) continue

    if (pages.sinceInBlocks.size === 0 && endAlike(earlier, history)) {
      olderPages.set(history.transactions, pages)
    }
  }

  lastListed = histories
}

function endAlike(first: AddressHistory, second: AddressHistory): boolean {
  const last = lastInBlock(first)
  const other = lastInBlock(second)

  return last !== undefined && last.txid === other?.txid && last.blockHash === other.blockHash
}

function lastInBlock({ transactions }: AddressHistory): EsploraTransaction | undefined {
  return transactions.findLast(({ blockHash }) => blockHash !== null)
}

type ExtendedRead = { history: AddressHistory; read: LoadedHistory }

function withOlderPages(history: AddressHistory): ExtendedRead {
  const older = olderPages.get(history.transactions)

  if (!older) return { history, read: history }

  return {
    history,
    read: {
      stats: history.stats,
      transactions: [...history.transactions, ...older.transactions],
      ended: older.ended,
    },
  }
}

// The reads that keep the list from reaching further back: those that stop at the block the list
// stops above, and those that list none of their address's transactions in blocks, which set no
// such block and are read from the chain's newest.
function readsBehind(reads: readonly ExtendedRead[], reach: ActivityReach): ExtendedRead[] {
  return reads.filter(
    ({ read }) =>
      !listsWhole(read) && (completeFrom(read) === reach.floor || completeFrom(read) === 0),
  )
}

// The next page goes on from the last one's end, or from the last transaction in a block that the
// sync's read lists. A read that lists none is read from the chain's newest, where a transaction
// it lists as unconfirmed may be by now: that one stays as the read has it. Any other transaction
// listed twice is an answer to something else, and so is a history that ends with fewer
// transactions than the address's stats count in blocks: the pages start over.
async function readOlderPage(
  network: WalletNetwork,
  history: AddressHistory,
  read: LoadedHistory,
  requireCurrent: () => void,
): Promise<void> {
  const older = olderPages.get(history.transactions)
  const last = older ? older.last : (lastInBlock(history)?.txid ?? null)
  const page = await readChainPage(network, history.walletAddress.address, last)
  requireCurrent()
  const listed = new Map(read.transactions.map((transaction) => [transaction.txid, transaction]))
  const sinceInBlocks = new Set(older?.sinceInBlocks)
  const transactions = [...(older?.transactions ?? [])]

  for (const transaction of page) {
    const known = listed.get(transaction.txid)

    if (known?.blockHash === null && !sinceInBlocks.has(transaction.txid)) {
      sinceInBlocks.add(transaction.txid)
      continue
    }

    if (known) {
      olderPages.delete(history.transactions)

      throw new ChainError(repeatedHistoryMessage)
    }

    listed.set(transaction.txid, transaction)
    transactions.push(transaction)
  }

  const ended = page.length < historyPageSize

  if (ended && endsShort(history, transactions.length + sinceInBlocks.size)) {
    olderPages.delete(history.transactions)

    throw new ChainError(shortHistoryMessage)
  }

  olderPages.set(history.transactions, {
    transactions,
    sinceInBlocks,
    last: page.at(-1)?.txid ?? last,
    ended,
  })
}

// Whether a history read to its end lists fewer transactions in blocks than the address's stats
// count there: the ones the sync's read lists in a block, and each one its pages listed, which
// the chain's route lists from blocks alone. So one that the read lists as unconfirmed and a page
// lists in a block counts, as for the moment after a block when electrs holds it as both.
function endsShort(history: AddressHistory, listedByPages: number): boolean {
  const listedByRead = history.transactions.filter(({ blockHash }) => blockHash !== null).length

  return listedByRead + listedByPages < history.stats.confirmed.transactionCount
}
