import { signal } from '@preact/signals'
import { isWalletSecret, walletIdOf } from '../events/wallet-keys'
import { saffronWallets } from './saffron-wallets'
import { currentSession, onSessionEnd } from './session'
import { forgetWallet, walletList } from './wallet-list'

// A wallet's page names its ID, and the secret comes from what this browser knows: the account's
// list, the invite links Saffron keeps, or a wallet opened in this tab before the list has it. Those stay
// in the tab's session storage, so a reload finds them, until it signs out or forgets the wallet.
// They are kept with the account that last wrote them and read by no other, so a tab that loads as
// another account, signed in from another tab since, opens none of them. A link opened before any
// sign-in is kept with no account, for whoever signs in next, and still waits for their say.
type TabWallets = {
  account: string | null
  opened: string[]
  invited: string[] // sent here by an invite link, which the user hasn't said to open yet
}

const storageKey = 'saffron-portal-opened-wallets'

// Even if removal fails, the tab must ignore the old wallets until it writes a fresh list.
let ignoreStoredWallets = false
const invited = signal(storedWallets().invited)

export function noteOpenedWallet(secret: string): string {
  const { opened } = storedWallets()

  if (!opened.includes(secret)) storeWallets({ opened: [...opened, secret] })

  return walletIdOf(secret)
}

// Any page can send this tab to an invite link, so the wallet it opens waits for the user to say
// so before the portal joins it or the list takes it.
export function noteInvitedWallet(secret: string): string {
  if (!invited.value.includes(secret)) setInvited([...invited.value, secret])

  return noteOpenedWallet(secret)
}

// A wallet the account's list or Saffron already has needs no asking.
export function awaitsInvite(secret: string): boolean {
  const known =
    walletList.value.some((wallet) => wallet.secret === secret) ||
    saffronWallets.value.some((wallet) => wallet.secret === secret)

  return invited.value.includes(secret) && !known
}

export function acceptInvite(secret: string): void {
  setInvited(invited.value.filter((waiting) => waiting !== secret))
}

export function walletSecret(walletId: string): string | null {
  const known = [
    ...walletList.value.map((wallet) => wallet.secret),
    ...saffronWallets.value.flatMap((wallet) => (wallet.secret ? [wallet.secret] : [])),
    ...storedWallets().opened,
  ]

  return known.find((secret) => walletIdOf(secret) === walletId) ?? null
}

// Only the wallet's invite link, which Saffron may keep, or its backup brings it back.
export async function leaveWallet(secret: string): Promise<void> {
  storeWallets({ opened: storedWallets().opened.filter((opened) => opened !== secret) })
  acceptInvite(secret)
  await forgetWallet(secret)
}

// The wallets a tab opened are the signed-in account's, so they go with its session: signed out
// here, or ended by the relay, the next account to sign in on this tab opens none of them.
function forgetOpenedWallets(): void {
  ignoreStoredWallets = true
  invited.value = []
  sessionStorage.removeItem(storageKey)
}

onSessionEnd(forgetOpenedWallets)

// A session that expired, or was signed out in another tab, ended with nobody to hear it.
if (currentSession.value === null) forgetOpenedWallets()

function setInvited(secrets: string[]): void {
  invited.value = secrets
  storeWallets({ invited: secrets })
}

function storedWallets(): TabWallets {
  const stored: unknown = ignoreStoredWallets
    ? null
    : JSON.parse(sessionStorage.getItem(storageKey) ?? 'null')
  const account = currentSession.value?.account

  if (isTabWallets(stored) && (stored.account === null || stored.account === account)) return stored

  return { account: null, opened: [], invited: [] }
}

function isTabWallets(value: unknown): value is TabWallets {
  if (typeof value !== 'object' || value === null) return false

  const stored = value as Record<string, unknown>

  return (
    (stored.account === null || typeof stored.account === 'string') &&
    isSecrets(stored.opened) &&
    isSecrets(stored.invited)
  )
}

function isSecrets(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((secret) => typeof secret === 'string' && isWalletSecret(secret))
  )
}

function storeWallets(change: Partial<Pick<TabWallets, 'opened' | 'invited'>>): void {
  const account = currentSession.value?.account ?? null

  sessionStorage.setItem(storageKey, JSON.stringify({ ...storedWallets(), ...change, account }))
  ignoreStoredWallets = false
}
