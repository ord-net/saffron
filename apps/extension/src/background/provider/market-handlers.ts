import { gapLimit, isCount, type PreparedMarketPackage, prepareMarketPackage } from '@saffron/core'
import { type MarketMessages, type MarketRequests, ProviderError } from '@saffron/provider'
import type { ApprovalView } from '../../shared/approval-types'
import { signMessages } from '../services/message-signing'
import { siteWindow } from '../services/site-window'
import { staleError } from '../services/stale-review'
import { RequestProblem, requestApproval } from './approvals'
import {
  type ConnectedWallet,
  connectedRecord,
  readSiteAccount,
  requireConnectionUnlessLocked,
  requireShownAccount,
  switchedError,
} from './connections'
import {
  marketAccount,
  marketFundingPage,
  previewDestinations,
  requireMarketSeed,
} from './market-account'
import { reviewForMarket, signReviewedMarket } from './market-package'
import { messageOf } from './message-handlers'
import {
  invalidParams,
  invalidUnless,
  optionsOf,
  type ProviderHandler,
  pageOf,
} from './provider-params'
import { siteProblemOf } from './site-problems'

type MessageView = Extract<ApprovalView, { kind: 'sign-message' }>

const changedPackageMessage = 'What this market package does changed while this window was open.'
const roles = ['ordinals', 'payment'] as const

function refuseMarketRequest(error: unknown): never {
  if (error instanceof ProviderError) throw new RequestProblem(error.message, error.code)

  throw siteProblemOf(error)
}

function challenge(value: unknown, origin: string) {
  const { address, message } = optionsOf(value)

  if (typeof address !== 'string' || typeof message !== 'string') {
    throw invalidParams('Each market proof needs an address and its challenge.')
  }

  messageOf({ text: message, type: 'bip322-simple' }, origin, address)

  return { address, message }
}

async function proofAccount(wallet: ConnectedWallet, origin: string, messages: MarketMessages) {
  const account = await marketAccount(wallet, origin)

  for (const role of roles) {
    if (account[role].address !== messages[role].address) {
      throw invalidParams(`The market ${role} challenge is for another address.`)
    }
  }

  return account
}

export const marketHandlers: Record<keyof MarketRequests, ProviderHandler> = {
  getMarketAccount: async (origin) =>
    (await marketAccount(await connectedRecord(origin), origin)).external,
  getMarketFundingUtxos: async (origin, params) => {
    const wallet = await connectedRecord(origin)

    return marketFundingPage(wallet, origin, pageOf(params))
  },
  getMarketDestinations: async (origin, params) => {
    const wallet = await connectedRecord(origin)
    const { purpose, count } = optionsOf(params)

    if (
      (purpose !== 'payout' && purpose !== 'change') ||
      !isCount(count) ||
      count < 1 ||
      count > gapLimit ||
      (purpose === 'change' && count !== 1)
    ) {
      throw invalidParams(`Ask for one change address or 1 to ${gapLimit} payout addresses.`)
    }

    return previewDestinations(wallet, origin, purpose, count)
  },
  signMarketMessages: async (origin, params, requesterGone) => {
    await requireConnectionUnlessLocked(origin, requireMarketSeed)

    const pair = optionsOf(params)
    const messages = {
      ordinals: challenge(pair.ordinals, origin),
      payment: challenge(pair.payment, origin),
    }
    let shown: ConnectedWallet | null = null

    return requestApproval(
      {
        origin,
        reasonsFor: 'any site',
        viewKind: 'sign-message',
        view: async (): Promise<MessageView> => {
          const wallet = await connectedRecord(origin).catch(refuseMarketRequest)
          const account = await proofAccount(wallet, origin, messages).catch(refuseMarketRequest)

          shown = wallet

          return {
            kind: 'sign-message',
            origin,
            network: wallet.network,
            walletId: wallet.record.id,
            walletName: wallet.record.name,
            address: account.ordinals.address,
            ledger: null,
            problem: null,
            messages: roles.map((role) => ({
              type: 'bip322-simple',
              text: messages[role].message,
              signer: { address: messages[role].address, purpose: role },
            })),
          }
        },
        perform: async ({ walletId }) => {
          if (!shown || walletId !== shown.record.id) throw switchedError()

          const account = await proofAccount(shown, origin, messages).catch(refuseMarketRequest)
          const signatures = {} as Record<(typeof roles)[number], string>

          for (const role of roles) {
            const [signature] = await signMessages(
              shown.record,
              account[role],
              shown.network,
              [{ text: messages[role].message, type: 'bip322-simple' }],
              shown.lockedSince,
            )

            if (!signature) throw new Error('The market proof has no signature.')

            signatures[role] = signature
          }

          await readSiteAccount(shown, origin, account.ordinals.address)

          return signatures
        },
      },
      requesterGone,
    )
  },
  signMarketPackage: async (origin, params, requesterGone) => {
    await requireConnectionUnlessLocked(origin, requireMarketSeed)

    let prepared: PreparedMarketPackage
    let shown: Awaited<ReturnType<typeof reviewForMarket>> | null = null

    return requestApproval(
      {
        origin,
        reasonsFor: 'any site',
        viewKind: 'market-package',
        viewHint: () => prepared.request.kind,
        check: async () => {
          prepared = invalidUnless(() => prepareMarketPackage(optionsOf(params)))
        },
        view: async () => {
          const wallet = await connectedRecord(origin).catch(refuseMarketRequest)

          shown = await reviewForMarket(wallet, origin, prepared).catch(refuseMarketRequest)

          return shown.view
        },
        perform: async ({ walletId }) => {
          if (!shown || walletId !== shown.wallet.record.id) throw switchedError()

          const current = await reviewForMarket(shown.wallet, origin, prepared, shown.named).catch(
            refuseMarketRequest,
          )

          requireShownAccount(shown.ordinalsAddress, current.ordinalsAddress)

          if (JSON.stringify(shown.view) !== JSON.stringify(current.view)) {
            throw staleError(changedPackageMessage, siteWindow)
          }

          return signReviewedMarket(current, origin)
        },
      },
      requesterGone,
    )
  },
}
