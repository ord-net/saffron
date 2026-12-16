import { networks } from '@saffron/core'
import { normalizedKey } from '@saffron/miniscript'
import type { ProposalDraftHandoff, ProposalDraftPayment } from '@saffron/provider'
import { browser } from 'wxt/browser'
import { isInviteLink, portalOf, samePortal } from '../../config/portal'
import { portalChangedMessage } from '../../shared/portal-sharing'
import { sessionKeys } from '../../shared/storage-keys'
import type { PortalDestination, PortalRecipientWarning } from '../../shared/wallet-types'
import { loadWalletState } from '../state/state-store'
import { accountStateFor, type MiniscriptWalletRecord } from '../state/wallet-state'
import { removeStorage, updateSession } from '../storage/extension-storage'
import { portalContactWarnings } from './address-book'
import { walletBackup, walletOpeningKey } from './backup'
import { keepInviteLink } from './miniscript-wallets'
import { provableKey, proveKey, walletForPortal } from './portal-signing'
import { LockedError, requireSession, watchForLock } from './session'
import { defaultPortal } from './trusted-portals'

type Handoff = {
  kind: 'open' | 'draft'
  walletId: string
  portal: string
  expiresAt: number
  opened: boolean
  proved: boolean
  draft?: ProposalDraftHandoff
}

type Handoffs = Record<string, Handoff>

const handoffLifetime = 5 * 60_000

export const expiredHandoffMessage =
  'This link to open a wallet has expired. Open the wallet in the portal from Saffron again.'

export const draftForAnotherWalletMessage =
  'This payment was drafted for another wallet than the one this invite link opens.'

export const invalidInviteLinkMessage =
  'Paste a full portal invite link, including the # secret at the end.'

// A miniscript wallet opens at its invite link. One that isn't at a portal yet opens the default
// portal with a handoff only Saffron makes, or a trusted portal asks for one and the user approves.
// That portal alone redeems it, once for the wallet's backup, to set the wallet up, and once more to
// hand its new invite link back. When Send hands over a spend draft, the draft stays inside the
// one-time handoff and never enters the URL. It takes the wallet's locked coins along, which the
// portal knows nothing of, so the proposal made of it picks none Saffron would refuse to sign for.
// A lock drops the handoffs. Send says which portal gets the payment, and the wallet with it when
// the wallet is at none, so it hands back what it showed, and no more happens than that: the
// default portal or the wallet's invite link may have changed since Send read them. A wallet that
// Send would have shared and that is at that portal by now, as after the first payment handed
// over, goes ahead.
export async function openInPortal(
  walletId: string,
  payment?: ProposalDraftPayment | null,
  shown?: PortalDestination,
  checkedRecipient?: PortalRecipientWarning,
): Promise<PortalRecipientWarning | null> {
  const state = await loadWalletState()
  const record = state.wallets.find((wallet) => wallet.id === walletId)

  if (record?.kind !== 'miniscript') throw new Error('Only miniscript wallets open in the portal')

  const { lockedOutpoints } = accountStateFor(state, walletId, record.network)
  const draft = payment ? { ...payment, lockedOutpoints } : undefined

  const { origin, shared } = await portalDestinationOf(record)

  if (shown && (shown.origin !== origin || (shown.shared && !shared))) {
    throw new Error(portalChangedMessage)
  }

  if (draft?.recipient) {
    const [warning] = await portalContactWarnings([draft], state, record.network)
    if (
      warning &&
      (checkedRecipient?.recipient !== warning.recipient ||
        checkedRecipient.kind !== warning.kind ||
        checkedRecipient.contactId !== warning.contactId ||
        findingKey(checkedRecipient.check) !== findingKey(warning.check))
    )
      return warning
  }

  if (record.inviteLink) {
    if (!draft) {
      await browser.tabs.create({ url: record.inviteLink })
      return null
    }

    const handoff = await newHandoff(walletId, origin, draft, 'draft')
    const url = new URL(record.inviteLink)

    url.searchParams.set('draft', handoff)
    await browser.tabs.create({ url: url.toString() })
    return null
  }

  const handoff = await newHandoff(walletId, origin, draft)

  await browser.tabs.create({ url: `${origin}/?open=${handoff}` })
  return null
}

// Messaging can reorder object properties. Compare the finding the user actually saw.
function findingKey(check: PortalRecipientWarning['check']): string {
  return JSON.stringify(check, Object.keys(check).sort())
}

// The portal a wallet opens in, which Send names before it hands a payment over: the one its
// invite link is at, or the default one, which gets the wallet to set up.
export async function portalDestinationOf(
  record: Pick<MiniscriptWalletRecord, 'inviteLink'>,
): Promise<PortalDestination> {
  if (record.inviteLink) return { origin: portalOf(record.inviteLink), shared: true }

  return { origin: await defaultPortal(), shared: false }
}

export async function openNewInPortal(): Promise<void> {
  const portal = await defaultPortal()

  await browser.tabs.create({ url: `${portal}/new` })
}

export async function openInviteInPortal(link: string): Promise<void> {
  const trimmed = link.trim()

  if (!isInviteLink(trimmed)) throw new Error(invalidInviteLinkMessage)

  await browser.tabs.create({ url: trimmed })
}

export async function openHandoff(
  handoff: string,
  portal: string,
): Promise<{
  wallet: string
  key: string
  walletId: string
  draft: ProposalDraftHandoff | null
}> {
  const found = await redeem(handoff, portal, 'open')

  await walletForPortal(found.walletId, portal)

  return {
    ...(await walletBackup(found.walletId)),
    walletId: found.walletId,
    draft: found.draft ?? null,
  }
}

// The draft's path, amount and locked coins are those of the wallet Send drafted it for, and the
// invite link it opened may hold another by now, so the portal names the wallet its page built.
export async function openDraftHandoff(
  handoff: string,
  portal: string,
  built: Pick<MiniscriptWalletRecord, 'network' | 'descriptor'>,
): Promise<{ draft: ProposalDraftHandoff }> {
  const found = await redeem(handoff, portal, 'draft')

  if (!found.draft) throw new Error(expiredHandoffMessage)

  // The wallet's link may have moved to another portal since Send made the handoff.
  const wallet = await walletForPortal(found.walletId, portal)

  if (wallet.network !== built.network || wallet.descriptor !== built.descriptor) {
    throw new Error(draftForAnotherWalletMessage)
  }

  return { draft: found.draft }
}

// Proves the wallet's own opening key for an open handoff once, after openHandoff and before
// keepHandoffLink, so sharing a wallet from Saffron confirms membership in one step.
export async function proveHandoff(
  handoff: string,
  portal: string,
  statement: string,
): Promise<{ signature: string }> {
  const { walletId } = await redeem(handoff, portal, 'prove')
  const wallet = await walletForPortal(walletId, portal)
  const key = normalizedKey(await walletOpeningKey(wallet))
  const network = networks[wallet.network]
  const provable = key ? provableKey(key, network) : null

  if (!provable) throw new Error("Saffron couldn't verify this key's origin")

  return { signature: await proveKey(wallet.parentWalletId, provable, network, statement) }
}

export async function keepHandoffLink(
  handoff: string,
  portal: string,
  inviteLink: string,
): Promise<{ name: string }> {
  const { walletId } = await redeem(handoff, portal, 'keep')

  // The wallet may have been set up on another portal meanwhile.
  const wallet = await walletForPortal(walletId, portal)
  const kept = await keepInviteLink(wallet, inviteLink, null)

  return { name: kept.name }
}

// An open handoff sets the wallet up at the portal; a draft one only carries Send's draft to a
// wallet that is there already.
export async function newHandoff(
  walletId: string,
  portal: string,
  draft?: ProposalDraftHandoff,
  kind: Handoff['kind'] = 'open',
): Promise<string> {
  const handoff = crypto.randomUUID()
  const now = Date.now()

  await updateHandoffs(
    (current) => ({
      ...unexpired(current, now),
      [handoff]: {
        kind,
        walletId,
        portal,
        expiresAt: now + handoffLifetime,
        opened: false,
        proved: false,
        ...(draft ? { draft } : {}),
      },
    }),
    'unlocked',
  )

  return handoff
}

// A lock drops the handoffs, and one that lands while they are written would leave them behind
// it, with the payment a draft carries: the write puts back what it read before the lock. So such
// a write leaves none, and fails as locked. Making a handoff takes an unlocked Saffron; a locked
// one holds none to redeem.
async function updateHandoffs(
  update: (current: Handoffs | null) => Handoffs,
  session: 'unlocked' | 'any',
): Promise<void> {
  const lockedSince = watchForLock()

  if (session === 'unlocked') await requireSession()

  await updateSession<Handoffs>(sessionKeys.portalHandoffs, update)

  if (!lockedSince()) return

  await removeStorage('session', sessionKeys.portalHandoffs)
  throw new LockedError()
}

// Each step takes the handoff once and in order, at its portal; any other use spends it.
async function redeem(
  handoff: string,
  portal: string,
  step: 'open' | 'prove' | 'keep' | 'draft',
): Promise<Handoff> {
  const now = Date.now()
  let redeemed = null as Handoff | null

  await updateHandoffs((current) => {
    const { [handoff]: found, ...others } = unexpired(current, now)
    const matchesStep =
      found &&
      samePortal(found.portal, portal) &&
      (step === 'draft'
        ? found.kind === 'draft' && !found.opened
        : found.kind === 'open' &&
          (step === 'open'
            ? !found.opened
            : step === 'prove'
              ? found.opened && !found.proved
              : found.opened))

    if (!matchesStep) return others

    redeemed = found

    if (step === 'open') return { ...others, [handoff]: { ...found, opened: true } }
    if (step === 'prove') return { ...others, [handoff]: { ...found, proved: true } }

    return others
  }, 'any')

  if (!redeemed) throw new Error(expiredHandoffMessage)

  return redeemed
}

function unexpired(handoffs: Handoffs | null, now: number): Handoffs {
  return Object.fromEntries(
    Object.entries(handoffs ?? {}).filter(([, handoff]) => handoff.expiresAt > now),
  )
}
