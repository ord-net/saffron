import { maximumPortalTextLength, networks, parseSignInText, signInProblem } from '@saffron/core'
import { maximumWalletIdLength, type PortalRequests } from '@saffron/provider'
import type { WalletNetwork } from '../../shared/wallet-types'
import { newHandoff } from '../services/portal-handoffs'
import {
  type ProvableKey,
  provableKey,
  proveKey,
  signInToPortal,
  walletForPortal,
} from '../services/portal-signing'
import { inSessionTurn, requireSameSession, watchForLock } from '../services/session'
import { siteWindow } from '../services/site-window'
import { staleError } from '../services/stale-review'
import { isTrustedPortal, trustPortal } from '../services/trusted-portals'
import { requestApproval } from './approvals'
import {
  requestedNetwork,
  requirePortalCandidate,
  requireTrustedPortal,
  statementOf,
} from './portal-params'
import { proofView, setUpView, signInView } from './portal-views'
import { invalidParams, optionsOf, type ProviderHandler } from './provider-params'

// The portal's own methods. Each is checked against the portal's origin before a window opens:
// signing in trusts a portal, and the rest answer only a trusted one.
export const portalHandlers: Record<keyof PortalRequests, ProviderHandler> = {
  signInToPortal: async (origin, params, requesterGone) => {
    requirePortalCandidate(origin)

    const { text, signOutOthers } = signInTextOf(origin, params)
    let shown: Awaited<ReturnType<typeof signInView>> | null = null

    return requestApproval(
      {
        origin,
        reasonsFor: 'trusted portals',
        viewKind: 'portal-sign-in',
        view: async () => {
          shown = await signInView(origin, signOutOthers)
          return shown
        },
        // The window may stay open past the sign-in's window, so it is checked again.
        perform: async ({ walletId }) => {
          signInTextOf(origin, params)

          const lockedSince = watchForLock()
          const seed = shown?.seeds.find((candidate) => candidate.walletId === walletId)

          if (!shown || !seed) throw staleError('The wallet changed.', siteWindow)

          const { trusted } = shown
          const reviewed = seed.miniscriptWallets
          const signedIn = await signInToPortal(walletId, origin, text)

          if (
            reviewed.length !== signedIn.wallets.length ||
            signedIn.wallets.some(
              (wallet, index) =>
                wallet.walletId !== reviewed[index]?.walletId ||
                wallet.name !== reviewed[index]?.name,
            )
          ) {
            throw staleError('The miniscript wallets changed.', siteWindow)
          }

          // Only a window that warned about trusting a new portal can add it to Settings.
          return inSessionTurn(async () => {
            requireSameSession(lockedSince)
            if (!trusted) await trustPortal(origin)
            else if (!(await isTrustedPortal(origin))) {
              throw staleError('This portal is no longer trusted.', siteWindow)
            }

            return signedIn
          })
        },
      },
      requesterGone,
    )
  },
  proveMiniscriptKey: async (origin, params, requesterGone) => {
    await requireTrustedPortal(origin)

    const network = requestedNetwork(params)
    const key = keyOf(params, network)
    const { statement, slot } = statementOf(origin, params)

    return requestApproval(
      {
        origin,
        reasonsFor: 'trusted portals',
        viewKind: 'miniscript-proof',
        view: () => proofView(origin, network, key, slot, statement),
        // The portal may have been removed while the window was open.
        perform: async ({ walletId }) => {
          await requireTrustedPortal(origin)

          const signature = await proveKey(walletId, key, networks[network], statement)

          await requireTrustedPortal(origin)
          return { signature }
        },
      },
      requesterGone,
    )
  },
  setUpMiniscriptWallet: async (origin, params, requesterGone) => {
    await requireTrustedPortal(origin)

    const walletId = walletIdOf(params)

    return requestApproval(
      {
        origin,
        reasonsFor: 'trusted portals',
        viewKind: 'portal-set-up',
        view: () => setUpView(origin, walletId),
        perform: async () => {
          await requireTrustedPortal(origin)
          await walletForPortal(walletId, origin)

          return { handoff: await newHandoff(walletId, origin) }
        },
      },
      requesterGone,
    )
  },
}

function signInTextOf(origin: string, params: unknown) {
  const { challenge } = optionsOf(params)
  const parsed =
    typeof challenge === 'string' && challenge.length <= maximumPortalTextLength
      ? parseSignInText(challenge)
      : null

  if (!parsed) throw invalidParams("challenge must be the portal's sign-in text")

  const problem = signInProblem(parsed, origin, Date.now())

  if (problem) throw invalidParams(problem)

  return { text: challenge as string, signOutOthers: parsed.signOutOthers }
}

function walletIdOf(params: unknown): string {
  const { walletId } = optionsOf(params)

  if (typeof walletId !== 'string' || walletId.length > maximumWalletIdLength) {
    throw invalidParams('walletId must be one of the wallets Saffron named at sign-in')
  }

  return walletId
}

function keyOf(params: unknown, network: WalletNetwork): ProvableKey {
  const { key } = optionsOf(params)
  const provable = typeof key === 'string' ? provableKey(key, networks[network]) : null

  if (!provable) {
    throw invalidParams(
      `key must be a key Saffron shares, [fingerprint/87'/${networks[network].coinType}'/n']xpub`,
    )
  }

  return provable
}
