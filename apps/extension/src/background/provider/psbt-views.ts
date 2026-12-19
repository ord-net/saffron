import { type ChainTip, feeRateOf, type SpentInscriptions } from '@saffron/core'
import type {
  ApprovalPsbt,
  ApprovalView,
  LedgerPsbtApproval,
  SpentInscriptionNames,
} from '../../shared/approval-types'
import type { WalletNetwork } from '../../shared/wallet-types'
import { psbtLedgerApproval } from '../services/ledger-signing'
import { type ReviewedPsbt, reviewSitePsbts, type SitePsbtRequest } from '../services/psbt-signing'
import { type BroadcastReview, reviewBroadcast } from '../services/site-broadcast'
import { siteWindow } from '../services/site-window'
import { staleError } from '../services/stale-review'
import { walletLayout } from '../services/wallet-addresses'
import type { WalletRecord } from '../state/wallet-state'
import { siteProblemOf } from './site-problems'

type PsbtView = Extract<ApprovalView, { kind: 'sign-psbt' }>
type BroadcastView = Extract<ApprovalView, { kind: 'broadcast' }>

// A PSBT Saffron won't sign shows its reason alone, with its code.
export async function reviewedOrRefused(
  record: WalletRecord,
  network: WalletNetwork,
  requests: readonly SitePsbtRequest[],
  forBroadcast: boolean,
  maximumAgeMilliseconds?: number,
  precomputedListing?: readonly string[] | null,
  shownTip?: ChainTip,
): Promise<ReviewedPsbt[]> {
  return reviewSitePsbts(
    record,
    network,
    requests,
    forBroadcast,
    maximumAgeMilliseconds,
    precomputedListing,
    shownTip,
  ).catch((error: unknown) => {
    throw siteProblemOf(error)
  })
}

// An input that ord had not indexed when the window opened may now have known inscriptions. The
// review again takes the tip the window was reviewed at: a lock time reached since changes nothing
// the user approved.
export async function recheckIncompleteAssets(
  record: WalletRecord,
  reviewed: ReviewedPsbt[],
  shown: PsbtView,
): Promise<ReviewedPsbt[]> {
  const pendingOwn = reviewed.some(
    ({ site }) =>
      site.signing.some(({ coin }) => !coin.indexed) ||
      site.otherInputs.some(({ coin }) => coin?.indexed === false),
  )
  const pendingOther = reviewed.some(
    ({ batchInputSources, previousOutputs }) =>
      batchInputSources ||
      [...previousOutputs.values()].some(({ inscriptions }) => inscriptions === null),
  )
  if (!pendingOwn && !pendingOther) return reviewed

  const current = await reviewedOrRefused(
    record,
    shown.network,
    reviewed.map(({ request }) => request),
    shown.broadcasts,
    pendingOwn ? 0 : undefined,
    undefined,
    reviewed[0]?.tip,
  )
  if (JSON.stringify(current.map(approvalPsbt)) !== JSON.stringify(shown.psbts)) {
    throw staleError('The PSBT review changed while this window was open.', siteWindow)
  }
  return current
}

// So does a transaction Saffron can't review for broadcasting.
export async function broadcastOrRefused(
  ...args: Parameters<typeof reviewBroadcast>
): Promise<BroadcastReview> {
  return reviewBroadcast(...args).catch((error: unknown) => {
    throw siteProblemOf(error)
  })
}

export function psbtView(
  origin: string,
  record: WalletRecord,
  network: WalletNetwork,
  reviewed: readonly ReviewedPsbt[],
  broadcasts: boolean,
): PsbtView {
  const ledger =
    record.kind === 'ledger' ? ledgerApprovalOrRefused(record, network, reviewed) : null

  return {
    kind: 'sign-psbt',
    origin,
    network,
    walletId: record.id,
    walletName: record.name,
    layout: walletLayout(record),
    psbts: reviewed.map(approvalPsbt),
    broadcasts,
    ledger,
    problem: null,
  }
}

function ledgerApprovalOrRefused(
  ...args: Parameters<typeof psbtLedgerApproval>
): LedgerPsbtApproval {
  try {
    return psbtLedgerApproval(...args)
  } catch (error) {
    throw siteProblemOf(error)
  }
}

export function broadcastView(
  origin: string,
  record: WalletRecord,
  network: WalletNetwork,
  review: BroadcastReview,
): BroadcastView {
  return {
    kind: 'broadcast',
    origin,
    network,
    walletId: record.id,
    walletName: record.name,
    txid: review.txid,
    outputs: review.outputs.map((output) => ({ ...output, value: output.value.toString() })),
    spendsOwn: review.ownOutpoints.length > 0,
    fee: review.paid ? { amount: review.paid.fee.toString(), rate: feeRateOf(review.paid) } : null,
    inscriptionWarnings: review.inscriptionWarnings,
    inscriptionTransfers: review.inscriptionTransfers,
    problem: null,
  }
}

function approvalPsbt({
  review,
  sharesInput,
  batchInputSources,
  named,
}: ReviewedPsbt): ApprovalPsbt {
  const namedCoin = (spent: SpentInscriptions): SpentInscriptionNames => ({
    ...spent,
    inscriptions: spent.inscriptions.map(named),
  })

  return {
    txid: review.txid,
    commitment: review.commitment,
    sharesInput,
    ...(batchInputSources && { batchInputSources }),
    inputs: review.inputs.map((input) => ({ ...input, value: input.value?.toString() ?? null })),
    outputs: review.outputs.map((output) => ({
      ...output,
      value: output.value.toString(),
      inscriptions: output.inscriptions.map(named),
    })),
    listings: review.listings.map(
      ({ outpoint, value, inscriptions, inscriptionCount, payment }) => ({
        outpoint,
        value: value.toString(),
        inscriptions: inscriptions.map(named),
        inscriptionCount,
        payment: { address: payment.address, value: payment.value.toString(), own: payment.own },
      }),
    ),
    fee: review.fee?.toString() ?? null,
    feeRate: review.feeRate,
    leaving: review.leaving?.toString() ?? null,
    atRiskInscriptions: review.atRiskInscriptions.map(namedCoin),
    leavingInscriptions: review.leavingInscriptions.map(namedCoin),
    possibleParents: review.possibleParents.map(namedCoin),
    unprotectedInscriptions: review.unprotectedInscriptions.map(namedCoin),
    ownNotices: review.ownNotices,
    dangerNotices: review.dangerNotices,
    otherNotices: review.otherNotices,
  }
}
