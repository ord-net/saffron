import { completesTransaction, networks, readPsbt } from '@saffron/core'
import type { CommonRequests } from '@saffron/provider'
import { hex } from '@scure/base'
import { buildNetwork } from '../../config/network'
import { listingOutpoints, type ReviewedPsbt, signReviewedPsbts } from '../services/psbt-signing'
import { requireSameSession, watchForLock } from '../services/session'
import { type BroadcastReview, broadcastForSite, reviewBroadcast } from '../services/site-broadcast'
import { siteWindow } from '../services/site-window'
import { staleError } from '../services/stale-review'
import { RequestProblem, requestApproval } from './approvals'
import {
  requireActiveSite,
  requireConnectionUnlessLocked,
  requireKeyWalletUnlessLocked,
  switchedError,
} from './connections'
import { invalidParams, invalidUnless, optionsOf, type ProviderHandler } from './provider-params'
import {
  decodedPsbtOf,
  maximumPsbts,
  psbtTextOf,
  rawTransactionOf,
  type SitePsbtCall,
  sitePsbtOf,
} from './psbt-params'
import {
  broadcastOrRefused,
  broadcastView,
  psbtView,
  recheckIncompleteAssets,
  reviewedOrRefused,
} from './psbt-views'
import { siteKeyWallet, siteWallet } from './site-views'

type PsbtMethod = Extract<keyof CommonRequests, 'signPsbt' | 'signPsbts' | 'pushTx' | 'pushPsbt'>

export const psbtHandlers: Record<PsbtMethod, ProviderHandler> = {
  signPsbt: async (origin, params, requesterGone) => {
    const { psbt, options } = optionsOf(params)
    const network = networks[buildNetwork()]
    const [signed] = await signPsbtsForSite(
      origin,
      () => [sitePsbtOf(psbt, options, network)],
      requesterGone,
    )

    return signed?.psbt
  },
  signPsbts: async (origin, params, requesterGone) => {
    const { psbts, options } = optionsOf(params)

    if (!Array.isArray(psbts) || psbts.length === 0 || psbts.length > maximumPsbts) {
      throw invalidParams(`psbts must be a list of 1 to ${maximumPsbts} PSBTs`)
    }
    if (options !== undefined && (!Array.isArray(options) || options.length > psbts.length)) {
      throw invalidParams('options must be a list, one for each PSBT')
    }

    const network = networks[buildNetwork()]
    const readCalls = () =>
      psbts.map((psbt, position) =>
        sitePsbtOf(psbt, (options as unknown[] | undefined)?.[position], network),
      )

    return (await signPsbtsForSite(origin, readCalls, requesterGone)).map(({ psbt }) => psbt)
  },
  pushTx: async (origin, params, requesterGone) =>
    pushForSite(
      origin,
      () => rawTransactionOf(optionsOf(optionsOf(params).options).rawtx),
      requesterGone,
    ),
  pushPsbt: async (origin, params, requesterGone) =>
    pushForSite(
      origin,
      () => finalTransactionOf(decodedPsbtOf(optionsOf(params).psbt).psbt),
      requesterGone,
    ),
}

export type SignedForSite = { psbt: string; txid: string | null } // txid: once broadcast

const notCompletedMessage =
  'Saffron broadcasts only a transaction it completes, and this PSBT has inputs that others still sign. Ask the site to sign it without broadcasting.'
const listingBroadcastMessage =
  'A listing goes out only once a buyer completes it, so Saffron signs it without broadcasting. Ask the site to sign it without broadcasting.'

function requireCompleted(reviewed: ReviewedPsbt[]): void {
  if (reviewed.some(({ site }) => site.commitment === 'listing')) {
    throw new RequestProblem(listingBroadcastMessage)
  }
  if (reviewed.some(({ site }) => site.commitment === 'partial')) {
    throw new RequestProblem(
      'These signatures leave parts of the transaction open. Ask the site to request signing without broadcasting.',
    )
  }

  if (!reviewed.every(({ site }) => completesTransaction(site))) {
    throw new RequestProblem(notCompletedMessage)
  }
}

// One window for every PSBT, signing all or none. A PSBT to broadcast must be one Saffron
// completes, and goes out once signed. A site sizes its PSBTs, up to 20 of a megabyte of text
// each, so they are decoded only once the site holds its one slot: one that isn't connected, is
// paused or has a request waiting is turned away with none read.
export async function signPsbtsForSite(
  origin: string,
  readCalls: () => SitePsbtCall[],
  requesterGone: AbortSignal,
  broadcast = false,
): Promise<SignedForSite[]> {
  await requireKeyWalletUnlessLocked(origin)

  let calls: SitePsbtCall[] = []
  let cachedListing: readonly string[] | null | undefined
  let shown: { view: ReturnType<typeof psbtView>; reviewed: ReviewedPsbt[] } | null = null
  const listing = () => {
    if (cachedListing === undefined) cachedListing = broadcast ? null : listingOutpoints(calls)
    return cachedListing
  }

  return requestApproval(
    {
      origin,
      reasonsFor: 'any site',
      viewKind: 'sign-psbt',
      viewHint: () => {
        if (!listing()?.length) return undefined
        return calls.length > 1 ? 'listing-batch' : 'listing'
      },
      check: async () => {
        calls = readCalls()
        cachedListing = undefined
      },
      view: async () => {
        const { record, network } = await siteKeyWallet(origin)
        const reviewed = await reviewedOrRefused(
          record,
          network,
          calls,
          broadcast,
          undefined,
          cachedListing,
        )

        if (broadcast) requireCompleted(reviewed)

        const view = psbtView(origin, record, network, reviewed, broadcast)
        shown = { view, reviewed }
        return view
      },
      perform: async ({ ledger }, requireServers) => {
        if (!shown) throw switchedError()

        const lockedSince = watchForLock()
        const { network, walletId } = shown.view
        const record = await requireActiveSite(walletId, network, origin)
        const reviewed = await recheckIncompleteAssets(record, shown.reviewed, shown.view)
        requireSameSession(lockedSince)
        const { signed, committedInputs } = await signReviewedPsbts(
          record,
          network,
          reviewed,
          ledger,
          lockedSince,
        )
        await requireActiveSite(record.id, network, origin, committedInputs)
        requireSameSession(lockedSince)
        requireServers()
        const answers: SignedForSite[] = []

        for (const [position, psbt] of signed.entries()) {
          const text = psbtTextOf(psbt, (calls[position] as SitePsbtCall).encoding)

          if (!broadcast) {
            answers.push({ psbt: text, txid: null })
            continue
          }

          const review = await reviewBroadcast(record, network, finalTransactionOf(psbt), false)
          const txid = await broadcastForSite(
            origin,
            walletId,
            network,
            review,
            lockedSince,
            requireServers,
            committedInputs,
          )
          answers.push({ psbt: text, txid })
        }

        return answers
      },
    },
    requesterGone,
  )
}

async function pushForSite(
  origin: string,
  readTransaction: () => string,
  requesterGone: AbortSignal,
): Promise<string> {
  await requireConnectionUnlessLocked(origin)

  let transactionHex: string
  let shown: { view: ReturnType<typeof broadcastView>; review: BroadcastReview } | null = null

  return requestApproval(
    {
      origin,
      reasonsFor: 'any site',
      viewKind: 'broadcast',
      check: async () => {
        transactionHex = readTransaction()
      },
      view: async () => {
        const { record, network } = await siteWallet(origin)
        const review = await broadcastOrRefused(record, network, transactionHex)

        const view = broadcastView(origin, record, network, review)
        shown = { view, review }
        return view
      },
      perform: async (_, requireServers) => {
        if (!shown) throw switchedError()

        const lockedSince = watchForLock()
        const { walletId, network } = shown.view
        const record = await requireActiveSite(walletId, network, origin)
        let { review } = shown
        if (review.paid === null || review.inscriptionWarnings.length > 0) {
          review = await broadcastOrRefused(record, network, review.transactionHex)
          const currentView = broadcastView(origin, record, network, review)
          if (JSON.stringify(currentView) !== JSON.stringify(shown.view)) {
            throw staleError('The broadcast review changed while this window was open.', siteWindow)
          }
        }
        return broadcastForSite(origin, walletId, network, review, lockedSince, requireServers)
      },
    },
    requesterGone,
  )
}

function finalTransactionOf(psbt: Uint8Array): string {
  const transaction = invalidUnless(() => readPsbt(psbt))

  if (!transaction.isFinal) throw invalidParams('This PSBT has inputs that aren’t finalized yet')

  return hex.encode(invalidUnless(() => transaction.extract()))
}
