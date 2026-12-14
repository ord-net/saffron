import {
  type EsploraClient,
  mapWithConcurrency,
  requestConcurrency,
  type TrackChainRead,
  transactionHexes,
} from '@saffron/chain'
import {
  addPreviousTransactions,
  attachPreviousTransactions,
  checkedFundingBase64,
  checkPreviousTransaction,
  inputsByPreviousTransaction,
  needsPreviousTransaction,
  needsPreviousTransactionToBuild,
  outpointOf,
  stripTransactionWitnesses,
  type TransactionPlan,
  type VerifiedPreviousOutput,
  type WalletUtxo,
} from '@saffron/core'
import type { WalletNetwork } from '../../shared/wallet-types'
import type { WalletRecord } from '../state/wallet-state'
import { boundedTexts } from './bounded-texts'
import { type ChainClients, chainClients } from './chain-clients'
import { onEndpointsChanged } from './endpoints'
import { onLock } from './session'

// A funding transaction's output as a read checked it against its txid, and whether that
// transaction is a coinbase when the read decoded it whole.
export type CheckedOutput = VerifiedPreviousOutput & { coinbase?: boolean }

// Counting the outpoint and hex script bounds both the number of entries and their variable data.
const maximumCachedCharacters = 100_000
const verifiedOutputs = new Map<string, CheckedOutput>()
let cachedCharacters = 0
let cacheGeneration = 0

// A funding transaction in a block reads the same whenever it is asked for, and each read is
// checked against its txid, so a send's plan keeps the ones it read, up to this many characters of
// hex, and shares a read under way: Send reads them ahead of Review (`readAheadSend`). An
// unconfirmed coin's is read each time, as the mempool may have dropped it since.
const maximumKeptCharacters = 2_000_000
const keptTransactions = boundedTexts(maximumKeptCharacters)
const transactionReads = new Map<string, Promise<string>>()

function clearReads(): void {
  cacheGeneration += 1
  verifiedOutputs.clear()
  cachedCharacters = 0
  keptTransactions.clear()
  transactionReads.clear()
}

onLock(clearReads)
onEndpointsChanged(clearReads)

export function verifiedOutputsGeneration(): number {
  return cacheGeneration
}

export function cachedTransactionOutputs(
  inputs: readonly { outpoint: string; vout: number }[],
): ReadonlyMap<number, CheckedOutput> | undefined {
  const outputs = new Map<number, CheckedOutput>()

  for (const { outpoint, vout } of inputs) {
    const output = verifiedOutputs.get(outpoint)
    if (!output) return undefined
    outputs.set(vout, output)
  }

  return outputs
}

export function rememberTransactionOutput(
  point: string,
  output: CheckedOutput,
  startedGeneration: number,
): void {
  if (startedGeneration !== cacheGeneration) return

  const known = verifiedOutputs.get(point)

  if (known) {
    if (known.coinbase === undefined && output.coinbase !== undefined) {
      verifiedOutputs.set(point, { ...known, coinbase: output.coinbase })
    }

    return
  }

  const characters = point.length + output.scriptPubKey.length
  if (characters > maximumCachedCharacters) return

  for (const [oldPoint, oldOutput] of verifiedOutputs) {
    if (cachedCharacters + characters <= maximumCachedCharacters) break
    verifiedOutputs.delete(oldPoint)
    cachedCharacters -= oldPoint.length + oldOutput.scriptPubKey.length
  }
  verifiedOutputs.set(point, output)
  cachedCharacters += characters
}

// Fetched before coin selection, since a plan can't be built without them.
export async function withLegacyPreviousTransactions(
  utxos: WalletUtxo[],
  network: WalletNetwork,
): Promise<WalletUtxo[]> {
  return withPreviousTransactionsWhere(utxos, network, needsPreviousTransactionToBuild)
}

async function withPreviousTransactionsWhere(
  utxos: WalletUtxo[],
  network: WalletNetwork,
  needs: (utxo: WalletUtxo) => boolean,
): Promise<WalletUtxo[]> {
  const missing = utxos.filter((utxo) => needs(utxo) && !utxo.previousTransactionHex)

  return addPreviousTransactions(utxos, await fetchPreviousTransactions(missing, network))
}

// Whether a plan reads a coin's funding transaction: a key's coin that isn't Taproot.
export function planReadsPreviousTransaction(utxo: WalletUtxo): boolean {
  return utxo.spend.kind === 'key' && needsPreviousTransaction(utxo)
}

// Fetched only for the inputs coin selection picked, not for every spendable coin. A script coin's
// stay out of the plan: its signer reads and checks each once (checkPlanPreviousTransactions).
export async function withPreviousTransactions(
  plan: TransactionPlan,
  network: WalletNetwork,
  kind: WalletRecord['kind'],
): Promise<TransactionPlan> {
  const missing = missingPlanPreviousTransactions(plan)

  if (missing.length === 0) return plan

  const parents = await fetchPreviousTransactions(missing, network)

  if (kind === 'ledger') return attachPreviousTransactions(plan, parents)

  return { ...plan, fundingBase64: checkedFundingBase64(plan.inputs, parents) }
}

// Populates `keptTransactions` for the inputs coin selection picked without rebuilding the PSBT.
export async function warmPreviousTransactions(
  plan: TransactionPlan,
  network: WalletNetwork,
): Promise<void> {
  const missing = missingPlanPreviousTransactions(plan)

  if (missing.length === 0) return

  await fetchPreviousTransactions(missing, network)
}

function missingPlanPreviousTransactions(plan: TransactionPlan): WalletUtxo[] {
  return plan.inputs.filter(
    (utxo) => planReadsPreviousTransaction(utxo) && !utxo.previousTransactionHex,
  )
}

// The amount check alone, for a plan whose PSBT stays with Saffron's own signing: each funding
// transaction is read and decoded once, not copied into every input.
export async function checkPlanPreviousTransactions(
  plan: TransactionPlan,
  network: WalletNetwork,
): Promise<void> {
  await checkCoinPreviousTransactions(plan.inputs, network)
}

export async function checkCoinPreviousTransactions(
  coins: readonly WalletUtxo[],
  network: WalletNetwork,
): Promise<void> {
  await verifyAndFetchCoinPreviousTransactions(coins, network, () => false)
}

// Fetches funding transactions once across all PSBTs in a site request: attaches raw hexes where
// building or a Ledger requires them, and checks every coin that needs its funding output verified.
export async function prepareSiteCoinPreviousTransactions(
  coins: readonly WalletUtxo[],
  network: WalletNetwork,
  attachAll: boolean,
  trackRead?: TrackChainRead,
  sharedClients?: Promise<ChainClients>,
): Promise<Map<string, string>> {
  return verifyAndFetchCoinPreviousTransactions(
    coins,
    network,
    attachAll ? needsPreviousTransaction : needsPreviousTransactionToBuild,
    trackRead,
    sharedClients,
  )
}

async function verifyAndFetchCoinPreviousTransactions(
  coins: readonly WalletUtxo[],
  network: WalletNetwork,
  needsHex: (utxo: WalletUtxo) => boolean,
  trackRead?: TrackChainRead,
  sharedClients?: Promise<ChainClients>,
): Promise<Map<string, string>> {
  const groups = inputsByPreviousTransaction(coins)
  const attachments = new Map<string, string>()
  const startedGeneration = cacheGeneration
  let clients = sharedClients

  async function fetchParent(txid: string, needsAttachment: boolean) {
    clients ??= chainClients(network, trackRead)
    const { esplora } = await clients
    return needsAttachment
      ? esplora.verifiedTransaction(txid)
      : esplora.decodedTransaction(txid).then((transaction) => ({ transaction, raw: undefined }))
  }

  await mapWithConcurrency([...groups], requestConcurrency, async ([txid, inputs]) => {
    const coins = inputs.map(({ utxo }) => utxo)
    const attached = coins.find((coin) => coin.previousTransactionHex)?.previousTransactionHex
    const unconfirmed = coins.some((coin) => coin.confirmations === 0)
    const needsAttachment = coins.some((coin) => needsHex(coin) && !coin.previousTransactionHex)
    const missing = coins.some((coin) => !verifiedOutputs.has(outpointOf(coin)))
    const kept =
      !attached && !unconfirmed && (needsAttachment || missing)
        ? keptTransactions.get(txid)
        : undefined
    const knownHex = attached ?? kept
    const fetched =
      !knownHex && (needsAttachment || unconfirmed || missing)
        ? await fetchParent(txid, needsAttachment)
        : undefined
    const parent = knownHex ?? fetched?.transaction

    // Always check a supplied or fetched parent against its txid, even when its outputs were cached.
    const checked = checkPreviousTransaction(inputs, parent, parent ? undefined : verifiedOutputs)
    for (const [point, output] of checked)
      rememberTransactionOutput(point, output, startedGeneration)
    const raw = knownHex ?? fetched?.raw
    if (needsAttachment && raw !== undefined) attachments.set(txid, raw)
  })

  return attachments
}

async function fetchPreviousTransactions(
  utxos: WalletUtxo[],
  network: WalletNetwork,
): Promise<Map<string, string>> {
  if (utxos.length === 0) return new Map()

  const startedGeneration = cacheGeneration
  const { esplora } = await chainClients(network)
  const unconfirmed = new Set(
    utxos.filter((utxo) => utxo.confirmations === 0).map((utxo) => utxo.txid),
  )

  return transactionHexes(
    {
      transactionHex: (txid) =>
        unconfirmed.has(txid)
          ? esplora.transactionHex(txid).then(stripTransactionWitnesses)
          : keptTransactionHex(txid, esplora, startedGeneration),
    },
    utxos.map((utxo) => utxo.txid),
  )
}

function keptTransactionHex(
  txid: string,
  esplora: EsploraClient,
  startedGeneration: number,
): Promise<string> {
  const kept = keptTransactions.get(txid)

  if (kept !== undefined) return Promise.resolve(kept)

  const underWay = transactionReads.get(txid)

  if (underWay) return underWay

  const read = esplora
    .transactionHex(txid)
    .then((raw) => {
      const stripped = stripTransactionWitnesses(raw)
      // A read that began before a lock or a change of servers is not kept after it.
      if (startedGeneration === cacheGeneration) keptTransactions.keep(txid, stripped)

      return stripped
    })
    .finally(() => {
      if (transactionReads.get(txid) === read) transactionReads.delete(txid)
    })

  if (startedGeneration === cacheGeneration) transactionReads.set(txid, read)

  return read
}
