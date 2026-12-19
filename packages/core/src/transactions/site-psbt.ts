import { hex } from '@scure/base'
import { Script, SigHash, Transaction } from '@scure/btc-signer'
import { RawPSBTV2 } from '@scure/btc-signer/psbt.js'
import { getPrevOut } from '@scure/btc-signer/transaction.js'
import { type OutputType, parseAddress } from '../addresses/parse'
import { addressOfScript, type BareScript, bareScriptOf } from '../addresses/script-address'
import type { BitcoinNetwork } from '../networks'
import {
  carriesInscriptions,
  inscriptionCoinProblem,
  inscriptionSendMessages,
  isPending,
  type SpendContext,
  spendProblem,
} from '../utxos/protection'
import {
  coinLookup,
  outpointOf,
  type ScriptType,
  type WalletCoins,
  type WalletUtxo,
} from '../utxos/types'
import { type CoinAssets, maximumInscriptionsPerCoin } from '../utxos/wallet-coin'
import { transactionTimelockWarnings } from './market-warnings'
import { createInputUpdateCache, type InputUpdateCache, inputUpdate } from './psbt'
import {
  AssetAtRiskError,
  type AssetRisk,
  assetRiskMessage,
  assetRiskWords,
  reviewSatFlow,
  type SatFlowInput,
} from './sat-flow'
import {
  defaultSighash,
  partialSignatureEntries,
  type SignatureCommitment,
  sighashCommitment,
  sighashOutputScope,
  signsAllInputs,
} from './sighash'
import { highFeeWarning, leastVirtualSize, minimumFeeRate } from './size'
import type { OwnAddress } from './transaction-check'
import { hasFinalScript } from './transaction-id'

// A site's PSBT, which Saffron signs only after its own review (signPsbt in provider-spec.md).
// Saffron signs coins from its latest wallet read and writes their signing fields itself.
// Inputs the signature commits to are verified even when the wallet signed them earlier.

export type ToSignInput = {
  index: number
  address?: string
  publicKey?: string // 33-byte compressed, or x-only for Taproot
  sighashTypes?: readonly number[] // allowed for this input
}

export type SigningInput = {
  index: number
  coin: WalletUtxo
  sighashType: number
  commitment: SignatureCommitment
}

type ParentOutputs = readonly { amount: bigint; script: Uint8Array }[]

export type SitePsbt = {
  psbt: Uint8Array
  requiresPreviousOutputs: boolean
  signsTaproot: boolean
  suppliedParents: ReadonlyMap<string, ParentOutputs>
  txid: string // of the unsigned transaction
  commitment: SignatureCommitment
  signing: SigningInput[]
  otherInputs: {
    index: number
    outpoint: string
    hasPreviousOutput: boolean
    finalized: boolean
    coin: WalletUtxo | null
  }[] // every input Saffron doesn't sign
}

// The coin of an input Saffron doesn't sign as Saffron read it: from its funding transaction, which
// hashes to its txid, and its inscriptions from ord, null while ord hasn't indexed it.
export type PreviousOutput = Pick<CoinAssets, 'hasRunes'> & {
  value: bigint
  scriptPubKey: string
  inscriptions: string[] | null
  inscriptionCount?: number // a batch parent may retain only the first few names
  walletInscriptions?: string[] // known wallet IDs carried through a co-signer's batch output
  traceComplete?: boolean // false when a batch parent's inscriptions can't all be traced into it
  unpublished?: boolean
  unconfirmed?: boolean // Esplora verified the transaction in its mempool
}

export type ReviewedInput = {
  index: number
  outpoint: string
  value: bigint | null // unknown for another's coin under a listing, which doesn't commit to it
  address: string | null
  own: boolean
  signs: boolean
  inscriptions: string[] | null
  inscriptionCount: number
}

export type ReviewedOutput = {
  index: number
  address: string | null
  script: BareScript | null // of an output with no address
  value: bigint
  own: OwnAddress['role'] | null
  inscriptions: string[] // that land here whole, from the inputs Saffron could read: the first few
  inscriptionCount: number // all of them, listed or not
}

export type PsbtListing = {
  input: number
  outpoint: string
  value: bigint
  inscriptions: string[]
  inscriptionCount: number
  payment: { output: number; address: string | null; value: bigint; own: OwnAddress['role'] | null }
}

// The inscriptions on a wallet input in the proposal, including coins signed earlier.
export type SpentInscriptions = {
  input: number
  proposedOutput?: number // where the proposed inputs put this unsigned wallet coin
  inscriptions: string[]
  inscriptionCount: number
}

export type SitePsbtReview = {
  txid: string
  commitment: SignatureCommitment
  inputs: ReviewedInput[]
  outputs: ReviewedOutput[]
  walletInscriptionsByOutput?: Map<number, string[]>
  listings: PsbtListing[]
  fee: bigint | null
  feeRate: number | null // for a whole signature, erring high
  leaving: bigint | null // what Saffron's coins lose to others; negative when the wallet gains
  atRiskInscriptions: SpentInscriptions[] // wallet carriers that split, may be lost or have an unknown destination
  leavingInscriptions: SpentInscriptions[] // the wallet's own that go to someone else
  // the wallet's own that stay in it, but that the inputs Saffron doesn't sign can give children
  possibleParents: SpentInscriptions[]
  // the wallet's own that go to one of its payment addresses, where a payment can spend them
  unprotectedInscriptions: SpentInscriptions[]
  ownNotices: string[] // signing risks, including risks to the user's coins
  dangerNotices: string[] // high-severity subset of ownNotices that requires explicit acknowledgement
  otherNotices: string[] // about the coins of the other inputs: one for each kind at most
}

export const nothingToSignMessage = 'Nothing in this PSBT is for Saffron to sign.'

// Another's P2SH coin may hold any script, so it counts as a bare input, as unknown types do.
const keyScriptTypes: Partial<Record<OutputType, ScriptType>> = {
  p2tr: 'p2tr',
  p2wpkh: 'p2wpkh',
  p2pkh: 'p2pkh',
}

export function readPsbt(psbt: Uint8Array): Transaction {
  try {
    return Transaction.fromPSBT(psbt, {
      allowUnknownVersion: true,
      allowUnknownOutputs: true,
      allowMissingTxModifiable: false,
      unknown: 'ignore',
    })
  } catch (error) {
    throw new Error(`This PSBT can't be read: ${error instanceof Error ? error.message : error}`)
  }
}

const decodedTransactions = new WeakMap<SitePsbt['suppliedParents'], Transaction>()

// Match the requested inputs to wallet coins and determine the scope of each signature.
export function readSitePsbt({
  psbt,
  toSign,
  coins,
  transaction = readPsbt(psbt),
}: {
  psbt: Uint8Array
  toSign: readonly ToSignInput[] | null
  coins: WalletCoins
  transaction?: Transaction // the PSBT, when the caller has read it already
}): SitePsbt {
  const coinAt = coinLookup(coins)
  const suppliedParents = new Map<string, ParentOutputs>()
  decodedTransactions.set(suppliedParents, transaction)
  const inputs = range(transaction.inputsLength).map((index) => {
    const input = transaction.getInput(index)

    if (!input.txid || input.index === undefined) throw new Error(`Input ${index} has no coin`)

    const txid = hex.encode(input.txid)
    // fromPSBT verifies a nonWitnessUtxo's txid, output index and any matching witnessUtxo.
    if (input.nonWitnessUtxo && !suppliedParents.has(txid))
      suppliedParents.set(txid, input.nonWitnessUtxo.outputs)
    const outpoint = `${txid}:${input.index}`

    const hasPreviousOutput = Boolean(input.witnessUtxo || input.nonWitnessUtxo)
    return {
      index,
      outpoint,
      coin: coinAt(outpoint) ?? null,
      hasPreviousOutput,
      finalized: hasFinalScript(input),
    }
  })

  if (new Set(inputs.map(({ outpoint }) => outpoint)).size !== inputs.length) {
    throw new Error('This PSBT spends a coin twice')
  }

  const asked = toSign ?? inputs.filter(({ coin }) => coin).map(({ index }) => ({ index }))

  if (new Set(asked.map(({ index }) => index)).size !== asked.length) {
    throw new Error('toSignInputs names an input twice')
  }

  const signing = asked.map((request) => signingInput(transaction, inputs, request))

  const first = signing[0]
  if (!first) throw new Error(nothingToSignMessage)

  const signed = new Set(signing.map(({ index }) => index))

  return {
    psbt,
    txid: transaction.id,
    commitment: signing.every((input) => input.commitment === first.commitment)
      ? first.commitment
      : 'partial',
    requiresPreviousOutputs: signing.some(({ sighashType }) => signsAllInputs(sighashType)),
    signsTaproot: signing.some(({ coin }) => isTaproot(coin)),
    suppliedParents,
    signing,
    otherInputs: inputs.filter(({ index }) => !signed.has(index)),
  }
}

function signingInput(
  transaction: Transaction,
  inputs: { index: number; outpoint: string; coin: WalletUtxo | null }[],
  request: ToSignInput,
): SigningInput {
  const entry = inputs[request.index]

  if (!entry) throw new Error(`toSignInputs names input ${request.index}, which this PSBT lacks`)

  const { coin, index, outpoint } = entry

  if (!coin) throw new Error(`Input ${index} (${outpoint}) isn't a coin of this wallet`)
  if (coin.spend.kind !== 'key') throw new Error(`Input ${index} is a miniscript coin`)
  if (request.address !== undefined && request.address !== coin.address) {
    throw new Error(`Input ${index} isn't at ${request.address}`)
  }
  if (request.publicKey !== undefined && !isCoinKey(request.publicKey, coin.spend.publicKey)) {
    throw new Error(`Input ${index} isn't signed by ${request.publicKey}`)
  }

  const taproot = isTaproot(coin)
  const sighashType = transaction.getInput(index).sighashType ?? defaultSighash(taproot)

  if (request.sighashTypes && !request.sighashTypes.includes(sighashType)) {
    throw new Error(
      `Input ${index} asks for sighash ${sighashType}, which toSignInputs doesn't allow`,
    )
  }

  const commitment = sighashCommitment(sighashType, taproot)

  if (commitment !== 'whole' && commitment !== 'listing' && commitment !== 'partial')
    throw new Error(commitment)
  if (sighashOutputScope(sighashType) === 'single' && index >= transaction.outputsLength) {
    throw new Error(
      `Input ${index} asks for SINGLE, but the PSBT has no output ${index} to pay for it`,
    )
  }

  return { index, coin, sighashType, commitment }
}

function isCoinKey(given: string, coinKey: string): boolean {
  return given === coinKey || given === coinKey.slice(2)
}

export type SitePsbtCheck = {
  forBroadcast?: boolean
  previousOutputs: ReadonlyMap<string, PreviousOutput> // of the inputs it doesn't sign, for whole
  context: SpendContext
  network: BitcoinNetwork
  ownAddress: (address: string) => OwnAddress | null
  otherWalletName: (address: string) => string | null // of the user's other wallet it belongs to
}

function lockedInputMessage(index: number): string {
  return `Input ${index} is locked. Unlock it in Coins to sign.`
}

// Reject known user locks on a parsed PSBT before any funding or indexer reads start.
export function assertUnlockedSiteInputs(
  site: Pick<SitePsbt, 'signing' | 'otherInputs' | 'requiresPreviousOutputs'>,
  lockedOutpoints: ReadonlySet<string>,
): void {
  let lowest: number | undefined
  for (const { index, coin } of site.signing) {
    if (lockedOutpoints.has(outpointOf(coin)) && (lowest === undefined || index < lowest)) {
      lowest = index
    }
  }
  if (site.requiresPreviousOutputs) {
    for (const { index, outpoint } of site.otherInputs) {
      if (lockedOutpoints.has(outpoint) && (lowest === undefined || index < lowest)) {
        lowest = index
      }
    }
  }
  if (lowest !== undefined) throw new Error(lockedInputMessage(lowest))
}

// What the window shows. A listing signature is reviewed alone: it lets anyone take the coin by
// paying the output at its index, whatever else the PSBT holds. A whole signature fixes the
// transaction, so its fee, its sat-flow and where every inscription lands are known.
export function reviewSitePsbt(site: SitePsbt, check: SitePsbtCheck): SitePsbtReview {
  const transaction = decodedTransactions.get(site.suppliedParents) ?? readPsbt(site.psbt)
  const signed = new Map(site.signing.map((entry) => [entry.index, entry]))
  const otherCoins = new Map(site.otherInputs.map(({ index, coin }) => [index, coin]))
  const spendContext = {
    ...check.context,
    pickedOutpoints: new Set(site.signing.map(({ coin }) => outpointOf(coin))),
  }

  const policyNotices: string[] = []
  const dangerNotices: string[] = []
  function policyWarning(message: string) {
    if (check.forBroadcast) throw new Error(message)
    policyNotices.push(message)
  }
  function dangerWarning(message: string) {
    if (check.forBroadcast) throw new Error(message)
    policyNotices.push(message)
    dangerNotices.push(message)
  }
  if (site.otherInputs.some(({ outpoint }) => check.previousOutputs.get(outpoint)?.unpublished)) {
    policyWarning(
      'A funding transaction is not on the network yet. Its inscriptions are unknown and it must be published before this transaction can confirm.',
    )
  }
  const inputs = range(transaction.inputsLength).map((index): ReviewedInput => {
    const input = transaction.getInput(index)
    const outpoint = `${hex.encode(input.txid ?? new Uint8Array())}:${input.index}`
    const coin = signed.get(index)?.coin ?? null
    if ((coin || site.requiresPreviousOutputs) && check.context.lockedOutpoints.has(outpoint))
      throw new Error(lockedInputMessage(index))
    if (coin) spendWarnings(index, coin, spendContext).forEach(policyWarning)
    const previous = coin ?? check.previousOutputs.get(outpoint)

    if (!previous && site.requiresPreviousOutputs)
      throw new Error(`Saffron couldn't read the coin of input ${index}`)
    if (!previous && site.signsTaproot) assertCarriesCoin(index, input)
    if (previous) assertClaimedOutput(index, input.witnessUtxo, previous)

    const otherCoin = otherCoins.get(index)
    const address = previous
      ? addressOfScript(hex.decode(previous.scriptPubKey), check.network)
      : (otherCoin?.address ?? null)
    const inscriptions = previous
      ? previous.inscriptions
      : otherCoin?.indexed
        ? otherCoin.inscriptions
        : null
    const own = Boolean(coin || otherCoin || (address && check.ownAddress(address)))

    if (!coin && own) {
      const message = `Input ${index} spends a coin of this wallet that Saffron isn't signing. A previous signature could spend it here.`
      if (site.requiresPreviousOutputs) policyWarning(message)
      else policyNotices.push(`${message} The requested signatures allow this input to change.`)
    }

    return {
      index,
      outpoint,
      value: previous?.value ?? otherCoin?.value ?? null,
      address,
      own,
      signs: signed.has(index),
      inscriptions,
      inscriptionCount:
        previous?.inscriptionCount ??
        (previous ? inscriptions?.length : otherCoin?.inscriptionCount) ??
        0,
    }
  })
  const scripts = range(transaction.outputsLength).map(
    (index) => transaction.getOutput(index).script ?? new Uint8Array(),
  )
  const outputs = scripts.map((script, index): ReviewedOutput => {
    const address = addressOfScript(script, check.network)

    return {
      index,
      address,
      script: address === null ? bareScriptOf(script) : null,
      value: transaction.getOutput(index).amount ?? 0n,
      own: address ? (check.ownAddress(address)?.role ?? null) : null,
      inscriptions: [],
      inscriptionCount: 0,
    }
  })

  const outputTotal = sum(outputs.map(({ value }) => value))
  const listings = site.signing
    .filter(({ commitment }) => commitment === 'listing')
    .map(({ index, coin }) => listingOf(index, coin, outputs, dangerWarning))
  const listingWarnings = listings.flatMap(listingNotices)
  dangerNotices.push(...listingWarnings)
  if (site.commitment === 'partial') {
    for (const { notice, danger } of partialSignatureEntries(site.signing)) {
      policyNotices.push(notice)
      if (danger) dangerNotices.push(notice)
    }
    for (const { index, coin, sighashType, commitment } of site.signing) {
      if (sighashType === SigHash.ALL_ANYONECANPAY && coin.value > outputTotal) {
        const minimumFee = coin.value - outputTotal
        policyNotices.push(
          `Any transaction using the signature for input ${index} pays at least ${minimumFee.toLocaleString('en-US')} SATS in fees.`,
        )
      }
      if (coin.inscriptionCount === 0 || commitment === 'whole') continue
      const assets =
        coin.inscriptionCount === 1
          ? 'your inscription'
          : `your ${coin.inscriptionCount} inscriptions`
      policyNotices.push(
        `A transaction using the signature for input ${index} can move ${assets} to a different destination.`,
      )
    }
  }
  const committedIndexes = site.requiresPreviousOutputs
    ? undefined
    : site.signing.map(({ index }) => index)
  policyNotices.push(
    ...transactionTimelockWarnings(
      transaction,
      'This transaction',
      committedIndexes,
      check.context,
    ),
  )
  const inputTotal = sum(inputs.map(({ value }) => value ?? 0n))
  const proposedFee = inputs.some(({ value }) => value === null) ? null : inputTotal - outputTotal
  if (proposedFee !== null && proposedFee < 0n) {
    // Each signature can be used separately. ANYONECANPAY leaves room for more funding.
    for (const { index, sighashType } of site.signing) {
      if (!signsAllInputs(sighashType)) continue
      const scope = sighashOutputScope(sighashType)
      const paired = outputs[index]
      if (scope === 'all' || (scope === 'single' && paired && paired.value > inputTotal))
        throw new Error('The outputs spend more than the inputs hold')
    }
    if (site.commitment === 'partial')
      policyWarning(
        'The proposed outputs spend more than the inputs hold. The transaction needs to change before it can be mined.',
      )
  }
  if (site.commitment === 'listing') {
    return {
      txid: site.txid,
      commitment: site.commitment,
      inputs,
      outputs,
      listings,
      fee: null,
      feeRate: null,
      leaving: null,
      atRiskInscriptions: inputs
        .filter((input) => input.own && !input.signs && input.inscriptionCount > 0)
        .map(spentInscriptions),
      leavingInscriptions: [],
      possibleParents: [],
      unprotectedInscriptions: [],
      ownNotices: [...policyNotices, ...listingWarnings],
      dangerNotices,
      otherNotices: [],
    }
  }

  const fee = proposedFee !== null && proposedFee >= 0n ? proposedFee : null
  const feeRate = fee === null ? null : feeRateOf(fee, inputs, signed, scripts, check.network)

  const feeWarning = feeRate === null ? null : highFeeWarning(feeRate)
  if (feeWarning) dangerWarning(feeWarning)

  const landings = landInscriptions(
    inputs,
    outputs,
    check.previousOutputs,
    site.commitment,
    check.forBroadcast === true,
    policyNotices,
    dangerNotices,
  )
  const leaving =
    fee === null
      ? null
      : sum(inputs.filter(({ own }) => own).map(({ value }) => value ?? 0n)) -
        sum(outputs.filter(({ own }) => own !== null).map(({ value }) => value))

  return {
    txid: site.txid,
    commitment: site.commitment,
    inputs,
    outputs,
    listings,
    fee,
    feeRate,
    leaving,
    walletInscriptionsByOutput: landings.walletInscriptionsByOutput,
    atRiskInscriptions: landings.atRiskInscriptions,
    leavingInscriptions: landings.leavingInscriptions,
    possibleParents: landings.possibleParents,
    unprotectedInscriptions: landings.unprotectedInscriptions,
    ownNotices: [
      ...policyNotices,
      ...listingWarnings,
      ...otherWalletNotices(inputs, check.otherWalletName),
      ...landings.leavingInscriptions.map(leavingInscriptionMessage),
      ...landings.unprotectedInscriptions.map(unprotectedInscriptionMessage),
      ...landings.possibleParents.map(possibleParentMessage),
      ...landings.mergedNotices,
    ],
    dangerNotices,
    otherNotices: landings.otherNotices,
  }
}

// A listing another of the user's wallets signed holds the same way, but refusing would tell the
// site which coins are the user's, so the window warns instead: once for each wallet, since a site
// chooses how many inputs there are.
function otherWalletNotices(
  inputs: ReviewedInput[],
  otherWalletName: SitePsbtCheck['otherWalletName'],
): string[] {
  const held = inputs.flatMap(({ index, address, signs }) => {
    const name = address && !signs ? otherWalletName(address) : null

    return name === null ? [] : [{ index, name }]
  })
  const names = [...new Set(held.map(({ name }) => name))]

  return names.map((name) => {
    const indexes = held.filter((input) => input.name === name).map(({ index }) => index)
    const [only] = indexes

    if (only !== undefined && indexes.length === 1) {
      return `Input ${only} is a coin of ${name}, not signed here; this would complete any listing ${name} signed for it`
    }

    return `${indexes.length.toLocaleString('en-US')} inputs are coins of ${name}, not signed here; this would complete any listing ${name} signed for them`
  })
}

function spendWarnings(index: number, coin: WalletUtxo, context: SpendContext): string[] {
  if (carriesInscriptions(coin)) {
    const problem = inscriptionCoinProblem(coin, context)
    return problem ? [`Input ${index}: ${inscriptionSendMessages[problem]}`] : []
  }

  const problem = spendProblem(coin, context, minimumFeeRate)
  const warnings: string[] = []

  if (problem === 'protected')
    warnings.push(`Input ${index} spends a coin from your protected address.`)
  else if (problem && problem !== 'pending')
    warnings.push(`Input ${index} is a coin Send wouldn't spend (${problem})`)
  if (isPending(coin))
    warnings.push(
      `Input ${index} is pending confirmation or indexing by ord. Its inscriptions may not be shown.`,
    )
  return warnings
}

function assertClaimedOutput(
  index: number,
  claimed: { script: Uint8Array; amount: bigint } | undefined,
  read: { value: bigint; scriptPubKey: string },
): void {
  if (!claimed) return
  if (claimed.amount === read.value && hex.encode(claimed.script) === read.scriptPubKey) return

  throw new Error(`Input ${index} claims a coin other than the one its transaction pays`)
}

// btc-signer reads every input's coin for a Taproot signature, whatever its sighash.
function assertCarriesCoin(index: number, input: ReturnType<Transaction['getInput']>): void {
  try {
    getPrevOut(input)
  } catch {
    throw new Error(
      `Input ${index} doesn't carry the coin it spends (witnessUtxo), which a Taproot signature needs`,
    )
  }
}

function listingOf(
  index: number,
  coin: WalletUtxo,
  outputs: ReviewedOutput[],
  policyWarning: (message: string) => void,
): PsbtListing {
  const output = outputs[index]

  if (!output)
    throw new Error(`Input ${index} is listed, but the PSBT has no output ${index} to pay for it`)
  if (!output.address) {
    const payout = output.script?.data
      ? 'burns the payout with OP_RETURN. You receive 0 SATS from this output.'
      : 'has no address.'
    policyWarning(
      `Input ${index} is listed for output ${index}, which ${payout} Its script is ${output.script?.hex}.`,
    )
  }

  return {
    input: index,
    outpoint: outpointOf(coin),
    value: coin.value,
    inscriptions: coin.inscriptions,
    inscriptionCount: coin.inscriptionCount,
    payment: { output: index, address: output.address, value: output.value, own: output.own },
  }
}

// A listing paying someone else gives the coin away, and one paying less than the coin holds
// leaves the rest to whoever completes it.
function listingNotices({ input, value, payment }: PsbtListing): string[] {
  return [
    ...(payment.address && payment.own === null
      ? [`The payment for input ${input} goes to someone else`]
      : []),
    ...(payment.value < value
      ? [
          `The payment for input ${input} is less than its coin holds; whoever buys it gets the rest`,
        ]
      : []),
  ]
}

type InscriptionInput = Pick<
  ReviewedInput,
  'index' | 'outpoint' | 'value' | 'own' | 'inscriptions' | 'inscriptionCount'
>

function spentInscriptions(input: InscriptionInput): SpentInscriptions {
  return {
    input: input.index,
    inscriptions: input.inscriptions?.slice(0, maximumInscriptionsPerCoin) ?? [],
    inscriptionCount: input.inscriptionCount,
  }
}

type WalletInscriptionDestination = { spent: SpentInscriptions } & (
  | { output: null; message: string }
  | { output: number; kind: 'external' | 'payment' | 'protected'; message: string | null }
)

// Both site reviews trace only up to the first unknown input value. A known wallet carrier
// after it can still be named, even though its destination cannot.
export function reviewInscriptionDestinations(
  inputs: InscriptionInput[],
  outputs: Pick<ReviewedOutput, 'value' | 'address' | 'own'>[],
  protectsPaymentAddresses = false,
) {
  const flow: SatFlowInput[] = []
  for (const input of inputs) {
    if (input.value === null) break
    flow.push({
      outpoint: input.outpoint,
      value: input.value,
      inscriptions: input.inscriptions ?? [],
      protected: input.own,
    })
  }
  const { ranges, risks } = reviewSatFlow(flow, outputs)
  const wholeOutputs = ranges.map((parts) =>
    parts.length === 1 ? (parts[0]?.outputIndex ?? null) : null,
  )
  const blocking = risks.filter(({ severity }) => severity === 'block')
  const wallet: WalletInscriptionDestination[] = []
  for (const risk of blocking) {
    const input = inputs[risk.inputIndex]
    if (input)
      wallet.push({
        spent: spentInscriptions(input),
        output: null,
        message: assetRiskMessage(risk),
      })
  }
  for (const input of inputs) {
    if (!input.own || !input.inscriptionCount) continue
    if (input.index >= flow.length) {
      wallet.push({
        spent: spentInscriptions(input),
        output: null,
        message: `Input ${input.index} carries wallet inscriptions whose proposed destination Saffron couldn't trace.`,
      })
      continue
    }
    const index = wholeOutputs[input.index]
    if (index == null) continue
    const output = outputs[index]
    if (!output?.address) continue
    const spent = spentInscriptions(input)
    if (output.own === null) {
      wallet.push({
        spent,
        output: index,
        kind: 'external',
        message: leavingInscriptionMessage(spent),
      })
    } else if (output.own !== 'ordinals' && !protectsPaymentAddresses) {
      wallet.push({
        spent,
        output: index,
        kind: 'payment',
        message: unprotectedInscriptionMessage(spent),
      })
    } else {
      wallet.push({ spent, output: index, kind: 'protected', message: null })
    }
  }
  return {
    wholeOutputs,
    wallet,
    blocking,
    otherRisks: risks.filter(({ severity }) => severity === 'warn'),
  }
}

// A wallet inscription at risk gets a signing warning and blocks broadcasting. One that lands
// outside the wallet is named apart from its output: a site orders the inputs, and an output
// lists only the first inscriptions to land on it, so others' ahead of it could fill that list.
//
// One that stays in the wallet is named too when Saffron doesn't sign every input. ord makes a new
// inscription the child of one it names as its parent, if its transaction spends that one, and
// reads the new one from an input's witness, which no signature covers and this review doesn't
// read. So such an input can give the wallet's inscription children, as only its owner should,
// while the inscription itself goes nowhere.
//
// One that stays in the wallet at a payment address is named as well, whoever signs. Nothing
// protects a coin there by what it carries, so a later payment can spend it, and Send has the user
// check that address before it moves an inscription there.
function landInscriptions(
  inputs: ReviewedInput[],
  outputs: ReviewedOutput[],
  previousOutputs: SitePsbtCheck['previousOutputs'],
  commitment: SignatureCommitment,
  forBroadcast: boolean,
  policyNotices: string[],
  dangerNotices: string[],
): {
  walletInscriptionsByOutput: Map<number, string[]>
  atRiskInscriptions: SpentInscriptions[]
  leavingInscriptions: SpentInscriptions[]
  possibleParents: SpentInscriptions[]
  unprotectedInscriptions: SpentInscriptions[]
  mergedNotices: string[]
  otherNotices: string[]
} {
  const { wholeOutputs, wallet, blocking, otherRisks } = reviewInscriptionDestinations(
    inputs,
    outputs,
  )
  if (forBroadcast && blocking.length > 0) throw new AssetAtRiskError(blocking)

  const walletInscriptionsByOutput = new Map<number, string[]>()
  const carriersByOutput = new Map<number, number>()
  for (const input of inputs) {
    const index = wholeOutputs[input.index]
    const output = index == null ? null : outputs[index]
    if (!output) continue
    if (input.inscriptionCount > 0) {
      carriersByOutput.set(output.index, (carriersByOutput.get(output.index) ?? 0) + 1)
    }
    const listed = input.inscriptions ?? []
    const room = maximumInscriptionsPerCoin - output.inscriptions.length
    output.inscriptions.push(...listed.slice(0, room))
    output.inscriptionCount += input.inscriptionCount
    const walletIds = input.own ? listed : previousOutputs.get(input.outpoint)?.walletInscriptions
    if (walletIds?.length) {
      const kept = walletInscriptionsByOutput.get(output.index) ?? []
      kept.push(...walletIds.slice(0, maximumInscriptionsPerCoin - kept.length))
      walletInscriptionsByOutput.set(output.index, kept)
    }
  }

  const mergedNotices: string[] = []
  for (const output of outputs) {
    if (output.own === null) continue
    const carrierCount = carriersByOutput.get(output.index) ?? 0
    if (carrierCount >= 2) {
      mergedNotices.push(
        `Output ${output.index} combines inscriptions from ${carrierCount.toLocaleString('en-US')} inputs into one coin.`,
      )
    }
  }

  const othersSign = inputs.some(({ signs }) => !signs)
  const atRiskInscriptions: SpentInscriptions[] = []
  const leaving: SpentInscriptions[] = []
  const unprotected: SpentInscriptions[] = []
  const possibleParents: SpentInscriptions[] = []
  for (const destination of wallet) {
    const { spent, output, message } = destination
    if (output === null) {
      atRiskInscriptions.push(spent)
      policyNotices.push(message)
      dangerNotices.push(message)
      continue
    }
    if (commitment === 'partial' && !inputs[spent.input]?.signs) spent.proposedOutput = output
    if (destination.kind === 'external') leaving.push(spent)
    else {
      if (destination.kind === 'payment') unprotected.push(spent)
      if (othersSign) possibleParents.push(spent)
    }
  }

  return {
    walletInscriptionsByOutput,
    atRiskInscriptions,
    leavingInscriptions: leaving,
    possibleParents,
    unprotectedInscriptions: unprotected,
    mergedNotices,
    otherNotices: [
      ...riskNotices(otherRisks),
      ...unindexedNotices(
        inputs
          .filter(({ value, inscriptions }) => value !== null && inscriptions === null)
          .map(({ index }) => index),
      ),
      ...untracedNotices(
        inputs
          .filter(
            ({ outpoint, inscriptions }) =>
              inscriptions !== null && previousOutputs.get(outpoint)?.traceComplete === false,
          )
          .map(({ index }) => index),
      ),
    ],
  }
}

// A site can spend any number of others' coins, so those at the same risk share one notice.
function riskNotices(risks: AssetRisk[]): string[] {
  const outcomes = [...new Set(risks.map(({ outcome }) => outcome))]

  return outcomes.map((outcome) => {
    const sharing = risks.filter((risk) => risk.outcome === outcome)
    const [only] = sharing

    if (only && sharing.length === 1) return assetRiskMessage(only)

    return `The inscriptions of ${sharing.length.toLocaleString('en-US')} inputs would ${assetRiskWords[outcome]}`
  })
}

// So do the coins ord hasn't indexed.
function unindexedNotices(indexes: number[]): string[] {
  const [first] = indexes

  if (first === undefined) return []
  if (indexes.length === 1) {
    return [`ord hasn't indexed input ${first}'s coin yet, so its inscriptions aren't shown`]
  }

  return [
    `ord hasn't indexed the coins of ${indexes.length.toLocaleString('en-US')} inputs yet, so their inscriptions aren't shown`,
  ]
}

// So do the coins of an earlier PSBT in the batch that hold more than the names traced into them.
function untracedNotices(indexes: number[]): string[] {
  const [first] = indexes

  if (first === undefined) return []
  if (indexes.length === 1) {
    return [
      `Saffron couldn't trace every inscription into input ${first}'s coin, so some may not be shown`,
    ]
  }

  return [
    `Saffron couldn't trace every inscription into the coins of ${indexes.length.toLocaleString('en-US')} inputs, so some may not be shown`,
  ]
}

// The window lists another's inscriptions quietly, but the wallet's own leaving it is a warning.
function leavingInscriptionMessage({
  input,
  inscriptionCount,
}: Pick<SpentInscriptions, 'input' | 'inscriptionCount'>): string {
  if (inscriptionCount === 1) return `Your inscription on input ${input} goes to someone else`

  return `Your ${inscriptionCount.toLocaleString('en-US')} inscriptions on input ${input} go to someone else`
}

// A change address is a payment address too.
function unprotectedInscriptionMessage({
  input,
  inscriptionCount,
}: Pick<SpentInscriptions, 'input' | 'inscriptionCount'>): string {
  const address = 'one of your payment addresses'

  if (inscriptionCount === 1) {
    return `Your inscription on input ${input} goes to ${address}, where it can go out with a payment`
  }

  return `Your ${inscriptionCount.toLocaleString('en-US')} inscriptions on input ${input} go to ${address}, where they can go out with a payment`
}

// The window says how many inputs the user signs, so the rest are the ones they don't.
function possibleParentMessage({ input, inscriptionCount }: SpentInscriptions): string {
  const children = "can get child inscriptions from the inputs you don't sign"

  if (inscriptionCount === 1) return `Your inscription on input ${input} ${children}`

  return `Your ${inscriptionCount.toLocaleString('en-US')} inscriptions on input ${input} ${children}`
}

// Other inputs are sized as single-key spends of their script type, and any other type as a bare
// input, so the rate errs high.
function feeRateOf(
  fee: bigint,
  inputs: ReviewedInput[],
  signed: ReadonlyMap<number, SigningInput>,
  outputScripts: Uint8Array[],
  network: BitcoinNetwork,
): number {
  const spends = inputs.map((input) => {
    const own = signed.get(input.index)?.coin.spend

    if (own) return own
    if (!input.address) return null

    const scriptType = keyScriptTypes[parseAddress(input.address, network).outputType]

    return scriptType ? { kind: 'key' as const, scriptType, publicKey: '', path: null } : null
  })

  return Number(fee) / leastVirtualSize({ inputs: spends, outputScripts })
}

// Reserve only destinations the site can pay using the wallet's signatures. With mixed
// sighashes, any one of the signatures can commit to an output.
export function committedSiteOutputs(
  site: SitePsbt,
  review: Pick<SitePsbtReview, 'outputs'>,
): ReviewedOutput[] {
  const paired = new Set<number>()
  for (const { index, sighashType } of site.signing) {
    const scope = sighashOutputScope(sighashType)
    if (scope === 'all') return review.outputs
    if (scope === 'single') paired.add(index)
  }
  return review.outputs.filter(({ index }) => paired.has(index))
}

// Whether signing it, finalized, leaves a whole transaction to broadcast: one signature for the
// whole transaction, and every input Saffron doesn't sign final already.
export function completesTransaction(site: SitePsbt): boolean {
  return site.commitment === 'whole' && site.otherInputs.every(({ finalized }) => finalized)
}

// Signs what the review covered, writing Saffron's own fields on its inputs first, and adds the
// coins of other inputs a Taproot signature needs. Finalizing puts each signature in its input's
// final witness or script, as the option autoFinalized asks.
export function signSitePsbt(
  site: SitePsbt,
  previousOutputs: ReadonlyMap<string, PreviousOutput>,
  privateKeys: ReadonlyMap<string, Uint8Array>,
  finalize: boolean,
  network: BitcoinNetwork,
): Uint8Array {
  const transaction = preparedSitePsbt(site, previousOutputs, network)

  for (const { index, coin, sighashType } of site.signing) {
    const privateKey = privateKeys.get((coin.spend as { publicKey: string }).publicKey)

    if (!privateKey) throw new Error(`No private key for input ${index}`)

    transaction.signIdx(privateKey, index, [sighashType])
  }

  return finishedSitePsbt(transaction, site, finalize)
}

// The PSBT as Saffron signs it: the coins of other inputs it read added, and its own inputs'
// fields written, every one before any signs, since a Taproot signature reads every input's coin.
export function preparedSitePsbt(
  site: SitePsbt,
  previousOutputs: ReadonlyMap<string, PreviousOutput>,
  network: BitcoinNetwork,
): Transaction {
  const transaction = readPsbt(site.psbt)

  for (const { index, outpoint } of site.otherInputs) {
    const previous = previousOutputs.get(outpoint)

    if (!previous || transaction.getInput(index).witnessUtxo) continue

    transaction.updateInput(
      index,
      { witnessUtxo: { script: hex.decode(previous.scriptPubKey), amount: previous.value } },
      true,
    )
  }

  const cache = createInputUpdateCache()

  for (const { index, coin, sighashType } of site.signing) {
    writeOwnFields(transaction, index, coin, sighashType, network, cache)
  }

  return transaction
}

// Once Saffron's inputs carry their signatures.
export function finishedSitePsbt(
  transaction: Transaction,
  site: SitePsbt,
  finalize: boolean,
): Uint8Array {
  if (finalize) {
    for (const { index, coin } of site.signing) finalizeKeyInput(transaction, index, coin)
  }

  return signedPsbtBytes(
    transaction,
    site.signing.map(({ sighashType }) => sighashType),
  )
}

// btc-signer retains the producer’s explicit PSBTv2 flags. BIP370 requires signers
// to narrow them to the changes their added signatures still permit.
export function signedPsbtBytes(
  transaction: Transaction,
  sighashes: readonly number[],
): Uint8Array {
  const bytes = transaction.toPSBT()
  if (transaction.opts.PSBTVersion !== 2) return bytes

  const document = RawPSBTV2.decode(bytes)
  const original = document.global.txModifiable ?? 0
  let flags = original
  for (const sighash of sighashes) {
    const outputs = sighashOutputScope(sighash)
    if (signsAllInputs(sighash)) flags &= ~0b001
    if (outputs !== 'none') flags &= ~0b010
    if (outputs === 'single') flags |= 0b100
  }
  if (flags === original) return bytes
  document.global.txModifiable = flags
  return RawPSBTV2.encode(document)
}

// The page's fields that make the transaction itself: the outpoint, the sequence and PSBTv2's lock
// times, plus opaque records for the coordinator. Saffron supplies its own signing fields.
const preservedFields = new Set([
  'unknown',
  'proprietary',
  'txid',
  'index',
  'sequence',
  'requiredHeightLocktime',
  'requiredTimeLocktime',
])

function writeOwnFields(
  transaction: Transaction,
  index: number,
  coin: WalletUtxo,
  sighashType: number,
  network: BitcoinNetwork,
  cache: InputUpdateCache,
): void {
  const cleared = Object.keys(transaction.getInput(index))
    .filter((name) => !preservedFields.has(name))
    .map((name) => [name, undefined])
  const own = Object.entries(inputUpdate(coin, network, cache)).filter(
    ([name]) => !preservedFields.has(name),
  )

  update(transaction, index, {
    ...Object.fromEntries(cleared),
    ...Object.fromEntries(own),
    sighashType,
  })
}

type InputFields = Parameters<Transaction['updateInput']>[1]

// btc-signer deletes a field given as undefined.
function update(transaction: Transaction, index: number, fields: Record<string, unknown>): void {
  transaction.updateInput(index, fields as InputFields, true)
}

function finalizeKeyInput(transaction: Transaction, index: number, coin: WalletUtxo): void {
  const input = transaction.getInput(index)
  const spend = coin.spend as { scriptType: ScriptType; publicKey: string }
  const publicKey = hex.decode(spend.publicKey)
  const signature = input.partialSig?.[0]?.[1]
  const cleared = {
    tapKeySig: undefined,
    tapInternalKey: undefined,
    partialSig: undefined,
    redeemScript: undefined,
    sighashType: undefined,
  }

  if (spend.scriptType === 'p2tr') {
    if (!input.tapKeySig) throw new Error(`Input ${index} has no signature`)

    update(transaction, index, { ...cleared, finalScriptWitness: [input.tapKeySig] })
    return
  }

  if (!signature) throw new Error(`Input ${index} has no signature`)

  if (spend.scriptType === 'p2wpkh') {
    update(transaction, index, { ...cleared, finalScriptWitness: [signature, publicKey] })
    return
  }

  if (spend.scriptType === 'p2sh-p2wpkh') {
    if (!input.redeemScript) throw new Error(`Input ${index} has no redeem script`)

    update(transaction, index, {
      ...cleared,
      finalScriptSig: Script.encode([input.redeemScript]),
      finalScriptWitness: [signature, publicKey],
    })
    return
  }

  update(transaction, index, { ...cleared, finalScriptSig: Script.encode([signature, publicKey]) })
}

function isTaproot(coin: WalletUtxo): boolean {
  return coin.spend.kind === 'key' && coin.spend.scriptType === 'p2tr'
}

function sum(values: bigint[]): bigint {
  return values.reduce((total, value) => total + value, 0n)
}

function range(length: number): number[] {
  return Array.from({ length }, (_, index) => index)
}
