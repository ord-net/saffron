import {
  broadcastTransaction,
  feeTookAssetSats,
  type InputSignature,
  networks,
  outpointOf,
  type ProtectionContext,
  type SignedTransaction,
  signPlan,
  type TransactionPlan,
  UnknownBroadcastError,
} from '@saffron/core'
import { sessionKeys } from '../../shared/storage-keys'
import { maximumSyncAgeMilliseconds } from '../../shared/sync-age'
import type {
  BumpRequest,
  ConsolidationRequest,
  LedgerSigningRequest,
  SendPreview,
  SendReadAhead,
  WalletNetwork,
} from '../../shared/wallet-types'
import { requireActiveSite } from '../provider/connections'
import { loadWalletState, updateAccountState } from '../state/state-store'
import {
  type AccountState,
  accountStateFor,
  addressBookFor,
  nextChangeIndex,
  type SentTransaction,
  sentLimit,
  type WalletRecord,
} from '../state/wallet-state'
import { decodeBigintJson, encodeBigintJson } from '../storage/bigint-json'
import { readStorage, removeStorage, writeSession } from '../storage/extension-storage'
import { requireExternalContacts } from './address-book'
import { ownAddressesForAccount } from './address-discovery'
import { chainClients } from './chain-clients'
import { lockedMeanwhileProblem, spendsLockedCoin } from './coin-control'
import { endpointGeneration } from './endpoints'
import { planCancel, planChild, planConsolidation, planSpeedUp } from './fee-bumps'
import { inscriptionNamer } from './inscription-names'
import { ledgerSignedTransaction, ledgerSigningRequest } from './ledger-signing'
import { reserveLocalPayouts } from './local-payouts'
import { signMiniscriptSend } from './miniscript-signing'
import { ordinalsIndexes } from './ordinals-addresses'
import { recordPendingSpends, type SpendScope, spentElsewhere } from './pending-spends'
import { planReadsPreviousTransaction } from './previous-transactions'
import {
  checkRecipient,
  contactRecipient,
  needsRecipientCheck,
  type RecipientSources,
} from './recipient-check'
import {
  maximumBitcoinSend,
  type PlanToReview,
  planBitcoinSend,
  planInscriptionSend,
  planRefresh,
} from './send-plans'
import { reviewedRecipients, toSendPreview } from './send-preview'
import { requireSameSession, requireSession, watchForLock } from './session'
import { coinKeys, wipeKeys } from './signing-keys'
import { type ReviewPlace, StaleReviewError, staleError } from './stale-review'
import { invalidateSync, readTransaction, recentSyncResult, type SyncResult } from './sync'
import { requireActiveWalletState } from './wallets'

export type RequireSiteGrant = () => Promise<unknown>

export type PendingPlan = {
  planId: string
  walletId: string
  network: WalletNetwork
  createdAt: number
  plan: TransactionPlan
  changeIndex: number | null
  keepsChange: boolean // its change pays where the send it replaces paid its own (PlanToReview)
  returnIndex: number | null // the fresh change a child takes its coin back to, before changeIndex
  pathIndex: number | null // the miniscript spend path the plan was built for
  preimages: string[] // the path's secrets, until a broadcast, a cancel, the next review or a lock
  needsRecipientCheck: boolean // this plan's own acknowledgement, which no other send shares
  replacing: string | null // the send a speed up or cancel replaces, whose coins it spends again
  paysFor: string | null // the unconfirmed transaction whose fee this pays too, until a block takes it
  change: number | null // the output paying the wallet's change
  confirmedOutpoints: string[] // coins it may spend though locked (PlanToReview)
}

// The popup's plan whose broadcast got no answer, and the words that said so.
type UnansweredPlan = { planId: string; message: string }

export const popupReview: ReviewPlace = { drop: cancelSend, again: 'Review it again.' }

export const changeMovedMessage = 'Your next change address changed since you reviewed this send.'
export const spentMeanwhileMessage = 'A coin this spends went out in another send meanwhile.'
export const parentGoneMessage =
  'The transaction this pays for is no longer waiting for a block, so its fee is no longer needed.'

// Where to look before sending again, after a broadcast that may have gone out.
export const checkActivityFirst = 'Check Activity in Saffron before sending it again.'

export const expiredMessage = 'This send expired.'
export const uncheckedRecipientMessage = 'Check the recipient, then confirm that you did.'
export const planLifetimeMilliseconds = 10 * 60_000

export async function prepareBitcoinSend(
  options: Parameters<typeof planBitcoinSend>[1],
): Promise<SendPreview> {
  const sync = await recentSyncResult(maximumSyncAgeMilliseconds)

  return storePendingPlan(sync, await planBitcoinSend(sync, options))
}

// What Max would send, for the form to show while the user sets the fee.
export async function maximumBitcoin(
  options: Parameters<typeof maximumBitcoinSend>[1],
): Promise<{ amount: string | null }> {
  const sync = await recentSyncResult(maximumSyncAgeMilliseconds)
  const amount = await maximumBitcoinSend(sync, options)

  return { amount: amount === null ? null : amount.toString() }
}

// Builds the send Review of the form would, and keeps nothing of it, so the funding transactions
// Review reads are read already (`fetchPreviousTransactions`). It builds nothing for a wallet
// without a coin whose funding transaction a plan reads, as one of Taproot or miniscript coins
// alone. A form's secrets stay with it: Review checks them.
export async function readAheadSend(request: SendReadAhead): Promise<void> {
  const sync = await recentSyncResult(maximumSyncAgeMilliseconds)

  if (!sync.utxos.some(planReadsPreviousTransaction)) return

  if (request.kind === 'bitcoin') {
    await planBitcoinSend(sync, { ...request, preimages: null }, true)

    return
  }

  await planInscriptionSend(sync, { ...request, preimages: null }, 'user', true)
}

export async function prepareRefresh(
  options: Parameters<typeof planRefresh>[1],
): Promise<SendPreview> {
  const sync = await recentSyncResult(maximumSyncAgeMilliseconds)

  return storePendingPlan(sync, await planRefresh(sync, options))
}

export async function prepareSpeedUp(request: BumpRequest): Promise<SendPreview> {
  const sync = await recentSyncResult(maximumSyncAgeMilliseconds)

  return storePendingPlan(sync, await planSpeedUp(sync, request))
}

export async function prepareCancel(request: BumpRequest): Promise<SendPreview> {
  const sync = await recentSyncResult(maximumSyncAgeMilliseconds)

  return storePendingPlan(sync, await planCancel(sync, request))
}

export async function prepareChild(request: BumpRequest): Promise<SendPreview> {
  const sync = await recentSyncResult(maximumSyncAgeMilliseconds)

  return storePendingPlan(sync, await planChild(sync, request))
}

export async function prepareConsolidation(request: ConsolidationRequest): Promise<SendPreview> {
  const sync = await recentSyncResult(maximumSyncAgeMilliseconds)

  return storePendingPlan(sync, await planConsolidation(sync, request))
}

export async function prepareInscriptionSend(
  options: Parameters<typeof planInscriptionSend>[1],
): Promise<SendPreview> {
  const sync = await recentSyncResult(maximumSyncAgeMilliseconds)

  return storePendingPlan(sync, await planInscriptionSend(sync, options, 'user'))
}

// What a Ledger signs for the reviewed plan. The device takes a while, so confirmSend checks the
// plan again when the signatures come back.
export async function prepareLedgerSigning(
  planId: string,
  recipientChecked: boolean,
): Promise<LedgerSigningRequest> {
  const { pending, record } = await confirmablePlan(planId, recipientChecked)

  if (record.kind !== 'ledger') throw new Error('Only a Ledger wallet signs on a Ledger')

  return ledgerSigningRequest(record, pending)
}

export async function confirmSend(
  planId: string,
  recipientChecked = false,
  signatures: readonly InputSignature[] | null = null,
): Promise<{ txid: string }> {
  const lockedSince = watchForLock()
  const servers = endpointGeneration()
  const requireServers = () => {
    if (servers !== endpointGeneration()) throw staleError(expiredMessage, popupReview)
  }
  const { pending, record } = await confirmablePlan(planId, recipientChecked)
  const txid = await confirmPlan(record, pending, signatures, lockedSince, requireServers).catch(
    async (error: unknown) => {
      if (error instanceof UnknownBroadcastError) {
        const unanswered: UnansweredPlan = { planId, message: error.message }

        await Promise.allSettled([writeSession(sessionKeys.unansweredPlan, unanswered)])
      }

      return refusePlan(planId, error)
    },
  )

  // The popup may have closed while this ran, and must not reopen on a review that went out.
  await removeStorage('session', [sessionKeys.pendingPlan, sessionKeys.popupMemory]).catch(
    () => undefined,
  )

  return { txid }
}

// Signs and broadcasts a plan that passed confirmableWallet, then records what it spent.
export async function confirmPlan(
  record: WalletRecord,
  pending: PendingPlan,
  signatures: readonly InputSignature[] | null,
  lockedSince: () => boolean,
  requireServers: () => void,
  origin?: string,
): Promise<string> {
  requireSameSession(lockedSince)
  requireServers()
  const requireGrant =
    origin === undefined
      ? undefined
      : () => requireActiveSite(pending.walletId, pending.network, origin, inputsToCheck(pending))
  const signed =
    record.kind === 'miniscript'
      ? await signMiniscriptSend(record, pending, lockedSince, requireGrant)
      : record.kind === 'ledger'
        ? ledgerSignedTransaction(pending, signatures)
        : await signWithWallet(record, pending, lockedSince, requireGrant)

  const { esplora } = await chainClients(pending.network)
  await reserveLocalPayouts(pending.network, pending.plan.outputs, lockedSince)
  if (requireGrant) await requireGrant()
  else {
    const { state, record: active } = await requireActiveWalletState()
    if (active.id !== record.id) throw staleError('The active wallet changed.', popupReview)
    await requireNoNewLocks(
      pending,
      accountStateFor(state, active.id, pending.network),
      popupReview,
    )
  }
  requireSameSession(lockedSince)
  requireServers()
  await broadcastTransaction(esplora, signed, checkActivityFirst)
  await recordSpends(pending, signed.txid)

  return signed.txid
}

// The popup's plan, once confirmableWallet finds it current.
async function confirmablePlan(
  planId: string,
  recipientChecked: boolean,
): Promise<{ pending: PendingPlan; record: WalletRecord }> {
  try {
    const pending = await readPendingPlan()

    if (!pending || pending.planId !== planId) throw staleError(expiredMessage, popupReview)

    return { pending, record: await confirmableWallet(pending, recipientChecked, popupReview) }
  } catch (error) {
    return refusePlan(planId, error)
  }
}

// A stale plan whose broadcast went unanswered may have gone out. Asking the user to review
// it again could pay twice, even when it went stale during confirmation.
async function refusePlan(planId: string, error: unknown): Promise<never> {
  if (!(error instanceof StaleReviewError)) throw error

  const unanswered = await readStorage<UnansweredPlan>('session', sessionKeys.unansweredPlan)

  throw unanswered?.planId === planId ? new UnknownBroadcastError(unanswered.message) : error
}

// A reviewed plan signs only while it is fresh, for the active wallet it was built for, with no
// coin another send spent or the user locked meanwhile and each fresh change index it takes still
// next, and once the user checked the recipient if it needed that.
export async function confirmableWallet(
  pending: PendingPlan,
  recipientChecked: boolean,
  place: ReviewPlace,
): Promise<WalletRecord> {
  if (pending.needsRecipientCheck && !recipientChecked) throw new Error(uncheckedRecipientMessage)
  await requireFreshPlan(pending.createdAt, place)

  const { state, record } = await requireActiveWalletState()

  if (record.id !== pending.walletId) throw staleError('The active wallet changed.', place)

  const accountState = accountStateFor(state, pending.walletId, pending.network)

  await requireUnspentCoins(pending, place)
  await requireNoNewLocks(pending, accountState, place)
  await requireNextChangeIndex(pending, accountState, place)
  await requireParentWaiting(pending, place)

  return record
}

export async function requireFreshPlan(createdAt: number, place: ReviewPlace): Promise<void> {
  if (Date.now() - createdAt > planLifetimeMilliseconds) {
    await place.drop()
    throw staleError(expiredMessage, place)
  }
}

export async function cancelSend(): Promise<void> {
  await removeStorage('session', sessionKeys.pendingPlan)
}

async function signWithWallet(
  record: WalletRecord,
  pending: PendingPlan,
  lockedSince: () => boolean,
  requireGrant?: RequireSiteGrant,
): Promise<SignedTransaction> {
  const privateKeys = await coinKeys(record, pending.plan.inputs)
  try {
    if (requireGrant) await requireGrant()
    requireSameSession(lockedSince)
    return signPlan(pending.plan, privateKeys, networks[pending.network])
  } finally {
    wipeKeys(privateKeys)
  }
}

async function requireUnspentCoins(pending: PendingPlan, place: ReviewPlace): Promise<void> {
  const outpoints = pending.plan.inputs.map(outpointOf)

  if (!(await spentElsewhere(scopeOf(pending), outpoints, pending.replacing))) return

  await place.drop()
  throw staleError(spentMeanwhileMessage, place)
}

function inputsToCheck(pending: PendingPlan): string[] {
  const confirmed = new Set(pending.confirmedOutpoints)
  return pending.plan.inputs.map(outpointOf).filter((outpoint) => !confirmed.has(outpoint))
}

// Changing a lock drops the popup's review, but not one built across the change, nor a site's.
async function requireNoNewLocks(
  pending: PendingPlan,
  accountState: AccountState,
  place: ReviewPlace,
): Promise<void> {
  if (!spendsLockedCoin(accountState, inputsToCheck(pending))) return

  await place.drop()
  throw staleError(lockedMeanwhileProblem, place)
}

// A block may take the parent while the user reviews, or signs on a Ledger, and the fee that paid
// for it would then go to miners for nothing.
async function requireParentWaiting(pending: PendingPlan, place: ReviewPlace): Promise<void> {
  if (pending.paysFor === null) return

  const parent = await readTransaction(pending.network, pending.paysFor)

  if (parent && parent.blockHeight === null) return

  await place.drop()
  throw staleError(parentGoneMessage, place)
}

// A sync or another send since the review may have taken a change address.
// Each one a plan takes must still be the next free after the last.
async function requireNextChangeIndex(
  pending: PendingPlan,
  accountState: AccountState,
  place: ReviewPlace,
): Promise<void> {
  const taken = takenChangeIndexes(pending)

  if (taken.length === 0) return

  const free = taken.every(
    (index, position) => index === nextChangeIndex(accountState, taken[position - 1] ?? null),
  )

  if (free) return

  await place.drop()
  throw staleError(changeMovedMessage, place)
}

// Fresh change a plan pays, lowest first: a child's coin's, then its change's, unless that goes where
// the send it replaces paid its own.
function takenChangeIndexes(pending: PendingPlan): number[] {
  const change = pending.keepsChange ? null : pending.changeIndex

  return [pending.returnIndex, change].filter((index) => index !== null)
}

// The transaction is out, so nothing recorded after it may fail the send.
async function recordSpends(pending: PendingPlan, txid: string): Promise<void> {
  const scope = scopeOf(pending)
  const reservedIndex = takenChangeIndexes(pending).at(-1) ?? null

  await Promise.allSettled([
    recordPendingSpends(scope, txid, pending.plan.inputs.map(outpointOf)),
    recordAccountSend(scope, pending, txid, reservedIndex),
  ])
  invalidateSync()
}

// Reserves the taken change index and records the send in a single sealed wallet-state write.
// A replaced send stays, marked, so Activity offers it no bump while Esplora still lists it.
async function recordAccountSend(
  scope: SpendScope,
  pending: PendingPlan,
  txid: string,
  reservedIndex: number | null,
): Promise<void> {
  await updateAccountState(scope.walletId, scope.network, (current) => ({
    ...current,
    ...(reservedIndex !== null && {
      reservedChangeIndex: Math.max(current.reservedChangeIndex, reservedIndex),
    }),
    sent: [
      ...current.sent.map((sent) =>
        sent.txid === pending.replacing ? { ...sent, replaced: true } : sent,
      ),
      sentEntry(pending, txid, { lockedOutpoints: new Set(current.lockedOutpoints) }),
    ].slice(-sentLimit),
  }))
}

function sentEntry(
  { plan, change, paysFor }: PendingPlan,
  txid: string,
  context: ProtectionContext,
): SentTransaction {
  return {
    txid,
    change,
    ...(paysFor !== null && { paysFor }),
    ...(feeTookAssetSats(plan, context) && { feeTookAssetSats: true }),
  }
}

// The wallet's change, always a plan's last output: the change output, or a refresh's one output
// to fresh change.
function changeOutputOf(
  sync: SyncResult,
  plan: TransactionPlan,
  changeIndex: number | null,
): number | null {
  const last = plan.outputs.length - 1
  const output = plan.outputs[last]

  if (!output) return null
  if (output.kind === 'change') return last
  if (changeIndex === null) return null

  return output.address === sync.addresses.payment('change', changeIndex).address ? last : null
}

async function storePendingPlan(sync: SyncResult, toReview: PlanToReview): Promise<SendPreview> {
  const { pending, preview } = await pendingPlanOf(sync, toReview)
  // A Ledger or legacy input already carries its stripped funding transaction in the PSBT.
  const compact: PendingPlan = pending.plan.inputs.some((input) => input.previousTransactionHex)
    ? {
        ...pending,
        plan: {
          ...pending.plan,
          inputs: pending.plan.inputs.map(({ previousTransactionHex: _hex, ...input }) => input),
        },
      }
    : pending

  // A lock that holds since the reads above, or one while this is written, must not leave the
  // plan, and any secrets, behind it.
  const lockedSince = watchForLock()

  await requireSession()
  // An endpoint change drops the stored plan. A review still being built must not put it back.
  if (sync.endpointGeneration !== endpointGeneration())
    throw staleError(expiredMessage, popupReview)
  await writeSession(sessionKeys.pendingPlan, encodeBigintJson(compact))

  if (!lockedSince() && sync.endpointGeneration === endpointGeneration()) return preview

  await cancelSend()
  requireSameSession(lockedSince)
  throw staleError(expiredMessage, popupReview)
}

// The plan as a review shows it, and as it is kept until confirmed.
export async function pendingPlanOf(
  sync: SyncResult,
  {
    plan,
    changeIndex,
    keepsChange,
    returnIndex,
    choice,
    preimages,
    picked,
    paysFor,
    bump,
    confirmedOutpoints,
  }: PlanToReview,
): Promise<{ pending: PendingPlan; preview: SendPreview }> {
  const state = await loadWalletState()
  const accountState = accountStateFor(state, sync.walletId, sync.network)
  const contacts = bump === null ? addressBookFor(state, sync.network) : []
  const exactRecipients = new Set<string>()
  const recipientSources: RecipientSources = {
    addresses: sync.addresses,
    account: accountState,
    ownAddress: await ownAddressesForAccount(sync.addresses, accountState, {
      addresses: new Set(reviewedRecipients(plan, bump).map((output) => output.address)),
      network: networks[sync.network],
    }),
    listedOrdinals: ordinalsIndexes(accountState),
    pastRecipients: sync.pastRecipients,
    matchContact: (recipient) => contactRecipient(recipient, contacts, exactRecipients),
  }
  const preview = toSendPreview(
    crypto.randomUUID(),
    plan,
    { choice, picked, bump },
    (recipient) => checkRecipient(recipient, recipientSources),
    inscriptionNamer(sync.snapshot),
  )
  await requireExternalContacts(exactRecipients, state, sync.network)

  const pending: PendingPlan = {
    planId: preview.planId,
    walletId: sync.walletId,
    network: sync.network,
    createdAt: Date.now(),
    plan,
    changeIndex,
    keepsChange,
    returnIndex,
    pathIndex: choice?.pathIndex ?? null,
    preimages,
    // A bump pays the recipients the send it replaces already paid, or the wallet itself.
    needsRecipientCheck:
      bump === null && needsRecipientCheck(preview.recipientCheck, preview.kind, preview.spendPath),
    replacing: bump?.kind === 'speed-up' || bump?.kind === 'cancel' ? bump.txid : null,
    paysFor,
    change: changeOutputOf(sync, plan, changeIndex),
    confirmedOutpoints,
  }

  return { pending, preview: { ...preview, needsRecipientCheck: pending.needsRecipientCheck } }
}

async function readPendingPlan(): Promise<PendingPlan | null> {
  const encoded = await readStorage<string>('session', sessionKeys.pendingPlan)

  return encoded ? decodeBigintJson<PendingPlan>(encoded) : null
}

function scopeOf(source: { walletId: string; network: WalletNetwork }): SpendScope {
  return { walletId: source.walletId, network: source.network }
}
