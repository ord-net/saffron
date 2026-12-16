import { signal } from '@preact/signals'
import { isCount } from '@saffron/core'
import { isWalletBackup, maximumWalletNameLength, type WalletBackup } from '@saffron/miniscript'
import { maximumListLength, type WalletList } from '@saffron/relay/protocol'
import { base64urlnopad } from '@scure/base'
import { textOf } from '../error-text'
import { isWalletSecret } from '../events/wallet-keys'
import { openJson, sealJson } from '../sealing'
import { normalizedKey } from '../setup/key-expression'
import { readWalletList, writeWalletList } from './account-api'
import { saffronBackup } from './saffron-wallets'
import { onSessionEnd, type PortalSession, signInFirstMessage } from './session'

// The account's miniscript wallets, newest first, with the keys it added to each and the wallet as its
// backup keeps it, once every key is in, so a wallet the relay no longer has can be set up again. A
// Saffron account's list is sealed with its list key and kept by the relay, so every browser it
// signs in on sees it. An address account has no key to seal with, so its list stays in this
// browser.

export type MyKey = { slot: number; key: string }
export type ListedWallet = {
  secret: string
  name: string
  myKeys: MyKey[]
  backup: WalletBackup | null // null until the wallet has every key, and in lists from before
}
export type WalletListState =
  | { kind: 'loading'; account: string | null }
  | { kind: 'ready'; account: string }
  | { kind: 'failed'; account: string; message: string }

type StoredList = { version: number; wallets: ListedWallet[] }
type StoreWrite = { ok: true; version: number } | { ok: false; current: StoredList }
type ListStore = {
  account: string
  read: () => Promise<StoredList>
  write: (wallets: ListedWallet[], version: number) => Promise<StoreWrite>
}

export const fullListMessage = 'Your list of wallets is full. Forget one first.'
export const busyListMessage =
  'Another browser changed your list of wallets at the same time. Try again.'
const unreadableListMessage = "Your list of wallets can't be read."
const maximumWallets = 50

export const walletList = signal<ListedWallet[]>([])
export const walletListState = signal<WalletListState>({ kind: 'loading', account: null })

let store: ListStore | null = null
let stored: StoredList = { version: 0, wallets: [] }
let changing = Promise.resolve()

export async function loadWalletList(session: PortalSession): Promise<void> {
  const opening = session.listKey
    ? relayStore(session, session.listKey)
    : browserStore(session.account)

  const { account } = session

  openStore(opening)

  try {
    const read = await opening.read()

    if (store !== opening) return

    show(read)
    walletListState.value = { kind: 'ready', account }
  } catch (error) {
    if (store !== opening) return

    walletListState.value = { kind: 'failed', account, message: textOf(error) }
  }
}

// The list goes with its session: the wallets' secrets, and the store that holds the session and
// the list key. A read still under way shows nothing, and a change still waiting its turn finds no
// store and writes nothing. A write already on its way lands only in the list of the account that
// asked for it.
onSessionEnd(() => openStore(null))

// Each store starts empty, with its own turns: a write the relay never answers has no deadline, and
// the next account's changes don't wait behind it.
function openStore(next: ListStore | null): void {
  store = next
  changing = Promise.resolve()
  show({ version: 0, wallets: [] })
  walletListState.value = { kind: 'loading', account: next?.account ?? null }
}

// A link the list takes brings the wallet Saffron keeps it for as its copy, and that wallet's
// name. An entry still without a copy takes it too, and so does one whose copy is another wallet,
// taken from whatever the link held when Saffron named none. The page remembers a link before it
// knows what the link holds, and Saffron may keep another link for the wallet later: the list's
// copy is what refuses the old one from then on.
export function rememberWallet(secret: string, name: string): Promise<void> {
  return changeList((wallets) => {
    const listed = wallets.find((wallet) => wallet.secret === secret)
    const backup = saffronBackup(secret)

    if (!listed) return [newEntry(secret, name, []), ...wallets]
    if (!backup || (listed.backup && sameWallet(listed.backup, backup))) return wallets

    return wallets.map((wallet) =>
      wallet === listed ? { ...listed, name: backup.name, backup } : wallet,
    )
  })
}

function newEntry(secret: string, name: string, myKeys: MyKey[]): ListedWallet {
  const backup = saffronBackup(secret)

  return { secret, name: backup?.name ?? name, myKeys, backup }
}

export const anotherWalletMessage =
  'This link now opens a different wallet from the one kept for it.'

export function keepBackup(secret: string, backup: WalletBackup, account?: string): Promise<void> {
  return saveBackup(secret, backup, 'add', account)
}

// A key rename can reach a page after another browser forgot the wallet.
export function updateListedBackup(secret: string, backup: WalletBackup): Promise<void> {
  return saveBackup(secret, backup, 'skip')
}

// The list's copy follows the wallet's events in what members may change, its names. The wallet
// itself, its network and descriptor, and the block it was made at, are the list's to keep: on a
// relay that lost a wallet's events, whoever holds the link can set up another wallet under it, and
// the copy is how the account tells its own apart. Before the list has a copy, the wallet Saffron
// keeps the link for is the one it may take, and its block the one that stays.
function saveBackup(
  secret: string,
  backup: WalletBackup,
  ifMissing: 'add' | 'skip',
  account?: string,
): Promise<void> {
  return changeList((wallets) => {
    const listed = wallets.find((wallet) => wallet.secret === secret)

    if (!listed && ifMissing === 'skip') return wallets

    const kept = heldCopy(listed?.backup ?? null, secret)

    if (kept && !sameWallet(kept, backup)) throw new Error(anotherWalletMessage)

    const copy = kept ? { ...backup, createdAtHeight: kept.createdAtHeight } : backup

    if (!listed) return [{ secret, name: copy.name, myKeys: [], backup: copy }, ...wallets]

    return wallets.map((wallet) => (wallet === listed ? { ...listed, backup: copy } : wallet))
  }, account)
}

// The wallet this secret's link is held to, if any: the copy the list keeps of it, or else the one
// Saffron keeps the link for. A Saffron account's list lives at the relay, so on a relay that
// started fresh only Saffron still knows which wallet the link was for.
export function keptWallet(secret: string): WalletBackup | null {
  return heldCopy(
    walletList.value.find((wallet) => wallet.secret === secret)?.backup ?? null,
    secret,
  )
}

// Where the list's copy and Saffron's are different wallets, Saffron's is the one: the list took
// its own from whatever the link held, at a time Saffron named no wallet for it.
function heldCopy(listed: WalletBackup | null, secret: string): WalletBackup | null {
  const named = saffronBackup(secret)

  if (listed && named && !sameWallet(listed, named)) return named

  return listed ?? named
}

export function sameWallet(
  kept: Pick<WalletBackup, 'network' | 'descriptor'>,
  built: Pick<WalletBackup, 'network' | 'descriptor'>,
): boolean {
  return kept.network === built.network && kept.descriptor === built.descriptor
}

export function forgetWallet(secret: string): Promise<void> {
  return changeList((wallets) => wallets.filter((wallet) => wallet.secret !== secret))
}

// The first key the account added to a slot stays its own, as the wallet keeps the first key too.
export function rememberMyKey(
  secret: string,
  name: string,
  myKey: MyKey,
  account?: string,
): Promise<void> {
  return changeList((wallets) => {
    const listed = wallets.find((wallet) => wallet.secret === secret)

    if (listed?.myKeys.some((known) => known.slot === myKey.slot)) return wallets

    if (!listed) return [newEntry(secret, name, [myKey]), ...wallets]

    return wallets.map((wallet) =>
      wallet === listed ? { ...listed, myKeys: [...listed.myKeys, myKey] } : wallet,
    )
  }, account)
}

export function myKeysOf(secret: string): ReadonlyMap<number, string> {
  const listed = walletList.value.find((wallet) => wallet.secret === secret)

  return new Map(listed?.myKeys.map(({ slot, key }) => [slot, key]))
}

// One change at a time. A list another browser wrote first takes the change on top, once.
// A change is for the account whose list it was asked of: that account may sign out and another
// sign in while the change waits its turn, and a list that is another's by then takes nothing.
// Setting a wallet up takes a while before it asks, so a set-up names the account it works for.
function changeList(
  change: (wallets: ListedWallet[]) => ListedWallet[],
  account = store?.account,
): Promise<void> {
  const changed = changing.then(() => applyChange(change, account))

  changing = changed.catch(() => {})

  return changed
}

async function applyChange(
  change: (wallets: ListedWallet[]) => ListedWallet[],
  account: string | undefined,
): Promise<void> {
  const target = store

  if (!target || target.account !== account) throw new Error(signInFirstMessage)

  const first = await writeChange(target, stored, change)

  if (store !== target || first.ok) return

  show(first.current)

  const second = await writeChange(target, first.current, change)

  if (store !== target) return
  if (!second.ok) throw new Error(busyListMessage)
}

async function writeChange(
  target: ListStore,
  base: StoredList,
  change: (wallets: ListedWallet[]) => ListedWallet[],
): Promise<StoreWrite> {
  const wallets = change(base.wallets)

  if (JSON.stringify(wallets) === JSON.stringify(base.wallets)) {
    return { ok: true, version: base.version }
  }

  if (wallets.length > maximumWallets) throw new Error(fullListMessage)

  const written = await target.write(wallets, base.version)

  if (written.ok && store === target) show({ version: written.version, wallets })

  return written
}

function show(list: StoredList): void {
  stored = list
  walletList.value = list.wallets
}

function relayStore(session: PortalSession, listKey: string): ListStore {
  const key = crypto.subtle.importKey(
    'raw',
    new Uint8Array(base64urlnopad.decode(listKey)),
    'AES-GCM',
    false,
    ['encrypt', 'decrypt'],
  )
  const opened = async ({ version, body }: WalletList): Promise<StoredList> => {
    if (body === null) return { version, wallets: [] }

    const value = await openJson(await key, session.account, body).catch(() => {
      throw new Error(unreadableListMessage)
    })

    return { version, wallets: listedWallets(value) }
  }

  return {
    account: session.account,
    read: async () => opened(await readWalletList(session)),
    write: async (wallets, version) => {
      const body = await sealJson(await key, session.account, wallets)

      if (body.length > maximumListLength) throw new Error(fullListMessage)

      const answer = await writeWalletList(session, { version, body })

      return answer.ok ? answer : { ok: false, current: await opened(answer.current) }
    },
  }
}

// Kept with a version too, so two tabs can't drop each other's wallets.
function browserStore(account: string): ListStore {
  const storageKey = `saffron-portal-wallets-${account}`
  const read = async (): Promise<StoredList> => {
    const value: unknown = JSON.parse(localStorage.getItem(storageKey) ?? 'null')

    if (value === null) return { version: 0, wallets: [] }

    const { version, wallets } = value as Record<string, unknown>

    if (!isCount(version)) throw new Error(unreadableListMessage)

    return { version, wallets: listedWallets(wallets) }
  }

  return {
    account,
    read,
    write: async (wallets, version) => {
      const current = await read()

      if (current.version !== version) return { ok: false, current }

      localStorage.setItem(storageKey, JSON.stringify({ version: version + 1, wallets }))

      return { ok: true, version: version + 1 }
    },
  }
}

// A list written before the list kept backups has none.
function listedWallets(value: unknown): ListedWallet[] {
  if (!Array.isArray(value)) throw new Error(unreadableListMessage)

  return value.map((entry: unknown) => {
    const wallet = { backup: null, ...(entry as object) }

    if (!isListedWallet(wallet)) throw new Error(unreadableListMessage)

    return wallet
  })
}

function isListedWallet(value: unknown): value is ListedWallet {
  if (typeof value !== 'object' || value === null) return false

  const { secret, name, myKeys, backup } = value as Record<string, unknown>

  return (
    typeof secret === 'string' &&
    isWalletSecret(secret) &&
    typeof name === 'string' &&
    name.length <= maximumWalletNameLength &&
    Array.isArray(myKeys) &&
    myKeys.every(isMyKey) &&
    (backup === null || isWalletBackup(backup))
  )
}

function isMyKey(value: unknown): value is MyKey {
  if (typeof value !== 'object' || value === null) return false

  const { slot, key } = value as Record<string, unknown>

  return isCount(slot) && typeof key === 'string' && normalizedKey(key) === key
}
