import { networks, transactionIdOf } from '@saffron/core'
import {
  backupKeyPaths,
  checkKeyNames,
  parseSpendPath,
  startsAsEncryptedBackupText,
  type WalletAnalysis,
} from '@saffron/miniscript'
import type { MiniscriptRequests } from '@saffron/provider'
import { isInviteLink, portalOf, samePortal } from '../../config/portal'
import type { WalletNetwork } from '../../shared/wallet-types'
import { type Cosign, checkCosign, signCosign } from '../services/cosigning'
import { analyzeWithoutCaching } from '../services/miniscript-analysis'
import { ensureMiniscriptEngine } from '../services/miniscript-engine'
import {
  addMiniscriptWallet,
  type ImportSource,
  keepInviteLink,
  miniscriptKey,
  readImport,
  sameWallet,
} from '../services/miniscript-wallets'
import {
  keepHandoffLink,
  openDraftHandoff,
  openHandoff,
  proveHandoff,
} from '../services/portal-handoffs'
import { provableKey, proveKey } from '../services/portal-signing'
import { requireFreshPlan, uncheckedRecipientMessage } from '../services/send'
import { LockedError, watchForLock } from '../services/session'
import { siteWindow } from '../services/site-window'
import { staleError } from '../services/stale-review'
import { type MiniscriptWalletRecord, needsBackup } from '../state/wallet-state'
import { keyView, transactionView, walletView } from './approval-views'
import { RequestProblem, requestApproval } from './approvals'
import { requestedNetwork, requireTrustedPortal, statementOf } from './portal-params'
import {
  invalidParams,
  invalidUnless,
  optionsOf,
  type ProviderHandler,
  refuseAsInvalid,
} from './provider-params'
import { announcingChanges } from './site-events'

const maximumWalletLength = 65_536
const maximumTransactionLength = 200_000 // hex characters
const handoffPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const inviteLinkMessage = "inviteLink must be the wallet's invite link at this portal"
const unreadableBackupMessage = "The wallet in this backup isn't one Saffron can add"

// Everything that can be checked without the user is checked before a window opens.
export const miniscriptHandlers: Record<keyof MiniscriptRequests, ProviderHandler> = {
  getMiniscriptKey: async (origin, params, requesterGone) => {
    const network = requestedNetwork(params)
    const wantsProof = optionsOf(params).statement !== undefined

    if (wantsProof) await requireTrustedPortal(origin)

    const proof = wantsProof ? statementOf(origin, params) : null
    const shown = new Map<string, string>()

    return requestApproval(
      {
        origin,
        reasonsFor: 'trusted portals',
        viewKind: 'miniscript-key',
        view: async () => {
          const view = await keyView(origin, network, proof)

          for (const seed of view.seeds) shown.set(seed.walletId, seed.key)

          return view
        },
        perform: async ({ walletId: parentWalletId }) => {
          if (proof) await requireTrustedPortal(origin)

          const shared = await miniscriptKey(parentWalletId)

          if (shared.key !== shown.get(parentWalletId)) {
            throw staleError('The key changed while this window was open.', siteWindow)
          }

          if (!proof) return shared

          const provable = provableKey(shared.key, networks[network])

          if (!provable) throw new Error("Saffron couldn't verify this key's origin")

          const signature = await proveKey(
            parentWalletId,
            provable,
            networks[network],
            proof.statement,
          )

          await requireTrustedPortal(origin)
          return { key: shared.key, signature }
        },
      },
      requesterGone,
    )
  },
  addMiniscriptWallet: async (origin, params, requesterGone) => {
    const network = requestedNetwork(params)
    const text = walletText(params)
    const inviteLink = await inviteLinkOf(origin, params)
    let checked: { source: ImportSource; analysis: WalletAnalysis } | null = null
    let existing: MiniscriptWalletRecord | null = null

    return requestApproval(
      {
        origin,
        reasonsFor: 'trusted portals',
        viewKind: 'miniscript-wallet',
        // A backup opens with Saffron's seeds, so before the window unlocks only its header is
        // read; it opens when the window asks for the view.
        check: async () => {
          await ensureMiniscriptEngine()

          if (startsAsEncryptedBackupText(text)) {
            invalidUnless(() => backupKeyPaths(text, network))
            return
          }

          checked = await checkedImport(text, network).catch(refuseAsInvalid)
        },
        view: async () => {
          checked ??= await openedImport(text, network)
          existing = inviteLink ? await sameWallet(checked.analysis, network) : null

          return walletView(origin, network, checked.source, checked.analysis, existing)
        },
        // Approving does what the window showed: keep the invite link, or add the wallet.
        perform: async ({ walletId: parentWalletId, backupConfirmed }) => {
          // The portal may have been removed while the window was open.
          if (inviteLink) await requireTrustedPortal(origin)

          if (existing && checked && inviteLink) {
            const kept = await keepInviteLink(
              existing,
              inviteLink,
              checked.source.keyNames,
              siteWindow,
            )

            return { name: kept.name, added: false, backedUp: !needsBackup(kept) }
          }

          // The new wallet becomes the active one, so connected sites hear that.
          const wallet = await announcingChanges(() =>
            addMiniscriptWallet({
              name: '',
              parentWalletId,
              text,
              inviteLink,
              backupConfirmed: Boolean(backupConfirmed),
            }),
          )

          return { name: wallet.name, added: true, backedUp: wallet.backupStep === null }
        },
      },
      requesterGone,
    )
  },
  // No window: Saffron made the handoff when the user opened the wallet in the portal.
  openMiniscriptWallet: async (origin, params) => {
    const opened = await openHandoff(await handoffOf(origin, params), origin)

    await requireTrustedPortal(origin)
    return opened
  },
  proveMiniscriptHandoff: async (origin, params) => {
    const handoff = await handoffOf(origin, params)
    const { statement } = statementOf(origin, params)
    const proof = await proveHandoff(handoff, origin, statement)

    await requireTrustedPortal(origin)
    return proof
  },
  openMiniscriptDraft: async (origin, params) => {
    const handoff = await handoffOf(origin, params)
    const network = requestedNetwork(params)
    const opened = await openDraftHandoff(handoff, origin, {
      network,
      descriptor: descriptorOf(params),
    })

    await requireTrustedPortal(origin)
    return opened
  },
  keepMiniscriptInviteLink: async (origin, params) => {
    const handoff = await handoffOf(origin, params)
    const inviteLink = await inviteLinkOf(origin, params)

    if (!inviteLink) throw invalidParams(inviteLinkMessage)

    return keepHandoffLink(handoff, origin, inviteLink)
  },
  signMiniscriptTransaction: async (origin, params, requesterGone) => {
    const network = requestedNetwork(params)
    const transactionHex = transactionText(params)
    const path = parseSpendPath(optionsOf(params).path)
    let shown: { cosign: Cosign; startedAt: number; needsRecipientCheck: boolean } | null = null

    if (!path) throw invalidParams('path must be a spend path')

    return requestApproval(
      {
        origin,
        reasonsFor: 'trusted portals',
        viewKind: 'miniscript-transaction',
        // The check reads the wallet, so it runs once the window has unlocked Saffron, and again
        // for a view loaded again, as after a lock: what arose meanwhile shows, and approving
        // signs the plan of the view the window shows, never one it didn't.
        view: async () => {
          shown = null

          const startedAt = Date.now()
          const cosign = await checkCosign({ network, transactionHex, path })
          const view = await transactionView(origin, network, cosign)

          if (cosign.problem === null && view.transaction) {
            shown = {
              cosign,
              startedAt,
              needsRecipientCheck: view.transaction.contactWarnings.length > 0,
            }
          }

          return view
        },
        perform: async ({ walletId: parentWalletId, recipientChecked }) => {
          const lockedSince = watchForLock()
          const review = shown

          if (!review || review.cosign.wallet.parentWalletId !== parentWalletId) {
            throw new Error("Saffron can't sign this transaction")
          }

          if (review.needsRecipientCheck && !recipientChecked)
            throw new Error(uncheckedRecipientMessage)
          await requireFreshPlan(review.startedAt, siteWindow)

          return { signatures: await signCosign(review.cosign, lockedSince) }
        },
      },
      requesterGone,
    )
  },
}

function walletText(params: unknown): string {
  const { wallet } = optionsOf(params)

  if (typeof wallet !== 'string' || wallet.trim() === '') {
    throw invalidParams('wallet must be a descriptor or a Saffron backup file')
  }

  if (wallet.length > maximumWalletLength) throw invalidParams('wallet is too long')

  return wallet
}

// The descriptor of the wallet a portal's page built, as the engine writes it. A blank one names no
// wallet, and is refused here, before the handoff it would use up is looked at.
function descriptorOf(params: unknown): string {
  const { descriptor } = optionsOf(params)

  if (
    typeof descriptor !== 'string' ||
    descriptor.trim() === '' ||
    descriptor.length > maximumWalletLength
  ) {
    throw invalidParams("descriptor must be the wallet's descriptor")
  }

  return descriptor
}

// Only a trusted portal hands over an invite link, and only one of its own: Saffron opens it later.
async function inviteLinkOf(origin: string, params: unknown): Promise<string | null> {
  const { inviteLink } = optionsOf(params)

  if (inviteLink === undefined) return null
  if (
    typeof inviteLink !== 'string' ||
    !isInviteLink(inviteLink) ||
    !samePortal(portalOf(inviteLink), origin)
  ) {
    throw invalidParams(inviteLinkMessage)
  }

  await requireTrustedPortal(origin)

  return inviteLink
}

async function handoffOf(origin: string, params: unknown): Promise<string> {
  const { handoff } = optionsOf(params)

  await requireTrustedPortal(origin)
  if (typeof handoff !== 'string' || !handoffPattern.test(handoff)) {
    throw invalidParams('handoff must be the one in the link Saffron opened')
  }

  return handoff
}

function transactionText(params: unknown): string {
  const { transaction } = optionsOf(params)

  if (typeof transaction !== 'string' || transaction.length > maximumTransactionLength) {
    throw invalidParams('transaction must be an unsigned transaction in hex')
  }

  invalidUnless(() => transactionIdOf(transaction))

  return transaction
}

async function checkedImport(
  text: string,
  network: WalletNetwork,
): Promise<{ source: ImportSource; analysis: WalletAnalysis }> {
  const source = await readImport(text, network)
  const analysis = await analyzeWithoutCaching(source.descriptor, network)

  if (source.keyNames) checkKeyNames(source.keyNames, analysis)

  return { source, analysis }
}

// A backup opens only in the window, so what it holds is refused there. Its descriptor is the
// site's text, which the engine's refusal repeats, so the window gives Saffron's own reason. A lock
// meanwhile is Saffron's own state, not a refusal of what the site sent.
async function openedImport(
  text: string,
  network: WalletNetwork,
): Promise<{ source: ImportSource; analysis: WalletAnalysis }> {
  const asProblem = (error: unknown): never => {
    if (error instanceof LockedError) throw error

    throw new RequestProblem(error instanceof Error ? error.message : String(error))
  }
  const source = await readImport(text, network).catch(asProblem)
  const analysis = await analyzeWithoutCaching(source.descriptor, network).catch(() => {
    throw new RequestProblem(unreadableBackupMessage)
  })

  try {
    if (source.keyNames) checkKeyNames(source.keyNames, analysis)
  } catch (error) {
    asProblem(error)
  }

  return { source, analysis }
}
