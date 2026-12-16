import { parseMemberStatement, parseSignInText } from '@saffron/core'
import type { CommonRequests, MessageType } from '@saffron/provider'
import type { WalletNetwork } from '../../shared/wallet-types'
import { ledgerMessageSignatures } from '../services/ledger-signing'
import { type MessageToSign, signMessages } from '../services/message-signing'
import { currentVaultSession, LockedError, watchForLock } from '../services/session'
import { requestApproval } from './approvals'
import {
  checkedPrimary,
  readSiteAccount,
  requireActiveSite,
  requireKeyWalletUnlessLocked,
  requireShownAccount,
  switchedError,
} from './connections'
import { invalidParams, optionsOf, type ProviderHandler } from './provider-params'
import { messageView } from './site-views'

type MessageMethod = Extract<keyof CommonRequests, 'signMessage' | 'multiSignMessage'>

const messageTypes: MessageType[] = ['ecdsa', 'bip322-simple']
const maximumMessageLength = 10_000
const challengeTitles = ['Wallet verification', 'ORD.NET wallet verification']
const timestamp = String.raw`\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z`
const noncePattern = /^Nonce: [0-9a-f]{32}$/
const issuedPattern = new RegExp(`^Issued At: ${timestamp}$`)
const expirationPattern = new RegExp(`^Expiration Time: ${timestamp}$`)

// U+202E and the like show the characters after them in another order than the signature covers,
// so the window's text could read as something the signed text doesn't say.
const directionalControls = /\p{Bidi_Control}/u

export const maximumMessages = 20
export const otherSignInMessage = "text must not be another portal's sign-in text"
export const memberStatementMessage = "text must not be a miniscript wallet's member statement"

export const messageHandlers: Record<MessageMethod, ProviderHandler> = {
  signMessage: async (origin, params, requesterGone) => {
    const [signature] = await signMessagesForSite(
      origin,
      [messageOf(optionsOf(params), origin)],
      requesterGone,
    )

    return signature
  },
  multiSignMessage: async (origin, params, requesterGone) => {
    const { messages } = optionsOf(params)

    if (!Array.isArray(messages) || messages.length === 0 || messages.length > maximumMessages) {
      throw invalidParams(`messages must be a list of 1 to ${maximumMessages} messages`)
    }

    return signMessagesForSite(
      origin,
      messages.map((message) => messageOf(message, origin)),
      requesterGone,
    )
  },
}

// A portal takes a message an address signed as that address's sign-in, and a member statement as
// proof of holding a key, so a site gets its own sign-in text signed and neither of the others:
// signInToPortal and proveMiniscriptKey sign those, each for the portal the text names.
export function messageOf(value: unknown, origin: string, marketAddress?: string): MessageToSign {
  const { text, type = 'ecdsa' } = optionsOf(value)

  if (typeof text !== 'string' || text.length > maximumMessageLength) {
    throw invalidParams(`text must be a message of at most ${maximumMessageLength} characters`)
  }

  if (directionalControls.test(text)) {
    throw invalidParams(
      'text must hold no Unicode directional controls, which show it in another order than it is signed in',
    )
  }

  const signIn = parseSignInText(text)

  if (signIn && signIn.origin !== origin) throw invalidParams(otherSignInMessage)
  if (parseMemberStatement(text)) throw invalidParams(memberStatementMessage)

  // Even an ordinary message signature can prove a market address. Only signMarketMessages
  // requires a challenge, and it requires one for each of the two addresses.
  const challenge = marketChallenge(text)

  if (
    (challenge && challenge.host !== new URL(origin).host.toLowerCase()) ||
    (marketAddress !== undefined && challenge?.address !== marketAddress)
  ) {
    throw invalidParams('A market proof must be the challenge for this site and address.')
  }

  if (!messageTypes.includes(type as MessageType)) {
    throw invalidParams(`type must be ${messageTypes.join(' or ')}`)
  }

  return { text, type: type as MessageType }
}

function marketChallenge(text: string) {
  const [title = '', domain = '', signer = '', nonce = '', issued = '', expiration = '', ...rest] =
    text.split('\n')

  if (
    rest.length > 0 ||
    !challengeTitles.includes(title) ||
    !noncePattern.test(nonce) ||
    !issuedPattern.test(issued) ||
    !expirationPattern.test(expiration)
  ) {
    return null
  }

  const host = /^Domain: (\S+)$/.exec(domain)?.[1]
  const address = /^Address: (\S+)$/.exec(signer)?.[1]

  return host && address ? { host, address } : null
}

// The key of the wallet's primary ordinals address signs, the address the site was given.
export async function signMessagesForSite(
  origin: string,
  messages: MessageToSign[],
  requesterGone: AbortSignal,
): Promise<string[]> {
  await requireKeyWalletUnlessLocked(origin)

  let shown: { walletId: string; network: WalletNetwork; address: string } | null = null

  return requestApproval(
    {
      origin,
      reasonsFor: 'any site',
      viewKind: 'sign-message',
      view: async () => {
        const view = await messageView(origin, messages)

        shown = { walletId: view.walletId, network: view.network, address: view.address }

        return view
      },
      perform: async ({ ledger }) => {
        if (!shown) throw switchedError()

        const lockedSince = watchForLock()
        if (ledger?.kind === 'messages' && ledger.vaultSession !== currentVaultSession())
          throw new LockedError()

        const { walletId, network } = shown
        const record = await requireActiveSite(walletId, network, origin)
        const wallet = { record, network, lockedSince }
        const ordinals = await checkedPrimary(wallet, origin)
        requireShownAccount(shown.address, ordinals.address)

        const signed =
          record.kind === 'ledger'
            ? ledgerMessageSignatures(ledger, messages, ordinals)
            : await signMessages(record, ordinals, network, messages, lockedSince)
        await readSiteAccount(wallet, origin, ordinals.address)
        return signed
      },
    },
    requesterGone,
  )
}
