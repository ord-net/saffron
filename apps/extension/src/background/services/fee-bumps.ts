import {
  buildCancel,
  buildChild,
  buildConsolidation,
  buildSpeedUp,
  canPayForParent,
  childChangeMessage,
  feeRateOf,
  isPlainCoin,
  isUnlocked,
  networks,
  outpointOf,
  type ProtectionContext,
  packageOf,
  paidBy,
  type ReplacedSend,
  type ReplacementOptions,
  type TransactionPlan,
  transactionOutputs,
  type WalletUtxo,
} from '@saffron/core'
import type { BumpRequest, ConsolidationRequest } from '../../shared/wallet-types'
import { loadWalletState } from '../state/state-store'
import { accountStateFor, type SentTransaction } from '../state/wallet-state'
import { usedWalletAddresses } from './address-discovery'
import { chosenOrdinalsAddress } from './ordinals-addresses'
import { withLegacyPreviousTransactions, withPreviousTransactions } from './previous-transactions'
import {
  assertFeeRate,
  type ChangeTarget,
  changeIndexOf,
  changeTarget,
  type PlanToReview,
} from './send-plans'
import { canCancel } from './snapshot'
import {
  choosePath,
  coinOnPath,
  currentCoins,
  filterSpendable,
  type PathChoice,
  requireSecrets,
} from './spend-paths'
import {
  outpointsOf,
  readStuckTransaction,
  requireConfirmedInputs,
  requireNoDescendants,
  unconfirmedParent,
} from './stuck-transactions'
import { readReplacedCoins, type SyncResult, syncedWallet } from './sync'

export const notOwnSendMessage = 'Saffron speeds up and cancels only the sends it built.'
export const replacedMessage = 'Another send replaced this one. Bump that send instead.'
export const pathMissesCoinMessage = "This spend path can't spend every coin this needs."
export const nothingToSpendMessage = 'This transaction pays this wallet no coin it can spend.'
export const nothingToCancelMessage =
  'This send pays only this wallet, so there is nothing to cancel. Speed it up instead.'
export const lockedCoinMessage =
  "A coin this pays you is locked, and the lock wouldn't follow it into the new transaction. Unlock it in Coins first."

export async function planSpeedUp(sync: SyncResult, request: BumpRequest): Promise<PlanToReview> {
  return planReplacement(sync, request, 'speed-up', buildSpeedUp)
}

// A cancel sends coins that may carry inscriptions to the primary ordinals address, the one place
// every wallet layout keeps them.
export async function planCancel(sync: SyncResult, request: BumpRequest): Promise<PlanToReview> {
  const ordinals = await chosenOrdinalsAddress(await syncedWallet(sync), sync.network)

  return planReplacement(sync, request, 'cancel', (options) =>
    buildCancel({ ...options, ordinalsAddress: ordinals.address }),
  )
}

async function planReplacement(
  sync: SyncResult,
  request: BumpRequest,
  kind: 'speed-up' | 'cancel',
  build: (options: ReplacementOptions) => TransactionPlan,
): Promise<PlanToReview> {
  assertFeeRate(request.feeRate)

  const record = await syncedWallet(sync)
  const choice = await choosePath(record, request.pathIndex)

  requireSecrets(choice, request.preimages)

  const sent = await ownSend(sync, request.txid)
  const stuck = await readStuckTransaction(sync.network, request.txid)
  const outputs = transactionOutputs(stuck.hex, networks[sync.network])
  const ownAddresses = new Set(
    usedWalletAddresses(sync.addresses, sync.used).map(({ address }) => address),
  )

  if (kind === 'cancel' && !canCancel(sent, outputs, (address) => ownAddresses.has(address))) {
    throw new Error(nothingToCancelMessage)
  }

  // The coins it spends are read meanwhile, and one whose outputs are spent says so first.
  const replacedCoins = readReplacedCoins(record, sync.network, sync, stuck)

  replacedCoins.catch(() => undefined)

  await requireNoDescendants(sync.network, stuck)

  const replaced = await replacedCoins
  const inputs = replaced.map((coin) => coinOnPath(coin, choice))

  requirePathCovers(choice, inputs, sync)

  const kept = kind === 'speed-up' ? keptChange(sync, sent, outputs) : null
  const [parent, current, change] = await Promise.all([
    unconfirmedParent(sync.network, inputs),
    currentCoins(sync, choice),
    kept ?? changeTarget(sync),
  ])
  const { context } = current

  requireUnlocked(outpointsOf(stuck), context)

  const [replacedInputs, candidates] = await Promise.all([
    withLegacyPreviousTransactions(inputs, sync.network),
    withLegacyPreviousTransactions(filterSpendable(current, request.feeRate), sync.network),
  ])
  const replacedSend: ReplacedSend = {
    inputs: replacedInputs,
    outputs,
    virtualSize: stuck.virtualSize,
    parent: parent?.paid ?? null,
    change: sent.change,
  }
  const plan = build({
    replaced: replacedSend,
    candidates,
    feeRate: request.feeRate,
    changeAddress: change.address,
    context,
    network: networks[sync.network],
  })
  const stuckPaid = paidBy(replacedSend)

  return {
    plan: await withPreviousTransactions(plan, sync.network, record.kind),
    changeIndex: changeIndexOf(plan, change),
    choice,
    preimages: request.preimages,
    picked: false,
    keepsChange: kept !== null,
    returnIndex: null,
    paysFor: parent?.txid ?? null,
    bump: {
      kind,
      txid: request.txid,
      stuckFeeRate: feeRateOf(parent ? packageOf(parent.paid, stuckPaid) : stuckPaid),
      packageFeeRate: parent ? feeRateOf(packageOf(parent.paid, plan)) : null,
    },
    // The send it replaces spends these already, so a lock on one is older than that send.
    confirmedOutpoints: inputs.map(outpointOf),
  }
}

// A child spends the wallet's first output of a transaction waiting in the mempool that isn't
// change and isn't locked, so the two pay the rate together. The coin goes back whole
// (`buildChild` in core), to fresh change when it came to a payment address (`childTargets`).
export async function planChild(sync: SyncResult, request: BumpRequest): Promise<PlanToReview> {
  assertFeeRate(request.feeRate)

  const record = await syncedWallet(sync)
  const choice = await choosePath(record, request.pathIndex)

  requireSecrets(choice, request.preimages)

  const stuck = await readStuckTransaction(sync.network, request.txid)

  await requireConfirmedInputs(sync.network, stuck)

  const [current, next] = await Promise.all([currentCoins(sync, choice), changeTarget(sync)])
  const { utxos, context } = current
  const paid = utxos
    .filter((utxo) => utxo.txid === request.txid)
    .sort((first, second) => first.vout - second.vout)
  const payable = paid.filter(canPayForParent)
  const coin = payable.find((utxo) => !context.lockedOutpoints.has(outpointOf(utxo))) ?? payable[0]

  if (!coin) throw new Error(paid.length > 0 ? childChangeMessage : nothingToSpendMessage)

  requireUnlocked([outpointOf(coin)], context)
  requirePathCovers(choice, [coin], sync)

  const targets = await childTargets(sync, coin, next)
  const [child, candidates] = await Promise.all([
    withLegacyPreviousTransactions([coin], sync.network),
    withLegacyPreviousTransactions(filterSpendable(current, request.feeRate), sync.network),
  ])
  const plan = buildChild({
    coin: child[0] ?? coin,
    parent: stuck.paid,
    returnAddress: targets.coin.address,
    candidates,
    feeRate: request.feeRate,
    changeAddress: targets.change.address,
    context,
    network: networks[sync.network],
  })

  return {
    plan: await withPreviousTransactions(plan, sync.network, record.kind),
    changeIndex: changeIndexOf(plan, targets.change),
    keepsChange: false,
    returnIndex: targets.coin.index,
    choice,
    preimages: request.preimages,
    picked: false,
    paysFor: request.txid,
    bump: {
      kind: 'child',
      txid: request.txid,
      stuckFeeRate: feeRateOf(stuck.paid),
      packageFeeRate: feeRateOf(packageOf(stuck.paid, plan)),
    },
    confirmedOutpoints: [],
  }
}

// Every plain coin Send can spend along the path, at this rate, combined into one. A Ledger sees
// the one output as change.
export async function planConsolidation(
  sync: SyncResult,
  request: ConsolidationRequest,
): Promise<PlanToReview> {
  assertFeeRate(request.feeRate)

  const record = await syncedWallet(sync)
  const choice = await choosePath(record, request.pathIndex)

  requireSecrets(choice, request.preimages)

  const [current, change] = await Promise.all([currentCoins(sync, choice), changeTarget(sync)])
  const { context } = current
  const coins = filterSpendable(current, request.feeRate).filter((coin) =>
    isPlainCoin(coin, context),
  )
  const plan = buildConsolidation({
    coins: await withLegacyPreviousTransactions(coins, sync.network),
    feeRate: request.feeRate,
    changeAddress: change.address,
    context,
    network: networks[sync.network],
  })

  return {
    plan: await withPreviousTransactions(plan, sync.network, record.kind),
    changeIndex: changeIndexOf(plan, change),
    choice,
    preimages: request.preimages,
    picked: false,
    keepsChange: false,
    returnIndex: null,
    paysFor: null,
    bump: { kind: 'consolidate' },
    confirmedOutpoints: [],
  }
}

// Where the send a speed up replaces paid its change, once a sync found that address used. Only one
// of the two confirms, so the address is still paid once, and bumping a send again and again takes
// no change index after its first.
function keptChange(
  sync: SyncResult,
  sent: SentTransaction,
  outputs: readonly { address: string }[],
): ChangeTarget | null {
  const paid = sent.change === null ? undefined : outputs[sent.change]

  if (!paid) return null

  const index = sync.used.change.find(
    (used) => sync.addresses.payment('change', used).address === paid.address,
  )

  return index === undefined ? null : { address: paid.address, index }
}

async function ownSend(sync: SyncResult, txid: string): Promise<SentTransaction> {
  const account = accountStateFor(await loadWalletState(), sync.walletId, sync.network)
  const sent = account.sent.find((entry) => entry.txid === txid)

  if (!sent) throw new Error(notOwnSendMessage)
  if (sent.replaced) throw new Error(replacedMessage)

  return sent
}

// Where a child takes its coin back, and where its change goes. A payment address is paid once,
// so a coin that came to one goes to fresh change and the change to the next; a coin on an
// ordinals address, or on a single-address wallet's one address, goes back to the address it is on.
async function childTargets(
  sync: SyncResult,
  coin: WalletUtxo,
  next: ChangeTarget,
): Promise<{ coin: ChangeTarget; change: ChangeTarget }> {
  if (coin.role !== 'receive' || next.index === null) {
    return { coin: { address: coin.address, index: null }, change: next }
  }

  return { coin: next, change: await changeTarget(sync, next.index) }
}

// A lock names an outpoint, which a bump moves: a replacement takes over every output, and a child
// spends its coin.
function requireUnlocked(outpoints: readonly string[], context: ProtectionContext): void {
  if (outpoints.some((outpoint) => context.lockedOutpoints.has(outpoint))) {
    throw new Error(lockedCoinMessage)
  }
}

// A replacement spends every coin along one path, which must be open for each.
function requirePathCovers(
  choice: PathChoice | null,
  coins: readonly WalletUtxo[],
  sync: SyncResult,
): void {
  if (!choice) return
  if (coins.every((coin) => isUnlocked(coin, sync))) return

  throw new Error(pathMissesCoinMessage)
}
