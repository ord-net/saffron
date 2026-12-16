import { inscriptionIdPattern } from '@saffron/chain'
import { feeRateRange, isCount, isValidFeeRate, UnknownBroadcastError } from '@saffron/core'
import type { CommonRequests } from '@saffron/provider'
import type { WalletNetwork } from '../../shared/wallet-types'
import { sendLedgerApproval } from '../services/ledger-signing'
import { watchForLock } from '../services/session'
import {
  reviewSiteSends,
  type SiteSend,
  type SiteSendRequest,
  sendForSite,
} from '../services/site-send'
import { choosePathMessage } from '../services/spend-paths'
import { requestApproval } from './approvals'
import { requireActiveSite, requireConnectionUnlessLocked, switchedError } from './connections'
import { invalidParams, optionsOf, type ProviderHandler } from './provider-params'
import { siteProblemOf } from './site-problems'
import { siteWallet } from './site-views'

type SendMethod = Extract<keyof CommonRequests, 'sendBitcoin' | 'sendInscription'>

const maximumAddressLength = 100

export const sendHandlers: Record<SendMethod, ProviderHandler> = {
  sendBitcoin: async (origin, params, requesterGone) => {
    const { toAddress, satoshis, options } = optionsOf(params)

    if (!isCount(satoshis) || satoshis === 0) {
      throw invalidParams('satoshis must be a whole number of SATS above 0')
    }

    return sendFor(
      origin,
      {
        kind: 'bitcoin',
        recipient: recipientOf(toAddress),
        satoshis,
        feeRate: feeRateOf(options),
      },
      requesterGone,
    )
  },
  sendInscription: async (origin, params, requesterGone) => {
    const { address, inscriptionId, options } = optionsOf(params)

    if (typeof inscriptionId !== 'string' || !inscriptionIdPattern.test(inscriptionId)) {
      throw invalidParams('inscriptionId must be an inscription ID')
    }

    const txid = await sendFor(
      origin,
      {
        kind: 'inscription',
        recipient: recipientOf(address),
        inscriptionId,
        feeRate: feeRateOf(options),
      },
      requesterGone,
    )

    return { txid }
  },
}

function recipientOf(address: unknown): string {
  if (
    typeof address !== 'string' ||
    address.length === 0 ||
    address.length > maximumAddressLength
  ) {
    throw invalidParams('Pass the recipient’s address')
  }

  return address
}

function feeRateOf(options: unknown): number | null {
  if (options === undefined) return null

  const { feeRate, memo, memos } = optionsOf(options)

  if (memo !== undefined || memos !== undefined) {
    throw invalidParams('Saffron adds no OP_RETURN memo to its sends')
  }
  if (feeRate === undefined) return null
  if (typeof feeRate !== 'number' || !isValidFeeRate(feeRate)) throw invalidParams(feeRateRange)

  return feeRate
}

// Saffron builds the send, and the window shows it as Send's Review would: a miniscript wallet's
// along each path its seed completes alone, for the user to choose.
async function sendFor(
  origin: string,
  request: SiteSendRequest,
  requesterGone: AbortSignal,
): Promise<string> {
  await requireConnectionUnlessLocked(origin)

  let shown: { walletId: string; network: WalletNetwork; sends: SiteSend[] } | null = null
  let unanswered: { send: SiteSend; message: string } | null = null

  return requestApproval(
    {
      origin,
      reasonsFor: 'any site',
      viewKind: 'send',
      view: async () => {
        const { record, network } = await siteWallet(origin)
        const sends = await reviewSiteSends(record, network, request).catch((error: unknown) => {
          throw siteProblemOf(error)
        })
        const [first] = sends

        shown = { walletId: record.id, network, sends }

        return {
          kind: 'send' as const,
          origin,
          network,
          walletId: record.id,
          walletName: record.name,
          sends: sends.map(({ pending, preview }) => ({ pathIndex: pending.pathIndex, preview })),
          ledger:
            record.kind === 'ledger' && first
              ? await sendLedgerApproval(record, first.pending)
              : null,
          problem: null,
        }
      },
      perform: async (
        { recipientChecked = false, ledger = null, pathIndex = null, preimages = [] },
        requireServers,
      ) => {
        if (!shown) throw switchedError()

        const send = shown.sends.find(({ pending }) => pending.pathIndex === pathIndex)

        // Each path has its own transaction. Only the one already attempted is safe to resend.
        if (unanswered && send !== unanswered.send) throw new Error(unanswered.message)
        if (!send) throw new Error(choosePathMessage)

        const options = { recipientChecked, ledger, preimages }
        const lockedSince = watchForLock()
        await requireActiveSite(shown.walletId, shown.network, origin)

        try {
          return await sendForSite(origin, send, options, lockedSince, requireServers)
        } catch (error) {
          if (error instanceof UnknownBroadcastError) {
            unanswered ??= { send, message: error.message }
          }
          throw error
        }
      },
    },
    requesterGone,
  )
}
