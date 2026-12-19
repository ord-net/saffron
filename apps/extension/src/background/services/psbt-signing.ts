import {
  ChainRequestError,
  type EsploraClient,
  type EsploraTransactionStatus,
  mapWithConcurrency,
  readCoinAssets,
  requestConcurrency,
  statsConcurrency,
  type TrackChainRead,
  type VerifiedTransaction,
} from '@saffron/chain'
import {
  addressOfScript,
  assertUnlockedSiteInputs,
  type ChainCoin,
  type ChainTip,
  type CoinLookup,
  coinLookup,
  committedSiteOutputs,
  type InputSignature,
  isCoinbaseTransaction,
  needsPreviousTransaction,
  needsPreviousTransactionToBuild,
  networks,
  outpointOf,
  type PreviousOutput,
  readPsbt,
  readSitePsbt,
  reviewSitePsbt,
  type SitePsbt,
  type SitePsbtCheck,
  type SitePsbtReview,
  sighashCommitment,
  signSitePsbt,
  signSitePsbtWithSignatures,
  type ToSignInput,
  verifiedPreviousOutput,
  type WalletUtxo,
} from '@saffron/core'
import { hex } from '@scure/base'
import type { BatchInputSource, LedgerSignatures } from '../../shared/approval-types'
import { maximumSyncAgeMilliseconds } from '../../shared/sync-age'
import type { WalletNetwork } from '../../shared/wallet-types'
import { loadWalletState } from '../state/state-store'
import { accountStateFor, type WalletRecord, type WalletState } from '../state/wallet-state'
import { ownAddressesForAccount } from './address-discovery'
import { type ChainClients, chainClients, withFundingReads } from './chain-clients'
import { type BatchOutput, reviewChainedPsbts } from './chained-psbts'
import { requireUnlockedCoins } from './coin-control'
import { type InscriptionNamer, readInscriptionNamer } from './inscription-names'
import { ledgerPsbtSignatures } from './ledger-signing'
import { type CoinsRead, readListingCoins } from './listing-coins'
import { reserveLocalPayouts } from './local-payouts'
import { pendingOutpoints, spentElsewhere } from './pending-spends'
import {
  type CheckedOutput,
  cachedTransactionOutputs,
  prepareSiteCoinPreviousTransactions,
  rememberTransactionOutput,
  verifiedOutputsGeneration,
} from './previous-transactions'
import { spentMeanwhileMessage } from './send'
import { watchForLock } from './session'
import { coinKeys, wipeKeys } from './signing-keys'
import { rethrowAsChainRead, siteSync } from './site-sync'
import { siteWindow } from './site-window'
import { staleError } from './stale-review'
import { freshSyncResult, invalidateSync } from './sync'
import { outputTypesOf, walletAddresses, walletMatchesOutputTypes } from './wallet-addresses'

export type SitePsbtRequest = {
  psbt: Uint8Array
  transaction?: ReturnType<typeof readPsbt>
  toSign: ToSignInput[] | null
  finalize: boolean
}

export type ReviewedPsbt = {
  request: SitePsbtRequest
  site: SitePsbt
  review: SitePsbtReview
  committedInputs: string[]
  sharesInput: boolean
  batchInputSources?: BatchInputSource[]
  previousOutputs: ReadonlyMap<string, PreviousOutput>
  named: InscriptionNamer // numbers from the read it was reviewed against, and from ord
  tip: ChainTip // the chain tip it was reviewed at
}

function sameCoinMessage(peers: number[]): string {
  return `Conflicts with ${peers.length === 1 ? 'PSBT' : 'PSBTs'} ${peers.join(', ')}. Each shared coin can be spent only once.`
}

type SettlementParent = { position: number; inputs: SitePsbtReview['inputs'] }

function checkSettlementConflicts(
  position: number,
  committedInputs: string[],
  earlierParents: ReadonlyMap<string, SettlementParent>,
): void {
  if (!earlierParents.size) return
  const parents = new Set<SettlementParent>()
  function includeParent(outpoint: string) {
    const [txid = ''] = outpoint.split(':')
    const parent = earlierParents.get(txid)
    if (parent) parents.add(parent)
  }
  for (const outpoint of committedInputs) includeParent(outpoint)
  if (!parents.size) return

  // A child signature fixes only its committed inputs. Each referenced parent txid fixes
  // every input in that parent, even when its own signature uses ANYONECANPAY.
  const spent = new Map(committedInputs.map((point) => [point, position]))
  for (const parent of parents) {
    for (const { outpoint } of parent.inputs) {
      const other = spent.get(outpoint)
      if (other !== undefined) {
        const first = Math.min(other, parent.position) + 1
        const second = Math.max(other, parent.position) + 1
        throw new Error(
          `PSBT ${position + 1} cannot settle because PSBTs ${first} and ${second} spend the same input.`,
        )
      }
      spent.set(outpoint, parent.position)
      includeParent(outpoint)
    }
  }
}

const maximumOtherTransactions = 100

// Every input's coin, when each input a request asks Saffron to sign is a listing
// (SINGLE|ANYONECANPAY), and each input is when it names none; null otherwise. The inputs it
// leaves unsigned are read too, so a coin of the wallet's among them is still told apart.
export function listingOutpoints(requests: readonly SitePsbtRequest[]): string[] | null {
  const checked: {
    transaction: ReturnType<typeof readPsbt>
    read: Map<number, { txid: Uint8Array; index: number }>
  }[] = []

  for (const { psbt, transaction = readPsbt(psbt), toSign } of requests) {
    const read = new Map<number, { txid: Uint8Array; index: number }>()
    const isListingInput = (index: number) => {
      if (read.has(index)) return true
      if (!Number.isInteger(index) || index < 0 || index >= transaction.inputsLength) return false

      const input = transaction.getInput(index)
      // The flag tells Taproot apart only for the default sighash, which is no listing.
      if (
        input.sighashType === undefined ||
        sighashCommitment(input.sighashType, true) !== 'listing' ||
        !input.txid ||
        input.index === undefined
      ) {
        return false
      }

      read.set(index, { txid: input.txid, index: input.index })
      return true
    }

    if (toSign) {
      for (const { index } of toSign) {
        if (!isListingInput(index)) return null
      }
    } else {
      for (let index = 0; index < transaction.inputsLength; index += 1) {
        if (!isListingInput(index)) return null
      }
    }

    checked.push({ transaction, read })
  }

  const outpoints: string[] = []
  const txids = new Set<string>()

  for (const { transaction, read } of checked) {
    for (let index = 0; index < transaction.inputsLength; index += 1) {
      const { txid, index: vout } = read.get(index) ?? transaction.getInput(index)
      if (!txid || vout === undefined) return null

      const txidHex = hex.encode(txid)
      txids.add(txidHex)
      if (txids.size > maximumOtherTransactions) return null

      outpoints.push(`${txidHex}:${vout}`)
    }
  }

  return outpoints
}

// Each PSBT is reviewed against the wallet's coins of a read at most 15 seconds old, as a send is,
// leaving out coins a broadcast spent meanwhile. With no sync that fresh, a listing is reviewed
// against its inputs' coins, read as they are now, once a sync has scanned the account for the
// addresses it used. A review again at approval takes the tip the window was reviewed at.
export async function reviewSitePsbts(
  record: WalletRecord,
  network: WalletNetwork,
  requests: readonly SitePsbtRequest[],
  forBroadcast = false,
  maximumAgeMilliseconds = maximumSyncAgeMilliseconds,
  precomputedListing?: readonly string[] | null,
  shownTip?: ChainTip,
): Promise<ReviewedPsbt[]> {
  const { scanned } = accountStateFor(await loadWalletState(), record.id, network)
  const readsInputs =
    !forBroadcast &&
    record.kind !== 'miniscript' &&
    scanned &&
    !freshSyncResult(record.id, network, maximumAgeMilliseconds)
  const listing = readsInputs
    ? precomputedListing !== undefined
      ? precomputedListing
      : listingOutpoints(requests)
    : null
  const read: CoinsRead = listing
    ? await readListingCoins(record, network, listing)
    : await siteSync(record, network, maximumAgeMilliseconds)
  const [state, pending] = await Promise.all([
    loadWalletState(),
    pendingOutpoints({ walletId: record.id, network }),
  ])
  const accountState = accountStateFor(state, record.id, network)
  const coins = coinLookup(read.utxos.filter((coin) => !pending.has(outpointOf(coin))))
  const ownAddress = await ownAddressesForAccount(read.addresses, accountState)
  const tip = shownTip ?? { tipHeight: read.tipHeight, tipMedianTime: read.tipMedianTime }
  const context = { lockedOutpoints: new Set(accountState.lockedOutpoints), ...tip }

  const { reviews: reviewed, parentTxids } = await reviewChainedPsbts(
    requests,
    network,
    read.addresses,
    ownAddress,
    pending,
    coins,
    (request, transaction, batchOutputs) =>
      parseSitePsbt(request, transaction, batchOutputs, { record, context, coins }),
    (group, batchOutputs) =>
      reviewPsbtGroup(group, batchOutputs, {
        record,
        network,
        state,
        context,
        ownAddress,
        forBroadcast,
      }),
  )
  const spenders = new Map<string, number[]>()
  for (const [position, item] of reviewed.entries()) {
    for (const outpoint of item.committedInputs) {
      const numbers = spenders.get(outpoint)
      if (numbers) numbers.push(position + 1)
      else spenders.set(outpoint, [position + 1])
    }
  }

  const earlierParents = new Map<string, SettlementParent>()
  for (const [position, item] of reviewed.entries()) {
    checkSettlementConflicts(position, item.committedInputs, earlierParents)
    const txid = parentTxids[position]
    if (txid && !earlierParents.has(txid))
      earlierParents.set(txid, { position, inputs: item.review.inputs })

    const peers = new Set(item.committedInputs.flatMap((point) => spenders.get(point) ?? []))
    peers.delete(position + 1)
    if (!peers.size) continue

    const message = sameCoinMessage([...peers].sort((a, b) => a - b))
    if (forBroadcast) throw new Error(`PSBT ${position + 1}: ${message}`)
    item.sharesInput = true
    item.review.ownNotices.push(message)
  }

  // Optional inputs and the destinations traced from them use the names in the snapshot. A
  // listing's read may have found a wallet coin no snapshot holds, so its own inputs are asked for.
  const { ord } = await chainClients(network)
  const named = await readInscriptionNamer(
    reviewed.flatMap(({ review, previousOutputs }) => {
      const verified = review.inputs.filter(
        (input) =>
          input.signs || previousOutputs.has(input.outpoint) || (listing !== null && input.own),
      )
      const incoming =
        verified.length === review.inputs.length && review.fee !== null
          ? review.outputs.filter((output) => output.own !== null)
          : []
      return [
        ...verified.flatMap((input) => (input.own ? (input.inscriptions ?? []) : [])),
        ...incoming.flatMap((output) => output.inscriptions),
      ]
    }),
    read.snapshot,
    ord,
  )

  return reviewed.map((psbt) => ({ ...psbt, named, tip }))
}

type ParsedSitePsbt = {
  request: SitePsbtRequest
  site: SitePsbt
  readOutpoints: string[]
  fundingParents: Map<string, SuppliedParentOutputs>
}

// A PSBT as its group's review takes it: its inputs matched to the wallet's coins and the ones
// derived from earlier PSBTs, and the coins of the other inputs to read.
function parseSitePsbt(
  request: SitePsbtRequest,
  transaction: ReturnType<typeof readPsbt>,
  batchOutputs: ReadonlyMap<string, BatchOutput>,
  {
    record,
    context,
    coins,
  }: { record: WalletRecord; context: SitePsbtCheck['context']; coins: CoinLookup },
): ParsedSitePsbt {
  const site = readSitePsbt({
    psbt: request.psbt,
    toSign: request.toSign,
    transaction,
    coins: (point) => batchOutputs.get(point)?.coin ?? coins(point),
  })
  const needsInputCoins = site.signsTaproot || record.kind === 'ledger'
  const fundingParents = new Map(site.suppliedParents)
  const readOutpoints: string[] = []
  for (const { hasPreviousOutput, outpoint } of site.otherInputs) {
    const batch = batchOutputs.get(outpoint)
    const needsPrevout = needsInputCoins && !hasPreviousOutput
    if (site.requiresPreviousOutputs || needsPrevout || batch?.previous)
      readOutpoints.push(outpoint)
    if (needsPrevout && !site.requiresPreviousOutputs && batch && !batch.previous) {
      const { txid, outputs } = batch.parent.tx
      if (!fundingParents.has(txid)) fundingParents.set(txid, outputs)
    }
  }

  if (outpointsByTransaction(readOutpoints).size > maximumOtherTransactions) {
    throw new Error(
      `This PSBT spends coins Saffron doesn't sign from more than ${maximumOtherTransactions} transactions.`,
    )
  }

  assertUnlockedSiteInputs(site, context.lockedOutpoints)

  return { request, site, readOutpoints, fundingParents }
}

async function reviewPsbtGroup(
  parsed: readonly ParsedSitePsbt[],
  batchOutputs: ReadonlyMap<string, BatchOutput>,
  {
    record,
    network,
    state,
    context,
    ownAddress,
    forBroadcast,
  }: {
    record: WalletRecord
    network: WalletNetwork
    state: WalletState
    context: SitePsbtCheck['context']
    ownAddress: SitePsbtCheck['ownAddress']
    forBroadcast: boolean
  },
): Promise<Omit<ReviewedPsbt, 'named' | 'tip'>[]> {
  const allSigningCoins = parsed
    .flatMap(({ site }) => site.signing.map(({ coin }) => coin))
    .filter((coin) => !batchOutputs.get(outpointOf(coin))?.coin)
  const allReadOutpoints = [
    ...new Set(parsed.flatMap(({ readOutpoints }) => readOutpoints)),
  ].filter((point) => !batchOutputs.get(point)?.previous)
  const suppliedParents = new Map<
    string,
    SitePsbt['suppliedParents'] extends ReadonlyMap<string, infer Value> ? Value : never
  >()

  for (const { fundingParents } of parsed) {
    for (const [txid, outputs] of fundingParents) {
      if (!suppliedParents.has(txid)) suppliedParents.set(txid, outputs)
    }
  }

  const attach =
    record.kind === 'ledger' ? needsPreviousTransaction : needsPreviousTransactionToBuild
  const signedTxids = new Set(
    allSigningCoins.filter(needsPreviousTransaction).map((coin) => coin.txid),
  )
  const sharedTxids = new Set(
    allReadOutpoints
      .map((outpoint) => outpoint.split(':')[0] ?? '')
      .filter((txid) => signedTxids.has(txid)),
  )
  const needsRawTxids = new Set(
    allSigningCoins
      .filter((coin) => attach(coin) && !coin.previousTransactionHex)
      .map((coin) => coin.txid),
  )

  const needsOtherWallets =
    state.wallets.some((wallet) => wallet.id !== record.id) &&
    parsed.some(({ site }) => site.requiresPreviousOutputs && site.otherInputs.length > 0)

  function otherInputWallets(outputs: ReadonlyMap<string, PreviousOutput>) {
    const owners = new Set<string>()
    for (const { site } of parsed) {
      for (const { outpoint, coin } of site.otherInputs) {
        const previous = batchOutputs.get(outpoint)?.previous ?? outputs.get(outpoint)
        if (previous) {
          const address = addressOfScript(hex.decode(previous.scriptPubKey), networks[network])
          if (address) owners.add(address)
        }
        // An optional input in the same group may be known only from the wallet's read.
        if (coin) owners.add(coin.address)
      }
    }
    return otherWalletsOf(state, record, network, owners)
  }

  const [coinFundingHexes, allPreviousOutputs, otherWalletName] = await withFundingReads(
    (trackRead) => {
      const sharedClients =
        sharedTxids.size > 0
          ? chainClients(network, trackRead).then((clients) => ({
              ...clients,
              esplora: readingSharedParentsOnce(clients.esplora, sharedTxids, needsRawTxids),
            }))
          : undefined

      const funding = prepareSiteCoinPreviousTransactions(
        allSigningCoins,
        network,
        record.kind === 'ledger',
        trackRead,
        sharedClients,
      ).catch(rethrowAsChainRead)
      const previousOutputs = loadPreviousOutputs(
        allReadOutpoints,
        network,
        { suppliedParents, skipTransactionLimit: true },
        trackRead,
        sharedClients,
      )
      return Promise.all([
        funding,
        previousOutputs,
        needsOtherWallets ? previousOutputs.then(otherInputWallets) : noOtherWallet,
      ])
    },
  )

  return parsed.map(({ request, site, readOutpoints, fundingParents }) => {
    const siteWithFunding: SitePsbt = {
      ...site,
      signing: site.signing.map((entry) => {
        const previousTransactionHex =
          attach(entry.coin) && !entry.coin.previousTransactionHex
            ? (batchOutputs.get(outpointOf(entry.coin))?.parent.tx.rawHex ??
              coinFundingHexes.get(entry.coin.txid))
            : undefined

        return previousTransactionHex
          ? { ...entry, coin: { ...entry.coin, previousTransactionHex } }
          : entry
      }),
    }
    const previousOutputs = new Map<string, PreviousOutput>()

    for (const outpoint of readOutpoints) {
      const output = batchOutputs.get(outpoint)?.previous ?? allPreviousOutputs.get(outpoint)

      if (!output) continue

      const [txid = ''] = outpoint.split(':')

      if (output.unpublished && !fundingParents.has(txid)) {
        throw new Error(
          `This PSBT spends a coin of ${txid}, which isn't on the network yet, so Saffron can't check it.`,
        )
      }

      previousOutputs.set(outpoint, output)
    }

    const committedInputs = siteWithFunding.signing.map(({ coin }) => outpointOf(coin))
    if (siteWithFunding.requiresPreviousOutputs) {
      for (const { outpoint } of siteWithFunding.otherInputs) committedInputs.push(outpoint)
    }

    const review = reviewSitePsbt(siteWithFunding, {
      previousOutputs,
      context,
      network: networks[network],
      ownAddress,
      otherWalletName,
      forBroadcast,
    })
    const parentCounts = new Map<number, number>()
    for (const { outpoint } of review.inputs) {
      const batch = batchOutputs.get(outpoint)
      if (batch) {
        const position = batch.parent.position
        parentCounts.set(position, (parentCounts.get(position) ?? 0) + 1)
      }
    }
    return {
      request,
      site: siteWithFunding,
      committedInputs,
      sharesInput: false,
      ...(parentCounts.size > 0 && {
        batchInputSources: Array.from(parentCounts, ([position, outputs]) => ({
          psbt: position + 1,
          outputs,
        })),
      }),
      review,
      previousOutputs,
    }
  })
}

type OtherWallets = SitePsbtCheck['otherWalletName']

const noOtherWallet: OtherWallets = () => null

// The user's other wallets that could have listed a coin here, each by the addresses its syncs
// found: a miniscript wallet signs only the sends Saffron builds, and a Ledger's keys are for its
// own network.
export async function otherWalletsOf(
  state: WalletState,
  active: WalletRecord,
  network: WalletNetwork,
  owners: Iterable<string>,
): Promise<OtherWallets> {
  // Scan a matching lane to its usual limit even on a hit. The work a site can time must
  // not depend on whether another wallet owns this particular coin.
  const outputTypes = outputTypesOf(owners, networks[network])
  const others = state.wallets.filter(
    (wallet) =>
      wallet.id !== active.id &&
      wallet.kind !== 'miniscript' &&
      (wallet.kind !== 'ledger' || wallet.network === network) &&
      walletMatchesOutputTypes(wallet, outputTypes),
  )
  const lookups = await Promise.all(
    others.map(async (wallet) => ({
      name: wallet.name,
      ownAddress: await ownAddressesForAccount(
        await walletAddresses(wallet, networks[network]),
        accountStateFor(state, wallet.id, network),
        { outputTypes },
      ),
    })),
  )

  return (address) => lookups.find(({ ownAddress }) => ownAddress(address))?.name ?? null
}

// Signs what the window showed, once the coins' locks still allow it.
export async function signReviewedPsbts(
  record: WalletRecord,
  network: WalletNetwork,
  reviewed: readonly ReviewedPsbt[],
  ledger: LedgerSignatures | null = null,
  lockedSince = watchForLock(),
): Promise<{ signed: Uint8Array[]; committedInputs: string[] }> {
  const accountState = accountStateFor(await loadWalletState(), record.id, network)
  const coins = reviewed.flatMap(({ site }) => site.signing.map(({ coin }) => coin))

  const committedInputs = reviewed.flatMap((item) => item.committedInputs)
  requireUnlockedCoins(accountState, committedInputs)

  // A send from the popup or another window while this one was open may have spent them.
  if (await spentElsewhere({ walletId: record.id, network }, committedInputs)) {
    throw staleError(spentMeanwhileMessage, siteWindow)
  }

  const signed =
    record.kind === 'ledger'
      ? signedWithLedger(reviewed, ledgerPsbtSignatures(ledger, reviewed.length), network)
      : await signedWithKeys(record, reviewed, coins, network)

  const outputs = reviewed.flatMap(({ site, review }) => committedSiteOutputs(site, review))
  await reserveLocalPayouts(
    network,
    outputs,
    lockedSince,
    reviewed.some(({ review }) => review.listings.length > 0) ? 'market-payout' : 'reserve',
  )
  // The site can immediately complete and broadcast a payment even when it requested a partial sighash.
  if (reviewed.some(({ site }) => site.commitment !== 'listing')) invalidateSync()

  return { signed, committedInputs }
}

async function signedWithKeys(
  record: WalletRecord,
  reviewed: readonly ReviewedPsbt[],
  coins: WalletUtxo[],
  network: WalletNetwork,
): Promise<Uint8Array[]> {
  const privateKeys = await coinKeys(record, coins)

  try {
    return reviewed.map(({ site, previousOutputs, request }) =>
      signSitePsbt(site, previousOutputs, privateKeys, request.finalize, networks[network]),
    )
  } finally {
    wipeKeys(privateKeys)
  }
}

function signedWithLedger(
  reviewed: readonly ReviewedPsbt[],
  signatures: InputSignature[][],
  network: WalletNetwork,
): Uint8Array[] {
  return reviewed.map(({ site, previousOutputs, request }, position) =>
    signSitePsbtWithSignatures(
      site,
      previousOutputs,
      signatures[position] ?? [],
      request.finalize,
      networks[network],
    ),
  )
}

function outpointsByTransaction(outpoints: readonly string[]) {
  const byTransaction = new Map<string, { outpoint: string; vout: number; position: number }[]>()

  for (const [position, outpoint] of outpoints.entries()) {
    const [txid = '', vout = ''] = outpoint.split(':')
    const input = { outpoint, vout: Number(vout), position }
    const group = byTransaction.get(txid)

    if (group) group.push(input)
    else byTransaction.set(txid, [input])
  }

  return byTransaction
}

// A parent Esplora hasn't seen leaves its input amounts unknown in the Broadcast window.
export async function readPreviousValues(
  outpoints: readonly string[],
  network: WalletNetwork,
  trackRead?: TrackChainRead,
): Promise<Map<string, bigint>> {
  const values = new Map<string, bigint>()
  if (outpoints.length === 0) return values

  const groups = [...outpointsByTransaction(outpoints)].slice(0, maximumOtherTransactions)
  const { esplora } = await chainClients(network, trackRead)
  await mapWithConcurrency(groups, requestConcurrency, async ([txid, inputs]) => {
    const parent = await esplora.decodedTransaction(txid).catch((error: unknown) => {
      if (error instanceof ChainRequestError && error.status === 404) return null
      return rethrowAsChainRead(error)
    })
    if (!parent) return

    for (const { outpoint, vout } of inputs) {
      if (!Number.isInteger(vout) || vout < 0 || vout >= parent.outputsLength) continue
      const value = parent.getOutput(vout).amount
      if (value !== undefined) values.set(outpoint, value)
    }
  })
  return values
}

type SuppliedParentOutputs =
  SitePsbt['suppliedParents'] extends ReadonlyMap<string, infer Value> ? Value : never

type PreviousOutputOptions = {
  marketRoots?: boolean
  suppliedParents?: SitePsbt['suppliedParents']
  skipTransactionLimit?: boolean
}

// A coin as its funding transaction pays it, with the block that holds that transaction and, once
// a read has decoded it whole, whether it is a coinbase.
export type ReadOutput = PreviousOutput & { blockHeight: number | null; coinbase?: boolean }

// The coin of every input Saffron doesn't sign, the wallet's own included, from its funding
// transaction, which must hash to its txid.
export function readPreviousOutputs(
  outpoints: readonly string[],
  network: WalletNetwork,
  options: PreviousOutputOptions = {},
  trackRead?: TrackChainRead,
): Promise<Map<string, ReadOutput>> {
  const read = (track: TrackChainRead) => loadPreviousOutputs(outpoints, network, options, track)
  return trackRead ? read(trackRead) : withFundingReads(read)
}

// One PSBT (or batch) can spend both a wallet input and an unsigned input from the same parent.
// Share only in-flight downloads for those shared txids, and retain raw hex only when an input
// needs it attached so completed transactions and their witnesses are freed as soon as they settle.
export function readingSharedParentsOnce(
  esplora: EsploraClient,
  sharedTxids: ReadonlySet<string>,
  needsRawTxids: ReadonlySet<string>,
): EsploraClient {
  const inFlightWithRaw = new Map<string, Promise<VerifiedTransaction>>()
  const inFlightDecoded = new Map<string, Promise<VerifiedTransaction['transaction']>>()

  function shareInFlight<T>(
    map: Map<string, Promise<T>>,
    txid: string,
    start: () => Promise<T>,
  ): Promise<T> {
    const existing = map.get(txid)
    if (existing) return existing
    const read: Promise<T> = start().finally(() => {
      if (map.get(txid) === read) map.delete(txid)
    })
    map.set(txid, read)
    return read
  }

  const readWithRaw = (txid: string) =>
    shareInFlight(inFlightWithRaw, txid, () => esplora.verifiedTransaction(txid))
  const readDecoded = (txid: string) =>
    needsRawTxids.has(txid)
      ? readWithRaw(txid).then(({ transaction }) => transaction)
      : shareInFlight(inFlightDecoded, txid, () => esplora.decodedTransaction(txid))

  return {
    ...esplora,
    transactionHex(txid) {
      return sharedTxids.has(txid)
        ? readWithRaw(txid).then(({ raw }) => raw)
        : esplora.transactionHex(txid)
    },
    decodedTransaction(txid) {
      return sharedTxids.has(txid) ? readDecoded(txid) : esplora.decodedTransaction(txid)
    },
    verifiedTransaction(txid) {
      return sharedTxids.has(txid) ? readWithRaw(txid) : esplora.verifiedTransaction(txid)
    },
  }
}

async function loadPreviousOutputs(
  outpoints: readonly string[],
  network: WalletNetwork,
  { marketRoots, suppliedParents, skipTransactionLimit }: PreviousOutputOptions,
  trackRead: TrackChainRead,
  sharedClients?: Promise<ChainClients>,
): Promise<Map<string, ReadOutput>> {
  if (outpoints.length === 0) return new Map()

  const byTransaction = outpointsByTransaction(outpoints)
  if (!marketRoots && !skipTransactionLimit && byTransaction.size > maximumOtherTransactions) {
    throw new Error(
      `This PSBT spends coins Saffron doesn't sign from more than ${maximumOtherTransactions} transactions.`,
    )
  }

  const startedGeneration = verifiedOutputsGeneration()
  const { esplora, ord } = await (sharedClients ?? chainClients(network, trackRead))
  type GroupedEntry = {
    txid: string
    inputs: { outpoint: string; vout: number; position: number }[]
    cached: ReadonlyMap<number, CheckedOutput> | undefined
  }
  const cachedEntries: GroupedEntry[] = []
  const uncachedEntries: GroupedEntry[] = []

  for (const [txid, inputs] of byTransaction) {
    const cached = cachedTransactionOutputs(inputs)
    // A root's coin is pending while a coinbase matures, so a root kept without knowing whether
    // its transaction is one is read whole again.
    const knowsCoinbase =
      !marketRoots || [...(cached?.values() ?? [])].every(({ coinbase }) => coinbase !== undefined)

    if (cached && knowsCoinbase) cachedEntries.push({ txid, inputs, cached })
    else uncachedEntries.push({ txid, inputs, cached: undefined })
  }

  const coins: (ChainCoin & {
    outpoint: string
    scriptPubKey: string
    unpublished: boolean
    coinbase: boolean | undefined
  })[] = []
  const statusCoins: { txid: string; vout: number; blockHeight: number | null }[] = new Array(
    outpoints.length,
  )
  type AssetList = Awaited<ReturnType<typeof readCoinAssets>>
  let remainingStatuses = byTransaction.size
  let startOrdAssets: (promise: Promise<AssetList>) => void = () => {}
  const ordAssets = new Promise<AssetList>((resolve) => {
    startOrdAssets = resolve
  })

  const recordStatus = (
    txid: string,
    inputs: readonly { vout: number; position: number }[],
    status: EsploraTransactionStatus,
  ) => {
    const blockHeight = status.confirmed ? status.blockHeight : null
    for (const { vout, position } of inputs) {
      statusCoins[position] = { txid, vout, blockHeight }
    }
    remainingStatuses -= 1
    if (remainingStatuses === 0) {
      // Start ord's status + output reads as soon as the small status calls finish, overlapping
      // with full funding-transaction downloads and failing the batch at once if ord refuses.
      startOrdAssets(readCoinAssets(ord, statusCoins, marketRoots ? network : undefined))
    }
  }

  const allEntries = [...cachedEntries, ...uncachedEntries]
  const statuses = new Map<string, EsploraTransactionStatus>()
  const decodedOutputs = new Map<string, ReadonlyMap<number, CheckedOutput> | null>()

  const readDecodedOutputs = async (
    txid: string,
    inputs: readonly { outpoint: string; vout: number }[],
  ): Promise<ReadonlyMap<number, CheckedOutput> | null> => {
    const decoded = await esplora.decodedTransaction(txid).catch((error: unknown) => {
      if (error instanceof ChainRequestError && error.status === 404) return null
      return rethrowAsChainRead(error)
    })

    if (!decoded) return null

    // Extract only the referenced outputs so the decoded transaction and witnesses are freed early.
    const outputs = new Map<number, CheckedOutput>()
    const coinbase = isCoinbaseTransaction(decoded)

    for (const { outpoint, vout } of inputs) {
      const raw = vout < decoded.outputsLength && decoded.getOutput(vout)
      if (!raw) throw new Error(`${outpoint} doesn't exist`)

      const output: CheckedOutput = { ...verifiedPreviousOutput(raw), coinbase }
      outputs.set(vout, output)
      rememberTransactionOutput(outpoint, output, startedGeneration)
    }

    return outputs
  }

  const finishEntry = (entry: GroupedEntry) => {
    const status = statuses.get(entry.txid)
    if (!status) return

    let outputs: ReadonlyMap<number, CheckedOutput>
    let unpublished = false

    if (entry.cached && status.confirmed) {
      outputs = entry.cached
    } else {
      if (!decodedOutputs.has(entry.txid)) return

      const extracted = decodedOutputs.get(entry.txid) ?? null

      if (extracted) {
        outputs = extracted
      } else {
        if (status.confirmed) {
          rethrowAsChainRead(
            new Error(`Esplora confirmed ${entry.txid} but returned no transaction hex`),
          )
        }

        const supplied = marketRoots ? undefined : suppliedParents?.get(entry.txid)
        if (!supplied) {
          throw new Error(
            `This PSBT spends a coin of ${entry.txid}, which isn't on the network yet, so Saffron can't check it.`,
          )
        }

        const fallback = new Map<number, CheckedOutput>()
        for (const { outpoint, vout } of entry.inputs) {
          const raw = supplied[vout]
          if (!raw) throw new Error(`${outpoint} doesn't exist`)
          fallback.set(vout, verifiedPreviousOutput(raw))
        }
        outputs = fallback
        unpublished = true
      }
    }

    for (const { outpoint, vout, position } of entry.inputs) {
      const output = outputs.get(vout)
      if (!output) throw new Error(`${outpoint} doesn't exist`)

      coins[position] = {
        txid: entry.txid,
        vout,
        outpoint,
        value: output.amount,
        scriptPubKey: output.scriptPubKey,
        blockHeight: status.blockHeight,
        unpublished,
        coinbase: output.coinbase,
      }
    }
  }

  const hexQueue: GroupedEntry[] = [...uncachedEntries]
  const hexWaiters: (() => void)[] = []
  let statusesDone = false
  let stopHexDownloads = false
  const wakeHex = () => {
    for (const wake of hexWaiters.splice(0)) wake()
  }

  const readStatus = async (entry: GroupedEntry) => {
    const status = await esplora.transactionStatus(entry.txid).catch(rethrowAsChainRead)
    statuses.set(entry.txid, status)
    recordStatus(entry.txid, entry.inputs, status)

    // tx/<txid>/status returns confirmed: false even for unknown txids, so unconfirmed cached
    // entries still confirm existence through tx/<txid>/hex without holding a status worker.
    if (entry.cached && !status.confirmed) {
      hexQueue.unshift(entry)
      wakeHex()
      return
    }

    finishEntry(entry)
  }

  const readHex = async (entry: GroupedEntry) => {
    decodedOutputs.set(entry.txid, await readDecodedOutputs(entry.txid, entry.inputs))
    finishEntry(entry)
  }

  const readHexQueue = async () => {
    const worker = async () => {
      while (!stopHexDownloads) {
        const entry = hexQueue.shift()
        if (entry) {
          try {
            await readHex(entry)
          } catch (error) {
            stopHexDownloads = true
            wakeHex()
            throw error
          }
          continue
        }
        if (statusesDone) return
        await new Promise<void>((resolve) => {
          hexWaiters.push(resolve)
        })
      }
    }

    await Promise.all(
      Array.from({ length: Math.min(requestConcurrency, allEntries.length) }, worker),
    )
  }

  async function requireUnspentRoots() {
    const spenders = await esplora.outputSpenders(outpoints).catch(rethrowAsChainRead)
    if (outpoints.some((outpoint) => spenders.get(outpoint) !== null)) {
      throw new Error('A market package root is already spent.')
    }
  }

  const readStatuses = mapWithConcurrency(allEntries, statsConcurrency, readStatus)
    .catch((error: unknown) => {
      stopHexDownloads = true
      throw error
    })
    .finally(() => {
      statusesDone = true
      wakeHex()
    })
  const readHexes = readHexQueue()
  const unspentRoots = marketRoots ? requireUnspentRoots() : null
  // When ord returns 404, let Esplora finish checking output existence so an out-of-range vout
  // stays -32602 rather than racing to -1003. When ord rejects a market root first (e.g.
  // raw.spent === true), stop queued hex downloads at once but let Esplora's outspend check
  // finish so a spent root stays -32602 rather than -1003.
  const verifiedOrdAssets = ordAssets.catch(async (error: unknown) => {
    if (error instanceof ChainRequestError && error.status === 404) {
      await Promise.all([readHexes, unspentRoots])
    } else if (unspentRoots) {
      stopHexDownloads = true
      wakeHex()
      await unspentRoots
    }
    return rethrowAsChainRead(error)
  })

  // Run tiny status checks at statsConcurrency independently of full hex downloads so ord reads
  // start as soon as statuses finish, and reject immediately into withFundingReads if ord refuses.
  const [, , assets] = await Promise.all([readStatuses, readHexes, verifiedOrdAssets, unspentRoots])

  return new Map(
    coins.map((coin, position) => [
      coin.outpoint,
      {
        value: coin.value,
        scriptPubKey: coin.scriptPubKey,
        inscriptions: assets[position]?.indexed ? (assets[position]?.inscriptions ?? []) : null,
        unpublished: coin.unpublished,
        blockHeight: coin.blockHeight,
        ...(coin.coinbase !== undefined && { coinbase: coin.coinbase }),
        ...(marketRoots && coin.blockHeight === null && { unconfirmed: true }),
        ...(assets[position]?.hasRunes !== undefined && { hasRunes: assets[position].hasRunes }),
      },
    ]),
  )
}
