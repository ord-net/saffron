import {
  coinsSpentInMempool,
  type EsploraClient,
  type EsploraTransaction,
  mapWithConcurrency,
  type OrdClient,
  requestConcurrency,
  transactionHexes,
} from '@saffron/chain'
import {
  type CheckedTransaction,
  type CoinLookup,
  checkPreviousTransactions,
  coinLookup,
  needsPreviousTransaction,
  networks,
  type OwnAddress,
  ownAddressLookup,
  type PlannedOutput,
  planFromTransaction,
  type TransactionPlan,
  transactionOutputs,
  type UsedIndexes,
  type WalletCoins,
} from '@saffron/core'
import {
  type ChangeOutput,
  type CollectedSignatures,
  type MiniscriptNetwork,
  needsLockStartTimes,
  type PsbtRequest,
  paymentIndexOnChain,
  psbtInputsOf,
  type SpendPath,
  scriptPathOf,
  type WalletAnalysis,
} from '@saffron/miniscript'
import { collectSignatures, updatePsbt } from '../engine/engine-client'
import { textOf } from '../error-text'
import type { Proposal } from '../events/proposals'
import { spendContext, type WalletRead } from './wallet-read'

export type ProposalStatus =
  | { kind: 'confirmed'; blockHeight: number }
  | { kind: 'mempool' }
  | { kind: 'replaced'; by: string }
  | { kind: 'cancelled' }
  | { kind: 'conflicted'; spender: string }
  | { kind: 'invalid'; problem: string }
  | { kind: 'collecting' }
  | { kind: 'ready' }

// What this member's own reads make of a proposal that still needs signatures.
export type OpenProposal = {
  pathIndex: number
  path: SpendPath
  checked: CheckedTransaction
  request: PsbtRequest // base rebuild request; psbt is filled when no signatures are posted, updated by collectSignatures otherwise
  funding: ReadonlyMap<string, string> // each wsh coin's funding transaction, by txid
  collected: CollectedSignatures
  skipped: number // signatures events that didn't verify
  signedAt: number | null // the place of the first signatures event that verifies
}

// What this member's own reads make of a proposal in the mempool, checked as the wallet was
// before it went out.
export type BroadcastProposal = { pathIndex: number; checked: CheckedTransaction }

export type ProposalView = {
  proposal: Proposal
  status: ProposalStatus
  outputs: PlannedOutput[]
  open: OpenProposal | null
  signable: OpenProposal | null // open, or cancelled while it still passes the check
  broadcast: BroadcastProposal | null // in the mempool, where one that pays more can replace it
  heldChange: number | null // the change index it could still pay: open, or replaced but signed
  signedAt: number | null
}

// What a replacement starts from: a proposal still open, or one in the mempool.
export function replaceableOf(view: ProposalView): BroadcastProposal | null {
  return view.open ?? view.broadcast
}

export type ViewContext = {
  analysis: WalletAnalysis
  network: MiniscriptNetwork
  read: WalletRead
  esplora: EsploraClient
  ord: OrdClient
}

// Test conflicts against the original read. A replacement can also spend a mempool proposal's coins.
type ProposalContext = ViewContext & { held: CoinLookup; available: CoinLookup }

// A proposal past the checks that need no chain reads, not in a block.
type Look = {
  proposal: Proposal
  pathIndex: number
  path: SpendPath
  outputs: PlannedOutput[]
  mempoolSize: number | null // its virtual size in the mempool, null when it isn't there
}

type Spender = { proposal: Proposal; spent: ReadonlySet<string>; rank: number }

export const unsignablePathMessage =
  "Its spend path can't be completed: a hash lock beside it could replace one of its signatures"
export const unreadableOutputsMessage = 'It pays an output that has no address'
export const foreignCoinsMessage = "It spends coins that aren't this wallet's"

export const sharedChangeMessage =
  'Its change address is the change of another proposal that spends other coins and can still confirm'

// Statuses come from Esplora each time, so nothing about the chain is stored in the wallet's events. At most
// one of the proposals sharing a coin can confirm, which makes a replacement both the fee bump and
// the only way to drop a signed one, even once one is in the mempool. Each proposal is viewed on
// its own first; then the ones that rank highest are taken first, since what they are decides
// what they replace: each coin remembers the best ones that replace.
export async function viewProposals(
  proposals: readonly Proposal[],
  given: ViewContext,
): Promise<ProposalView[]> {
  const context = { ...given, esplora: readingEachTransactionOnce(given.esplora) }
  const firstAt = new Map<string, number>()

  for (const [position, proposal] of proposals.entries()) {
    if (!firstAt.has(proposal.txid)) firstAt.set(proposal.txid, position)
  }

  const looks = await mapWithConcurrency(proposals, requestConcurrency, (proposal) =>
    lookAt(proposal, context),
  )
  const held = coinLookup(given.read.coins)
  const available = await withBroadcastCoins(looks, context, held)
  const indexed = { ...context, held, available }
  const viewed = await mapWithConcurrency(looks, requestConcurrency, async (look) =>
    isView(look) ? look : viewLook(look, indexed),
  )
  const alone = withoutPartialReplacements(viewed, firstAt)
  const views: ProposalView[] = []
  const bestSpenders = new Map<string, Spender[]>()
  const bestCompleteSpenders = new Map<string, Spender[]>()
  const ranked = [...alone.entries()].sort(([, first], [, second]) =>
    compareRanks(rankOf(first, firstAt), rankOf(second, firstAt)),
  )

  for (const [rank, [position, view]] of ranked.entries()) {
    const replacement = replaceableStatuses.has(view.status.kind)
      ? bestReplacement(
          view.proposal,
          view.status.kind === 'ready' ? bestCompleteSpenders : bestSpenders,
        )
      : null
    const seen = replacement ? replacedView(view, replacement.proposal.txid) : view

    if (replaces(seen)) rememberSpender(bestSpenders, view.proposal, rank)
    if (isComplete(seen)) rememberSpender(bestCompleteSpenders, view.proposal, rank)

    views[position] = seen
  }

  return withoutSharedChange(views)
}

// A proposal sharing a coin with one in the mempool, or with one proposed before it that can still
// confirm with the signatures it has, stays open only as a replacement of it, spending every coin
// of it. Otherwise, once it confirms, the rest of that one's coins go free, and a proposal that one
// replaced could confirm beside it. A member's own proposals share coins with an open one only to
// replace it, so this holds back only one built elsewhere. Signed, it can still confirm in place
// of what it conflicts with, so it keeps holding its change.
function withoutPartialReplacements(
  views: ProposalView[],
  firstAt: ReadonlyMap<string, number>,
): ProposalView[] {
  const holders = new Map<string, ProposalView[]>()

  for (const view of views) {
    if (view.status.kind !== 'mempool' && view.signedAt === null) continue

    for (const outpoint of view.proposal.outpoints) {
      const found = holders.get(outpoint)

      if (found) found.push(view)
      else holders.set(outpoint, [view])
    }
  }

  return views.map((view) => {
    if (!view.signable) return view

    const spender = partlyReplaced(view, holders, firstAt)

    if (!spender) return view

    return {
      ...view,
      status: { kind: 'conflicted', spender },
      open: null,
      signable: null,
      heldChange: view.signedAt === null ? null : view.heldChange,
    }
  })
}

function partlyReplaced(
  view: ProposalView,
  holders: ReadonlyMap<string, ProposalView[]>,
  firstAt: ReadonlyMap<string, number>,
): string | null {
  const { txid, outpoints } = view.proposal
  const own = new Set(outpoints)
  const at = firstAt.get(txid) ?? 0
  const checked = new Set<string>([txid])
  const complete = isComplete(view)

  for (const outpoint of outpoints) {
    for (const other of holders.get(outpoint) ?? []) {
      const otherTxid = other.proposal.txid

      // One its signatures complete is held back only by one that is complete too. Copies of a
      // transaction along other paths share its txid, and one of them may be complete.
      if (checked.has(otherTxid) || (complete && !isComplete(other))) continue

      checked.add(otherTxid)

      if (other.status.kind !== 'mempool' && (firstAt.get(otherTxid) ?? 0) > at) continue
      if (other.proposal.outpoints.some((coin) => !own.has(coin))) return otherTxid
    }
  }

  return null
}

type Rank = { onChain: boolean; fee: bigint; firstAt: number }

const replaceableStatuses = new Set<ProposalStatus['kind']>([
  'collecting',
  'ready',
  'cancelled',
  'conflicted',
])

// Proposals sharing a coin rank by what Bitcoin's own replacement rule looks at first: one in a
// block, then the higher fee, so a replacement that pays more ranks above one in the mempool. A
// member without a key can't change what a signed transaction pays, and an honest replacement
// pays more, so the events' order only breaks ties between transactions that pay the same. Copies
// of one transaction pay the same fee, whatever their paths' sizes.
function rankOf(view: ProposalView, firstAt: ReadonlyMap<string, number>): Rank {
  const plan = (view.signable ?? view.broadcast)?.checked.plan

  return {
    onChain: view.status.kind === 'confirmed',
    fee: plan?.fee ?? -1n,
    firstAt: firstAt.get(view.proposal.txid) ?? 0,
  }
}

function compareRanks(first: Rank, second: Rank): number {
  if (first.onChain !== second.onChain) return first.onChain ? -1 : 1
  if (first.fee !== second.fee) return first.fee > second.fee ? -1 : 1

  return first.firstAt - second.firstAt
}

// A proposal sharing a coin replaces one ranked below it once it is on chain, or while it is open
// with a signature that verifies, so a member without a key can't take a signed proposal off the
// list. One replaced in turn doesn't count: an honest replacement spends every coin of the one it
// replaces, so it conflicts with each one below it directly.
function replaces(view: ProposalView): boolean {
  if (view.status.kind === 'confirmed' || view.status.kind === 'mempool') return true

  return view.open !== null && view.open.collected.signatures.length > 0
}

// A proposal whose signatures complete it gives way only to one that is complete too, or already
// out: its signers can broadcast it whatever the list says, so one member's key must not take
// Broadcast from what the others completed, by signing a replacement that pays more, an older
// proposal that spends more than its coins, or one that pays its change address.
function isComplete(view: ProposalView): boolean {
  return ['confirmed', 'mempool', 'ready'].includes(view.status.kind)
}

// A proposal never replaces one with its own txid: that is the same transaction, so either copy
// confirms it. Two spenders with different txids per coin are enough to skip a proposal's own.
function rememberSpender(bestSpenders: Map<string, Spender[]>, proposal: Proposal, rank: number) {
  const spent = new Set(proposal.outpoints)

  for (const outpoint of proposal.outpoints) {
    const spenders = bestSpenders.get(outpoint) ?? []

    if (
      spenders.length === 2 ||
      spenders.some((spender) => spender.proposal.txid === proposal.txid)
    ) {
      continue
    }

    bestSpenders.set(outpoint, [...spenders, { proposal, spent, rank }])
  }
}

// Only one that spends every coin of a proposal replaces it. One spending some of them leaves the
// rest free for another transaction that could confirm beside it, so both stay as they are.
function bestReplacement(
  proposal: Proposal,
  bestSpenders: ReadonlyMap<string, Spender[]>,
): Spender | null {
  const covers = new Map<string, boolean>()
  const spendsEvery = ({ proposal: candidate, spent }: Spender) => {
    const known = covers.get(candidate.txid)

    if (known !== undefined) return known

    const every = proposal.outpoints.every((outpoint) => spent.has(outpoint))

    covers.set(candidate.txid, every)

    return every
  }
  let best: Spender | null = null

  for (const outpoint of proposal.outpoints) {
    const spender = bestSpenders
      .get(outpoint)
      ?.find((candidate) => candidate.proposal.txid !== proposal.txid && spendsEvery(candidate))

    if (spender && (!best || spender.rank < best.rank)) best = spender
  }

  return best
}

// Until its replacement confirms, a replaced proposal can still confirm with the signatures it has,
// so a signed one keeps holding its change. One nobody signed holds nothing, as Saffron holds only
// what it signed.
function replacedView(view: ProposalView, by: string): ProposalView {
  const signedAt = view.open?.signedAt ?? view.signedAt

  return {
    ...view,
    status: { kind: 'replaced', by },
    open: null,
    signable: null,
    heldChange: signedAt === null ? null : (view.open?.checked.changeIndex ?? view.heldChange),
    signedAt,
  }
}

// Two proposals that share no coin could both confirm, so they may not pay the same change
// address. One in the mempool keeps it, then one its signatures complete, then the one signed
// first, then one nobody has signed in the events' order, so a proposal coming back, or signed
// late, can't take a signed one's change. A cancelled one whose change another holder pays can't
// be signed back open.
function withoutSharedChange(views: ProposalView[]): ProposalView[] {
  const holders = new Map<number, ProposalView[]>()
  const checked = [...views]
  const ranked = [...views.entries()].sort(([, first], [, second]) =>
    compareChangePriority(first, second),
  )
  const conflicts = (view: ProposalView, changeIndex: number) =>
    (holders.get(changeIndex) ?? []).some((other) => sharesNoCoin(view, other))

  for (const [position, view] of ranked) {
    if (view.heldChange === null) continue

    if (!conflicts(view, view.heldChange)) {
      holders.set(view.heldChange, [...(holders.get(view.heldChange) ?? []), view])
      continue
    }

    checked[position] = view.open
      ? {
          ...view,
          status: { kind: 'invalid', problem: sharedChangeMessage },
          open: null,
          signable: null,
          heldChange: null,
        }
      : { ...view, heldChange: null }
  }

  for (const [position, view] of checked.entries()) {
    if (view.open || !view.signable) continue

    const { changeIndex } = view.signable.checked

    if (changeIndex !== null && conflicts(view, changeIndex)) {
      checked[position] = { ...view, signable: null }
    }
  }

  return checked
}

function compareChangePriority(first: ProposalView, second: ProposalView): number {
  const standing = (view: ProposalView) => {
    if (view.status.kind === 'mempool') return 0

    return view.status.kind === 'ready' ? 1 : 2
  }
  const signedAt = (view: ProposalView) => view.signedAt ?? Number.MAX_SAFE_INTEGER

  return standing(first) - standing(second) || signedAt(first) - signedAt(second)
}

function sharesNoCoin(first: ProposalView, second: ProposalView): boolean {
  const outpoints = new Set(first.proposal.outpoints)

  return !second.proposal.outpoints.some((outpoint) => outpoints.has(outpoint))
}

// The change indexes that proposals which can still confirm pay.
export function heldChangeIndexes(views: readonly ProposalView[]): number[] {
  return views.flatMap((view) => (view.heldChange === null ? [] : [view.heldChange]))
}

// Checks that need no chain reads run first, so a hostile proposal costs a member at most two
// reads before it shows as invalid. A transaction in the mempool that spends only the wallet's
// coins took the wallet's keys to sign.
async function lookAt(proposal: Proposal, context: ViewContext): Promise<Look | ProposalView> {
  const { analysis, read, esplora } = context
  const outputs = readOutputs(proposal, context)
  const closed = (status: ProposalStatus) => closedView(proposal, outputs ?? [], status)
  const { pathIndex } = proposal
  const path = analysis.paths[pathIndex] as SpendPath

  if (!analysis.signablePaths.includes(pathIndex)) {
    return closed({ kind: 'invalid', problem: unsignablePathMessage })
  }
  if (!outputs) return closed({ kind: 'invalid', problem: unreadableOutputsMessage })

  const onChain = await esplora.transaction(proposal.txid)
  const ownAddress = ownAddressOf(read)

  if (onChain?.inputs.some((input) => input.address === null || !ownAddress(input.address))) {
    return closed({ kind: 'invalid', problem: foreignCoinsMessage })
  }
  if (onChain && onChain.blockHeight !== null) {
    return closed({ kind: 'confirmed', blockHeight: onChain.blockHeight })
  }

  return { proposal, pathIndex, path, outputs, mempoolSize: onChain?.virtualSize ?? null }
}

function isView(look: Look | ProposalView): look is ProposalView {
  return 'status' in look
}

function closedView(
  proposal: Proposal,
  outputs: PlannedOutput[],
  status: ProposalStatus,
): ProposalView {
  return {
    proposal,
    status,
    outputs,
    open: null,
    signable: null,
    broadcast: null,
    heldChange: null,
    signedAt: null,
  }
}

// Esplora's coins leave out the ones a transaction in the mempool spends, which a proposal paying
// more can still spend.
async function withBroadcastCoins(
  looks: readonly (Look | ProposalView)[],
  { analysis, network, read, esplora, ord }: ViewContext,
  held: CoinLookup,
): Promise<CoinLookup> {
  const outpoints = looks.flatMap((look) =>
    !isView(look) && look.mempoolSize !== null
      ? look.proposal.outpoints.filter((outpoint) => !held(outpoint))
      : [],
  )

  if (outpoints.length === 0) return held

  const spent = await coinsSpentInMempool({ esplora, ord }, outpoints, {
    addresses: read.coinAddresses,
    tipHeight: read.tipHeight,
    readsLockStarts: needsLockStartTimes(analysis),
    network: networks[network],
  })

  const spentAt = coinLookup(spent)
  return (outpoint) => spentAt(outpoint) ?? held(outpoint)
}

// A proposal in the mempool holds the change it pays, even when the wallet was read before it
// went out or it fails the check. One missing a coin that a proposal in the mempool spends stays open only as a
// replacement of it that passes the check. A replacement drafted before that one went out shares
// its change, so it fails the check and shows as conflicted, or as replaced when that one spends
// every coin of it.
async function viewLook(look: Look, context: ProposalContext): Promise<ProposalView> {
  const { proposal, pathIndex, path, outputs, mempoolSize } = look
  const closed = (status: ProposalStatus) => closedView(proposal, outputs, status)

  if (mempoolSize !== null) {
    return {
      ...closed({ kind: 'mempool' }),
      broadcast: checkBroadcast(look, mempoolSize, context),
      heldChange: paidChange(outputs, context.read)[0] ?? null,
    }
  }

  const [spender, open] = await Promise.all([
    missingCoinSpender(proposal, context.held, context.esplora),
    openProposal(proposal, pathIndex, path, context),
  ])

  if (spender && typeof open === 'string') return closed({ kind: 'conflicted', spender })
  if (typeof open === 'string') return closed({ kind: 'invalid', problem: open })

  // A cancel counts only while no signature verifies, whenever that signature came: a signer
  // whose wallet already signed would otherwise see its change held by nothing. Signing a
  // cancelled one reopens it.
  if (proposal.cancelled && open.signedAt === null) {
    return { ...closed({ kind: 'cancelled' }), outputs: open.checked.plan.outputs, signable: open }
  }

  return {
    proposal,
    status: { kind: open.collected.complete ? 'ready' : 'collecting' },
    outputs: open.checked.plan.outputs,
    open,
    signable: open,
    broadcast: null,
    heldChange: open.checked.changeIndex,
    signedAt: open.signedAt,
  }
}

// A transaction in the mempool has used its own change address, so the check takes that address
// as unused. It pays for the size it has there, which a copy along a path with a smaller witness
// makes smaller than this copy's estimate. One that fails the check can't be replaced from here.
function checkBroadcast(
  { proposal, pathIndex, path, outputs }: Look,
  virtualSize: number,
  context: ProposalContext,
): BroadcastProposal | null {
  const { read } = context
  const paid = new Set(paidChange(outputs, read))
  const before = {
    ...read,
    used: { ...read.used, change: read.used.change.filter((index) => !paid.has(index)) },
  }
  const checked = checkProposal(proposal, path, { ...context, read: before })

  if (typeof checked === 'string') return null

  const feeRate = Number(checked.plan.fee) / virtualSize

  return { pathIndex, checked: { ...checked, plan: { ...checked.plan, virtualSize, feeRate } } }
}

function paidChange(outputs: readonly PlannedOutput[], read: WalletRead): number[] {
  const ownAddress = ownAddressOf(read)

  return outputs.flatMap((output) => {
    const own = ownAddress(output.address)

    return own?.role === 'change' ? [own.index] : []
  })
}

// What it pays, with the wallet's own change marked; null when an output has no address.
function readOutputs(proposal: Proposal, { network, read }: ViewContext): PlannedOutput[] | null {
  const ownAddress = ownAddressOf(read)

  try {
    return transactionOutputs(proposal.transaction, networks[network]).map((output) => ({
      ...output,
      kind: ownAddress(output.address)?.role === 'change' ? 'change' : 'recipient',
    }))
  } catch {
    return null
  }
}

// Copies of one transaction along other paths, and coins of one funding transaction, read it once
// per view.
function readingEachTransactionOnce(esplora: EsploraClient): EsploraClient {
  const reads = new Map<string, Promise<EsploraTransaction | null>>()
  const hexReads = new Map<string, Promise<string>>()
  const spenderReads = new Map<string, ReturnType<EsploraClient['outputSpenders']>>()

  return {
    ...esplora,
    transaction(txid) {
      const read = reads.get(txid) ?? esplora.transaction(txid)

      reads.set(txid, read)

      return read
    },
    transactionHex(txid) {
      const read = hexReads.get(txid) ?? esplora.transactionHex(txid)

      hexReads.set(txid, read)

      return read
    },
    outputSpenders(outpoints) {
      if (outpoints.length !== 1) return esplora.outputSpenders(outpoints)

      const only = outpoints[0] as string
      const read = spenderReads.get(only) ?? esplora.outputSpenders(outpoints)

      spenderReads.set(only, read)

      return read
    },
  }
}

// A coin missing from this member's read is either spent already or not the wallet's.
async function missingCoinSpender(
  proposal: Proposal,
  held: CoinLookup,
  esplora: EsploraClient,
): Promise<string | null> {
  const missing = proposal.outpoints.find((outpoint) => !held(outpoint))

  if (!missing) return null

  const spender = (await esplora.outputSpenders([missing])).get(missing)

  return spender && spender.txid !== proposal.txid ? spender.txid : null
}

// The check Saffron runs, against this member's own read, without chain reads. The form runs it
// on its own proposals too, so nothing is posted that this check refuses.
export function checkTransaction(
  transactionHex: string,
  path: SpendPath,
  read: WalletRead,
  network: MiniscriptNetwork,
  coins: WalletCoins = read.coins,
): CheckedTransaction {
  return planFromTransaction({
    transactionHex,
    coins,
    path: scriptPathOf(path),
    context: spendContext(read),
    network: networks[network],
    ownAddress: ownAddressOf(read),
  })
}

// A view looks up addresses for every proposal, so each read builds its lookup once.
const ownAddressLookups = new WeakMap<UsedIndexes, (address: string) => OwnAddress | null>()

export function ownAddressOf(read: WalletRead): (address: string) => OwnAddress | null {
  const known = ownAddressLookups.get(read.used)

  if (known) return known

  const lookup = ownAddressLookup(read.addresses, read.used)

  ownAddressLookups.set(read.used, lookup)

  return lookup
}

// A problem with the proposal comes back as text.
function checkProposal(
  proposal: Proposal,
  path: SpendPath,
  { network, read, available }: ProposalContext,
): CheckedTransaction | string {
  try {
    return checkTransaction(proposal.transaction, path, read, network, available)
  } catch (error) {
    return textOf(error)
  }
}

// A problem with the proposal itself comes back as text; a failed read throws.
async function openProposal(
  proposal: Proposal,
  pathIndex: number,
  path: SpendPath,
  context: ProposalContext,
): Promise<OpenProposal | string> {
  const { analysis, network, esplora } = context
  const checked = checkProposal(proposal, path, context)

  if (typeof checked === 'string') return checked

  const { plan } = checked
  const change = changeOutputOf(checked)
  const baseRequest: PsbtRequest = {
    descriptor: analysis.descriptor,
    network,
    path,
    inputs: psbtInputsOf(plan.inputs, analysis.checksum),
    ...(change && { change }),
    psbt: plan.psbtBase64,
  }
  const [funding, { request, collected }] = await Promise.all([
    fundingOf(plan, esplora),
    collectedOf(baseRequest, proposal),
  ])
  const counted = proposal.signatures.filter((_, index) => collected.counted[index])

  return {
    pathIndex,
    path,
    checked,
    request,
    funding,
    collected,
    skipped: proposal.signatures.length - counted.length,
    signedAt: counted[0]?.at ?? null,
  }
}

// Each signatures event counts only when every signature in it verifies. With signatures posted,
// collectSignatures updates the base PSBT itself, avoiding a separate updatePsbt call.
async function collectedOf(
  baseRequest: PsbtRequest,
  { signatures }: Proposal,
): Promise<{ request: PsbtRequest; collected: CollectedSignatures }> {
  if (signatures.length === 0) {
    const psbt = await updatePsbt(baseRequest)

    return {
      request: { ...baseRequest, psbt },
      collected: { psbt, signatures: [], complete: false, counted: [] },
    }
  }

  const collected = await collectSignatures({
    ...baseRequest,
    psbts: [],
    signatures: [],
    events: signatures.map((posted) => posted.signatures),
  })

  return { request: baseRequest, collected }
}

// Where the change goes, so the engine marks it in the PSBT for hardware signers.
function changeOutputOf({ plan, changeIndex }: CheckedTransaction): ChangeOutput | null {
  const outputIndex = plan.outputs.findIndex((output) => output.kind === 'change')

  if (changeIndex === null || outputIndex === -1) return null

  return { outputIndex, index: paymentIndexOnChain('change', changeIndex) }
}

// Checked once each, and attached only to a PSBT that leaves for another signer
// (proposal-actions), since each of its inputs carries a copy.
async function fundingOf(
  plan: TransactionPlan,
  esplora: EsploraClient,
): Promise<ReadonlyMap<string, string>> {
  const txids = plan.inputs.filter(needsPreviousTransaction).map((utxo) => utxo.txid)
  const funding = await transactionHexes(esplora, txids)

  checkPreviousTransactions(plan.inputs, funding)

  return funding
}
