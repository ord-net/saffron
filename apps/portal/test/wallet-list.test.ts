import type { WalletBackup } from '@saffron/miniscript'
import { maximumListLength, type WalletList, type WalletListWrite } from '@saffron/relay/protocol'
import { base64urlnopad } from '@scure/base'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readWalletList, writeWalletList } from '../src/account/account-api'
import { forgetSaffronWallets, keepSaffronWallets } from '../src/account/saffron-wallets'
import { endSession, signInFirstMessage, startSession } from '../src/account/session'
import {
  anotherWalletMessage,
  busyListMessage,
  forgetWallet,
  fullListMessage,
  keepBackup,
  keptWallet,
  loadWalletList,
  myKeysOf,
  rememberMyKey,
  rememberWallet,
  sameWallet,
  updateListedBackup,
  walletList,
  walletListState,
} from '../src/account/wallet-list'
import { newWalletSecret } from '../src/events/wallet-keys'
import { openJson, sealJson } from '../src/sealing'
import { addressSession, saffronSession } from './session-fixture'
import { accountKey, network } from './wallet-fixtures'

vi.mock('../src/account/account-api', () => ({ readWalletList: vi.fn(), writeWalletList: vi.fn() }))

// A relay holding one account's sealed list. `before` runs ahead of each write, as another
// browser writing first would.
function relayList(before: (list: WalletList) => WalletList = (list) => list) {
  let list: WalletList = { version: 0, body: null }

  vi.mocked(readWalletList).mockImplementation(async () => list)
  vi.mocked(writeWalletList).mockImplementation(async (_session, write: WalletListWrite) => {
    list = before(list)

    if (write.version !== list.version) return { ok: false, current: list }

    list = { version: write.version + 1, body: write.body }

    return { ok: true, version: list.version }
  })

  return () => list
}

function listKey(): Promise<CryptoKey> {
  const bytes = new Uint8Array(base64urlnopad.decode(saffronSession.listKey ?? ''))

  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

async function vaultList(version: number): Promise<WalletList> {
  const wallets = [{ secret: vault, name: 'Vault', myKeys: [] }]

  return { version, body: await sealJson(await listKey(), saffronSession.account, wallets) }
}

// The most a wallet holds: 20 keys, every one this account's, each named as long as a name goes.
function largestBackup(name: string): {
  backup: WalletBackup
  myKeys: { slot: number; key: string }[]
} {
  const keys = Array.from({ length: 20 }, (_, index) => accountKey(index))

  return {
    backup: {
      name,
      network,
      descriptor: `wsh(multi(20,${keys.map((key) => `${key}/<0;1>/*`).join(',')}))#abcdefgh`,
      keyNames: keys.map((_, index) => `Key${index}`.padEnd(20, 'x')),
      createdAtHeight: 900_000,
    },
    myKeys: keys.map((key, slot) => ({ slot, key })),
  }
}

const treasury = newWalletSecret()
const vault = newWalletSecret()
const treasuryBackup: WalletBackup = {
  name: 'Treasury',
  network,
  descriptor: `wsh(multi(2,${accountKey(0)}/<0;1>/*,${accountKey(1)}/<0;1>/*))#abcdefgh`,
  keyNames: ['Alice', ''],
  createdAtHeight: 120,
}

describe('the wallet list', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.mocked(readWalletList).mockReset()
    vi.mocked(writeWalletList).mockReset()
  })

  it("keeps an address account's wallets in this browser, newest first, with its own keys", async () => {
    await loadWalletList(addressSession)
    await rememberWallet(treasury, 'Treasury')
    await rememberWallet(vault, 'Vault')
    await rememberWallet(treasury, 'Treasury')
    await rememberMyKey(treasury, 'Treasury', { slot: 1, key: accountKey(1) })
    await rememberMyKey(treasury, 'Treasury', { slot: 1, key: accountKey(2) })

    expect(walletList.value.map((wallet) => wallet.name)).toEqual(['Vault', 'Treasury'])
    expect(myKeysOf(treasury)).toEqual(new Map([[1, accountKey(1)]]))

    await loadWalletList(addressSession)

    expect(walletListState.value).toEqual({ kind: 'ready', account: addressSession.account })
    expect(walletList.value).toHaveLength(2)
    expect(readWalletList).not.toHaveBeenCalled()
  })

  it('puts a change on top of what another tab wrote since', async () => {
    await loadWalletList(addressSession)
    await rememberWallet(treasury, 'Treasury')

    const storageKey = `saffron-portal-wallets-${addressSession.account}`
    const other = { secret: vault, name: 'Vault', myKeys: [] }
    const stored = JSON.parse(localStorage.getItem(storageKey) ?? '')

    localStorage.setItem(
      storageKey,
      JSON.stringify({ version: stored.version + 1, wallets: [other, ...stored.wallets] }),
    )
    await forgetWallet(treasury)

    expect(walletList.value).toEqual([{ ...other, backup: null }])
  })

  // A wallet's secret opens it, so one account's never lands in the list of the next to sign in.
  it("leaves a change asked of one account's list out of the next account's", async () => {
    relayList()
    await loadWalletList(addressSession)

    const changes = [rememberWallet(treasury, 'Treasury'), rememberWallet(vault, 'Vault')]

    await loadWalletList(saffronSession)

    for (const change of changes) await expect(change).rejects.toThrow(signInFirstMessage)

    expect(walletList.value).toEqual([])
    expect(writeWalletList).not.toHaveBeenCalled()
  })

  // The list holds each wallet's secret, and its store the session and the list key.
  it('goes with its session, and shows nothing a read still under way brings', async () => {
    vi.mocked(readWalletList).mockResolvedValue(await vaultList(1))
    startSession(saffronSession)
    await loadWalletList(saffronSession)
    endSession(saffronSession)

    expect(walletList.value).toEqual([])
    expect(walletListState.value).toEqual({ kind: 'loading', account: null })

    startSession(saffronSession)

    const reading = loadWalletList(saffronSession)

    endSession(saffronSession)
    await reading

    expect(walletList.value).toEqual([])
    await expect(rememberWallet(treasury, 'Treasury')).rejects.toThrow(signInFirstMessage)
    expect(writeWalletList).not.toHaveBeenCalled()
  })

  // A write the relay never answers has no deadline.
  it("keeps the next account's changes from waiting behind a write still under way", async () => {
    relayList()
    vi.mocked(writeWalletList).mockReturnValue(new Promise(() => {}))
    startSession(saffronSession)
    await loadWalletList(saffronSession)
    rememberWallet(treasury, 'Treasury')
    await vi.waitFor(() => expect(writeWalletList).toHaveBeenCalled())
    endSession(saffronSession)
    startSession(addressSession)
    await loadWalletList(addressSession)
    await rememberWallet(vault, 'Vault')

    expect(walletList.value.map((wallet) => wallet.name)).toEqual(['Vault'])

    endSession(addressSession)
  })

  it('keeps the wallet as its events build it', async () => {
    await loadWalletList(addressSession)
    await rememberWallet(treasury, 'Treasury')
    await rememberMyKey(treasury, 'Treasury', { slot: 2, key: accountKey(1) })
    await keepBackup(treasury, treasuryBackup)
    await keepBackup(vault, { ...treasuryBackup, name: 'Vault' })
    await loadWalletList(addressSession)

    expect(walletList.value).toEqual([
      { secret: vault, name: 'Vault', myKeys: [], backup: { ...treasuryBackup, name: 'Vault' } },
      {
        secret: treasury,
        name: 'Treasury',
        myKeys: [{ slot: 2, key: accountKey(1) }],
        backup: treasuryBackup,
      },
    ])
  })

  // On a relay that lost a wallet's events, whoever holds the link can set up another wallet under
  // it. The list's copy is the account's own, so only its names follow what the events build.
  it('keeps its copy of a wallet when the link builds another, and takes new names', async () => {
    const { backup } = largestBackup('Vault')
    const renamed = { ...backup, name: 'Reserve', keyNames: backup.keyNames.map(() => '') }
    const another = { ...backup, descriptor: backup.descriptor.replace('multi(20', 'multi(1') }

    localStorage.clear()
    await loadWalletList(addressSession)
    await keepBackup(vault, backup)
    await updateListedBackup(vault, renamed)

    expect(walletList.value[0]?.backup).toEqual(renamed)
    expect(sameWallet(renamed, backup)).toBe(true)
    expect(sameWallet(renamed, another)).toBe(false)
    expect(sameWallet(renamed, { ...renamed, network: 'mainnet' })).toBe(false)
    await expect(keepBackup(vault, another)).rejects.toThrow(anotherWalletMessage)
    await expect(keepBackup(vault, { ...renamed, network: 'mainnet' })).rejects.toThrow(
      anotherWalletMessage,
    )
    expect(keptWallet(vault)).toEqual(renamed)
  })

  // A Saffron account's list lives at the relay, so a relay that started fresh has no copy of any
  // of its wallets, and whoever holds a link can set up another wallet under it first. Saffron
  // still knows which wallet it keeps each link for.
  it('holds a link to the wallet Saffron keeps it for, before the list has a copy', async () => {
    const { backup } = largestBackup('Vault')
    const another = { ...backup, descriptor: backup.descriptor.replace('multi(20', 'multi(1') }
    const relay = relayList()

    await loadWalletList(saffronSession)
    keepSaffronWallets(saffronSession.account, [
      { saffronWalletId: 'vault', name: 'Vault', secret: vault, backup },
    ])

    try {
      expect(keptWallet(vault)).toEqual(backup)
      await expect(keepBackup(vault, another)).rejects.toThrow(anotherWalletMessage)
      expect(relay().body).toBeNull()

      // The page remembers a link before it knows what the link holds. The entry takes Saffron's
      // wallet and its name with it, not the name of whatever is there.
      await rememberWallet(vault, 'Look-alike')

      expect(walletList.value).toEqual([{ secret: vault, name: 'Vault', myKeys: [], backup }])

      await keepBackup(vault, { ...backup, name: 'Reserve', createdAtHeight: 950_000 })

      expect(walletList.value[0]?.backup).toEqual({ ...backup, name: 'Reserve' })
    } finally {
      forgetSaffronWallets()
    }

    // Saffron may keep another link for the wallet later, and name this one no more.
    expect(keptWallet(vault)).toEqual({ ...backup, name: 'Reserve' })
    await expect(keepBackup(vault, another)).rejects.toThrow(anotherWalletMessage)
  })

  // Whoever sets a wallet up again under a link writes its height. Saffron's is the one that
  // stays, also where the list's first copy comes from the page before the link was remembered.
  it("keeps the block of Saffron's wallet in the list's first copy of it", async () => {
    relayList()
    await loadWalletList(saffronSession)
    keepSaffronWallets(saffronSession.account, [
      { saffronWalletId: 'treasury', name: 'Treasury', secret: treasury, backup: treasuryBackup },
    ])

    try {
      await keepBackup(treasury, { ...treasuryBackup, createdAtHeight: 950_000 })
    } finally {
      forgetSaffronWallets()
    }

    expect(keptWallet(treasury)).toEqual(treasuryBackup)
  })

  // A session from before Saffron named its wallets held its links to nothing, and the list may
  // have taken a look-alike as its copy then. Once Saffron names the wallet, its word stands.
  it("gives way to Saffron's wallet where the list's copy is another", async () => {
    const { backup } = largestBackup('Vault')
    const lookalike = { ...backup, descriptor: backup.descriptor.replace('multi(20', 'multi(1') }

    relayList()
    await loadWalletList(saffronSession)
    await keepBackup(vault, lookalike)
    keepSaffronWallets(saffronSession.account, [
      { saffronWalletId: 'vault', name: 'Vault', secret: vault, backup },
    ])

    try {
      expect(keptWallet(vault)).toEqual(backup)
      await expect(keepBackup(vault, lookalike)).rejects.toThrow(anotherWalletMessage)

      await rememberWallet(vault, 'Vault')
    } finally {
      forgetSaffronWallets()
    }

    expect(keptWallet(vault)).toEqual(backup)
  })

  it('gives an entry from before its copy the wallet Saffron keeps its link for', async () => {
    const { backup } = largestBackup('Vault')

    relayList()
    await loadWalletList(saffronSession)
    await rememberWallet(vault, 'Vault')
    keepSaffronWallets(saffronSession.account, [
      { saffronWalletId: 'vault', name: 'Vault', secret: vault, backup },
    ])

    try {
      await rememberWallet(vault, 'Vault')
    } finally {
      forgetSaffronWallets()
    }

    expect(keptWallet(vault)).toEqual(backup)
  })

  // Whoever sets a wallet up again writes its height, and a later one would start a recovery's
  // rescan too late.
  it('keeps the block its copy of a wallet was made at', async () => {
    const { backup } = largestBackup('Vault')

    localStorage.clear()
    await loadWalletList(addressSession)
    await keepBackup(vault, backup)
    await keepBackup(vault, { ...backup, name: 'Reserve', createdAtHeight: 950_000 })

    expect(walletList.value[0]?.backup).toEqual({ ...backup, name: 'Reserve' })
    expect(keptWallet(vault)).toEqual({ ...backup, name: 'Reserve' })
    expect(keptWallet(newWalletSecret())).toBeNull()
  })

  it('reads a list from before it kept backups, and refuses a damaged backup', async () => {
    relayList()
    vi.mocked(readWalletList).mockResolvedValueOnce(await vaultList(1))
    await loadWalletList(saffronSession)

    expect(walletList.value).toEqual([{ secret: vault, name: 'Vault', myKeys: [], backup: null }])

    const damaged = [{ secret: vault, name: 'Vault', myKeys: [], backup: { name: 'Vault' } }]
    const body = await sealJson(await listKey(), saffronSession.account, damaged)

    vi.mocked(readWalletList).mockResolvedValueOnce({ version: 2, body })
    await loadWalletList(saffronSession)

    expect(walletListState.value).toMatchObject({ kind: 'failed' })
  })

  it('fits fifty of the largest wallets', async () => {
    const wallets = Array.from({ length: 50 }, (_, count) => {
      const { backup, myKeys } = largestBackup(`Wallet ${count}`.padEnd(64, 'x'))

      return { secret: newWalletSecret(), name: backup.name, myKeys, backup }
    })
    const body = await sealJson(await listKey(), saffronSession.account, wallets)

    expect(body.length).toBeLessThanOrEqual(maximumListLength)
  })

  it("seals a Saffron account's list with its key, so the relay keeps only ciphertext", async () => {
    const relay = relayList()

    await loadWalletList(saffronSession)
    await rememberWallet(treasury, 'Treasury')

    const { body } = relay()

    expect(body).not.toContain('Treasury')
    expect(await openJson(await listKey(), saffronSession.account, body ?? '')).toEqual([
      { secret: treasury, name: 'Treasury', myKeys: [], backup: null },
    ])
    await expect(openJson(await listKey(), 'saffron-other', body ?? '')).rejects.toThrow()
  })

  it('keeps a slot rename from bringing back a wallet forgotten in another browser', async () => {
    const forgotten = await vaultList(3)
    const relay = relayList((list) => (list.version === 2 ? forgotten : list))

    await loadWalletList(saffronSession)
    await rememberWallet(vault, 'Vault')
    await keepBackup(treasury, treasuryBackup)
    await updateListedBackup(treasury, { ...treasuryBackup, keyNames: ['Alice', 'Bob'] })

    expect(walletList.value.map((wallet) => wallet.secret)).toEqual([vault])
    expect(relay()).toEqual(forgotten)
  })

  it('writes once more over a list another browser wrote, and gives up after a second', async () => {
    const raced = await vaultList(1)
    let writes = 0

    relayList((list) => (writes++ === 0 ? raced : list))
    await loadWalletList(saffronSession)
    await rememberWallet(treasury, 'Treasury')

    expect(walletList.value.map((wallet) => wallet.name)).toEqual(['Treasury', 'Vault'])

    const busy = await vaultList(0)

    relayList(() => ({ ...busy, version: writes++ }))
    await loadWalletList(saffronSession)
    await expect(rememberWallet(treasury, 'Treasury')).rejects.toThrow(busyListMessage)
  })

  it('refuses a fifty-first wallet', async () => {
    await loadWalletList(addressSession)

    for (let count = 0; count < 50; count += 1) await rememberWallet(newWalletSecret(), 'Wallet')

    await expect(rememberWallet(newWalletSecret(), 'One more')).rejects.toThrow(fullListMessage)
    expect(walletList.value).toHaveLength(50)
  })

  it("says so when the relay's list doesn't open with the account's key", async () => {
    vi.mocked(readWalletList).mockResolvedValue({
      version: 3,
      body: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    })

    await loadWalletList(saffronSession)

    expect(walletListState.value).toEqual({
      kind: 'failed',
      account: saffronSession.account,
      message: "Your list of wallets can't be read.",
    })
  })
})
