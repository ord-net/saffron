import { signal } from '@preact/signals'
import { isWalletBackup, type WalletBackup } from '@saffron/miniscript'
import { maximumWalletIdLength, type PortalWallet } from '@saffron/provider'
import { portalNetwork } from '../config'
import { secretOfHash } from '../events/invite-link'
import { isWalletSecret } from '../events/wallet-keys'
import { currentSession, onSessionEnd, type PortalSession, storedSession } from './session'

// The miniscript wallets Saffron named when the account signed in with it, each with the secret of
// the invite link Saffron keeps for it, if any, and then the wallet as Saffron's backup keeps it:
// Saffron names only wallets at this portal or at none. The link is held to that wallet, as one the
// account's list keeps a copy of is (keptWallet). Kept in this browser while the session they were
// named in lasts.
export type SaffronWallet = {
  saffronWalletId: string
  name: string
  secret: string | null
  backup: WalletBackup | null // null without a secret, and from a Saffron that names none
}

type StoredWallets = { account: string; wallets: SaffronWallet[] }

const storageKey = 'saffron-portal-saffron-wallets'
const unreadableMessage = "Saffron's list of miniscript wallets can't be read."

export const saffronWallets = signal<SaffronWallet[]>(storedWallets(currentSession.value?.account))

// The ones on the network this portal runs, from what Saffron answered at sign-in.
export function saffronWalletsOf(answer: unknown): SaffronWallet[] {
  if (!Array.isArray(answer) || !answer.every(isPortalWallet)) throw new Error(unreadableMessage)

  return answer
    .filter((wallet) => wallet.network === portalNetwork)
    .map(({ walletId, name, inviteLink, backup }) => {
      const secret = secretOf(inviteLink)

      return { saffronWalletId: walletId, name, secret, backup: secret ? (backup ?? null) : null }
    })
}

// The wallet Saffron keeps this link for, if it named one.
export function saffronBackup(secret: string): WalletBackup | null {
  return saffronWallets.value.find((wallet) => wallet.secret === secret)?.backup ?? null
}

// Each sign-in replaces them: one that isn't with Saffron names none.
export function keepSaffronWallets(account: string, wallets: SaffronWallet[]): void {
  store({ account, wallets })
}

// Saffron keeps the wallet's new invite link, so this does too, with the wallet Saffron handed over
// for it, in the list stored for this tab's account. Once a sign-in in another tab has replaced
// that list, or a sign-out removed it, the stored one isn't this account's to change, so only this
// tab's own list takes the link, holding it to the wallet until the tab reloads.
export function linkSaffronWallet(
  saffronWalletId: string,
  secret: string,
  backup: WalletBackup,
): void {
  const linked = (wallets: SaffronWallet[]) =>
    wallets.map((wallet) =>
      wallet.saffronWalletId === saffronWalletId ? { ...wallet, secret, backup } : wallet,
    )
  const account = currentSession.value?.account
  const stored = readStored()

  if (!stored || stored.account !== account) {
    saffronWallets.value = linked(saffronWallets.value)
    return
  }

  store({ account: stored.account, wallets: linked(stored.wallets) })
}

// They go with the session they were named in, however it ends. Every tab shares this browser's
// storage, so those of a sign-in in another tab since, which replaced them, stay for that tab.
export function forgetSaffronWallets(ended?: PortalSession): void {
  saffronWallets.value = []

  if (ended) {
    const session = storedSession()

    if (session && session.session !== ended.session && readStored()?.account === session.account) {
      return
    }
  }

  localStorage.removeItem(storageKey)
}

onSessionEnd(forgetSaffronWallets)

// A session that expired, or was signed out in another tab, ended with nobody to hear it.
if (currentSession.value === null) forgetSaffronWallets()

function store(stored: StoredWallets): void {
  localStorage.setItem(storageKey, JSON.stringify(stored))
  saffronWallets.value = stored.wallets
}

function storedWallets(account: string | undefined): SaffronWallet[] {
  const stored = readStored()

  if (!stored || stored.account !== account) return []

  return stored.wallets
}

function readStored(): StoredWallets | null {
  const value: unknown = JSON.parse(localStorage.getItem(storageKey) ?? 'null')

  if (typeof value !== 'object' || value === null) return null

  const { account, wallets } = value as Record<string, unknown>

  if (typeof account !== 'string' || !Array.isArray(wallets)) return null

  const current = wallets.map(withSaffronWalletId)

  return current.every(isSaffronWallet) ? { account, wallets: current } : null
}

// What a browser kept before the portal's own wallet ID took the name walletId, and before a
// wallet came with its backup.
function withSaffronWalletId(wallet: unknown): unknown {
  if (typeof wallet !== 'object' || wallet === null) return wallet

  const { walletId, backup = null, ...others } = wallet as Record<string, unknown>

  return walletId === undefined
    ? { ...others, backup }
    : { ...others, backup, saffronWalletId: walletId }
}

// An invite link Saffron keeps names a wallet here when its hash is a wallet's secret.
function secretOf(inviteLink: string | null): string | null {
  if (inviteLink === null || !URL.canParse(inviteLink)) return null

  const secret = secretOfHash(new URL(inviteLink).hash)

  return isWalletSecret(secret) ? secret : null
}

function isPortalWallet(value: unknown): value is PortalWallet {
  if (typeof value !== 'object' || value === null) return false

  const { walletId, name, network, inviteLink, backup } = value as Record<string, unknown>

  return (
    isSaffronWalletId(walletId) &&
    typeof name === 'string' &&
    typeof network === 'string' &&
    (inviteLink === null || typeof inviteLink === 'string') &&
    // A Saffron from before wallets came with their backups names none.
    (backup === undefined || isBackupOrNone(backup, network))
  )
}

function isBackupOrNone(backup: unknown, network: unknown): backup is WalletBackup | null {
  return backup === null || (isWalletBackup(backup) && backup.network === network)
}

function isSaffronWallet(value: unknown): value is SaffronWallet {
  if (typeof value !== 'object' || value === null) return false

  const { saffronWalletId, name, secret, backup } = value as Record<string, unknown>

  return (
    isSaffronWalletId(saffronWalletId) &&
    typeof name === 'string' &&
    (secret === null || (typeof secret === 'string' && isWalletSecret(secret))) &&
    (backup === null || isWalletBackup(backup))
  )
}

function isSaffronWalletId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maximumWalletIdLength
}
