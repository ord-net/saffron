import {
  addressOrNull,
  buildBitcoinSend,
  buildInscriptionSend,
  feeRateRange,
  inscriptionSendMessages,
  inscriptionSendProblem,
  isValidFeeRate,
  maximumSend,
  networks,
  outpointOf,
  type TransactionPlan,
  type WalletUtxo,
} from '@saffron/core'
import { refreshPathIndexes } from '@saffron/miniscript'
import { inscriptionGoneMessage } from '../../shared/missing-inscription'
import type { BumpPreview, CoinPicks, WalletNetwork } from '../../shared/wallet-types'
import { loadWalletState } from '../state/state-store'
import { accountStateFor, nextChangeIndex, type WalletRecord } from '../state/wallet-state'
import { assertPickedFlow, buildFromPicks, pickedCoins } from './coin-picks'
import { preferCleanCoins } from './coin-preference'
import { analyzeDescriptor } from './miniscript-analysis'
import {
  warmPreviousTransactions,
  withLegacyPreviousTransactions,
  withPreviousTransactions,
} from './previous-transactions'
import {
  choosePath,
  currentCoins,
  filterSpendable,
  type PathChoice,
  requireSecrets,
  spendableCoins,
} from './spend-paths'
import { type SyncResult, syncedWallet } from './sync'

// The sends Saffron builds itself, from a sync, before anything is stored: Send's, Refresh's and
// a site's.

export type PlanToReview = {
  plan: TransactionPlan
  changeIndex: number | null
  // Its change pays where the send it replaces paid its own, so it takes no index.
  keepsChange: boolean
  returnIndex: number | null // the fresh change a child takes its coin back to, before changeIndex
  choice: PathChoice | null
  preimages: string[]
  picked: boolean
  paysFor: string | null // the unconfirmed transaction whose fee this pays too
  bump: BumpPreview | null
  // Coins it may spend though the user locked them: those they confirmed, and those the send a bump
  // replaces already spends.
  confirmedOutpoints: string[]
}

export type ChangeTarget = { address: string; index: number | null }

// A path's secrets, checked before anything is built; or null for a site's send, whose window
// asks for them, and approving checks them (sendForSite).
type SecretsToReview = string[] | null

export const notRefreshPathMessage = "This path can't refresh coins."

const satsPattern = /^\d+$/

export async function planBitcoinSend(
  sync: SyncResult,
  options: {
    recipient: string
    amount: string
    feeRate: number
    pathIndex: number | null
    preimages: SecretsToReview
    coins: CoinPicks | null // null lets coin selection choose
  },
  warmOnly = false,
): Promise<PlanToReview> {
  assertFeeRate(options.feeRate)

  const record = await syncedWallet(sync)
  const choice = await choosePath(record, options.pathIndex)

  if (options.preimages) requireSecrets(choice, options.preimages)

  const change = await changeTarget(sync)
  const amount = parseAmount(options.amount)
  const build = (candidates: WalletUtxo[], keptInputs: WalletUtxo[] = []) =>
    buildBitcoinSend({
      spendable: candidates,
      keptInputs,
      recipient: options.recipient,
      amount,
      feeRate: options.feeRate,
      changeAddress: change.address,
      network: networks[sync.network],
    })
  const plan = options.coins
    ? await planFromPicks(sync, options.feeRate, choice, options.coins, (picked) =>
        build([], picked),
      )
    : await automaticPlan(sync, options.feeRate, choice, amount, build)
  const ready = await preparePlanTransactions(plan, sync.network, record.kind, warmOnly)

  return {
    plan: ready,
    changeIndex: changeIndexOf(plan, change),
    choice,
    preimages: options.preimages ?? [],
    picked: options.coins !== null,
    keepsChange: false,
    returnIndex: null,
    paysFor: null,
    bump: null,
    confirmedOutpoints: options.coins?.confirmed ?? [],
  }
}

async function automaticPlan(
  sync: SyncResult,
  feeRate: number,
  choice: PathChoice | null,
  amount: bigint | 'max',
  build: (candidates: WalletUtxo[]) => TransactionPlan,
): Promise<TransactionPlan> {
  const spendable = await withLegacyPreviousTransactions(
    await spendableCoins(sync, feeRate, choice),
    sync.network,
  )

  return amount === 'max' ? build(spendable) : preferCleanCoins(spendable, build)
}

// What Max sends at a fee rate, for the form to show before Review: every coin planBitcoinSend
// would spend, less the fee, or null while the recipient is no address. It reads nothing beyond
// the sync and keeps nothing, and Review builds the send itself.
export async function maximumBitcoinSend(
  sync: SyncResult,
  options: {
    recipient: string
    feeRate: number
    pathIndex: number | null
    coins: CoinPicks | null
  },
): Promise<bigint | null> {
  assertFeeRate(options.feeRate)

  const recipient = addressOrNull(options.recipient, networks[sync.network])

  if (!recipient) return null

  const choice = await choosePath(await syncedWallet(sync), options.pathIndex)

  if (!options.coins) {
    const coins = await spendableCoins(sync, options.feeRate, choice)

    return maximumSend(coins, recipient, options.feeRate).output.value
  }

  const { coins, lockedOutpoints } = await pickedCoins(sync, options.feeRate, choice, options.coins)
  const { output } = maximumSend(coins, recipient, options.feeRate)

  assertPickedFlow(coins, [output], lockedOutpoints)

  return output.value
}

// The send spends exactly the picked coins.
async function planFromPicks(
  sync: SyncResult,
  feeRate: number,
  choice: PathChoice | null,
  picks: CoinPicks,
  build: (picked: WalletUtxo[]) => TransactionPlan,
): Promise<TransactionPlan> {
  const { coins, lockedOutpoints } = await pickedCoins(sync, feeRate, choice, picks)
  const picked = await withLegacyPreviousTransactions(coins, sync.network)

  return buildFromPicks(() => build(picked), lockedOutpoints)
}

// Everything Send can spend along the path, back to the wallet's next change address: no wallet
// shows a change address to payers, so nobody else pays it. The index is held like change.
export async function planRefresh(
  sync: SyncResult,
  options: { feeRate: number; pathIndex: number },
): Promise<PlanToReview> {
  assertFeeRate(options.feeRate)

  const record = await syncedWallet(sync)
  const choice = await choosePath(record, options.pathIndex)

  if (record.kind !== 'miniscript')
    throw new Error('Only miniscript wallets have timelocks to refresh.')

  const analysis = await analyzeDescriptor(record.descriptor, record.network)

  if (!refreshPathIndexes(analysis, sync).includes(options.pathIndex)) {
    throw new Error(notRefreshPathMessage)
  }

  const change = await changeTarget(sync)

  const plan = buildBitcoinSend({
    spendable: await withLegacyPreviousTransactions(
      await spendableCoins(sync, options.feeRate, choice),
      sync.network,
    ),
    recipient: change.address,
    amount: 'max',
    feeRate: options.feeRate,
    changeAddress: change.address,
    network: networks[sync.network],
  })

  return {
    plan,
    changeIndex: change.index,
    choice,
    preimages: [],
    picked: false,
    keepsChange: false,
    returnIndex: null,
    paysFor: null,
    bump: null,
    confirmedOutpoints: [],
  }
}

// The user asking to send an inscription confirms its coin, even one they locked. A site asking
// doesn't, so a coin the user locked stays out of a site's send.
export async function planInscriptionSend(
  sync: SyncResult,
  options: {
    inscriptionId: string
    recipient: string
    feeRate: number
    pathIndex: number | null
    preimages: SecretsToReview
  },
  askedBy: 'user' | 'site',
  warmOnly = false,
): Promise<PlanToReview> {
  assertFeeRate(options.feeRate)

  const record = await syncedWallet(sync)
  const choice = await choosePath(record, options.pathIndex)

  if (options.preimages) requireSecrets(choice, options.preimages)

  const current = await currentCoins(sync, choice)
  const { utxos, context } = current
  const inscriptionUtxo = utxos.find((utxo) => utxo.inscriptions.includes(options.inscriptionId))

  if (!inscriptionUtxo) throw new Error(inscriptionGoneMessage)

  const confirmedOutpoints = askedBy === 'user' ? [outpointOf(inscriptionUtxo)] : []
  const problem = inscriptionSendProblem(inscriptionUtxo, {
    ...context,
    confirmedOutpoints: new Set(confirmedOutpoints),
  })

  if (problem) throw new Error(inscriptionSendMessages[problem])

  const change = await changeTarget(sync)
  const [inscriptionInput, ...spendable] = await withLegacyPreviousTransactions(
    [inscriptionUtxo, ...filterSpendable(current, options.feeRate)],
    sync.network,
  )
  const plan = preferCleanCoins(spendable, (candidates) =>
    buildInscriptionSend({
      inscriptionUtxo: inscriptionInput ?? inscriptionUtxo,
      spendable: candidates,
      recipient: options.recipient,
      feeRate: options.feeRate,
      changeAddress: change.address,
      network: networks[sync.network],
    }),
  )
  const ready = await preparePlanTransactions(plan, sync.network, record.kind, warmOnly)

  return {
    plan: ready,
    changeIndex: changeIndexOf(plan, change),
    choice,
    preimages: options.preimages ?? [],
    picked: false,
    keepsChange: false,
    returnIndex: null,
    paysFor: null,
    bump: null,
    confirmedOutpoints,
  }
}

// The next free change address, or the one after an index a plan already takes.
export async function changeTarget(
  sync: SyncResult,
  after: number | null = null,
): Promise<ChangeTarget> {
  if (sync.addresses.layout === 'single-address') {
    return { address: sync.addresses.ordinals(0).address, index: null }
  }

  const index = nextChangeIndex(
    accountStateFor(await loadWalletState(), sync.walletId, sync.network),
    after,
  )

  return { address: sync.addresses.payment('change', index).address, index }
}

export function changeIndexOf(plan: TransactionPlan, change: ChangeTarget): number | null {
  return plan.outputs.some((output) => output.kind === 'change') ? change.index : null
}

function parseAmount(amount: string): bigint | 'max' {
  if (amount === 'max') return 'max'
  if (!satsPattern.test(amount)) throw new Error('Enter an amount in SATS')

  return BigInt(amount)
}

export function assertFeeRate(feeRate: number): void {
  if (isValidFeeRate(feeRate)) return

  throw new Error(feeRateRange)
}

async function preparePlanTransactions(
  plan: TransactionPlan,
  network: WalletNetwork,
  kind: WalletRecord['kind'],
  warmOnly: boolean,
): Promise<TransactionPlan> {
  if (!warmOnly) return withPreviousTransactions(plan, network, kind)

  await warmPreviousTransactions(plan, network)

  return plan
}
