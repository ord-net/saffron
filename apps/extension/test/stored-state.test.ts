import { gapLimit } from '@saffron/core'
import { sealJson } from '@saffron/vault'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import { removeContact, saveContact } from '../src/background/services/address-book'
import {
  activeAddressScanState,
  scanMoreActiveAddresses,
} from '../src/background/services/address-scan'
import { setOutpointLabel } from '../src/background/services/coin-control'
import { currentReceiveAddresses, newReceiveAddress } from '../src/background/services/receive'
import {
  createVault,
  LockedError,
  lock,
  requireSession,
  unlock,
} from '../src/background/services/session'
import { setCollections } from '../src/background/services/settings'
import { syncActiveWallet } from '../src/background/services/sync'
import { resetVault } from '../src/background/services/vault-reset'
import { recordWalletTotal } from '../src/background/services/wallet-totals'
import {
  addLedgerWallet,
  addMnemonicWallet,
  addPrivateKeyWallet,
} from '../src/background/services/wallets'
import * as store from '../src/background/state/state-store'
import {
  loadWalletSecret,
  loadWalletState,
  updateWalletState,
} from '../src/background/state/state-store'
import {
  damagedStateMessage,
  newerStateMessage,
  parseWalletState,
} from '../src/background/state/stored-state'
import { accountStateFor, type WalletState } from '../src/background/state/wallet-state'
import { hostedPortalUrl, localPortalUrl } from '../src/config/portal'
import { localKeys, sessionKeys } from '../src/shared/storage-keys'
import { externalAddress, type FakeChain } from './fake-chain'
import {
  activeAccountState,
  mnemonic,
  paymentAddress,
  restartBrowser,
  send,
  startWallet,
  vaultPassword,
} from './service-setup'
import { ledgerOf } from './software-ledger'

async function storeSealed(key: string, purpose: string, value: unknown): Promise<void> {
  const session = await requireSession()
  const sealed = await sealJson(session.dataKey, session.vaultId, purpose, value)

  await fakeBrowser.storage.local.set({ [key]: sealed })
  await lock()
  await unlock(vaultPassword)
}

// A miniscript wallet as the state keeps one, under the seed the tests start with.
function vaultUnder(state: WalletState) {
  return {
    id: 'vault',
    name: 'Vault',
    kind: 'miniscript',
    parentWalletId: state.wallets[0]?.id,
    network: 'regtest',
    descriptor: 'wsh(pk(key))',
    localKeys: [0],
    createdAtHeight: 0,
    backupOfferedAt: null,
    backupExportedAt: null,
  }
}

describe('stored wallet state', () => {
  let state: WalletState
  let chain: FakeChain

  beforeEach(async () => {
    chain = await startWallet()
    state = structuredClone(await loadWalletState())
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await lock()
  })

  it('reads what Saffron saved, including account states saved before a field existed', () => {
    const walletId = state.wallets[0]?.id ?? ''
    const accountStates = {
      [`${walletId}:regtest`]: { scanned: true, sent: [{ txid: 'a', change: 1 }] },
    }
    const parsed = parseWalletState({ ...state, accountStates })

    expect(parseWalletState(state)).toEqual(state)
    expect(parsed.accountStates).toEqual(accountStates)
    expect(accountStateFor(parsed, walletId, 'regtest').stalledInscriptions).toEqual([])
    expect(accountStateFor(parsed, walletId, 'regtest')).toMatchObject({
      usedOrdinalsIndexes: [],
      addedOrdinalsIndexes: [],
      chosenOrdinalsIndex: 0,
    })
  })

  it.each([-1, 4])(
    'continues a legacy receive scan past its last confirmed index %i and its gap',
    async (confirmedReceiveIndex) => {
      const usedReceiveIndexes = [35]
      if (confirmedReceiveIndex >= 0) {
        usedReceiveIndexes.unshift(confirmedReceiveIndex)
        chain.fund(await paymentAddress('receive', confirmedReceiveIndex), 1_000n)
      }
      chain.fund(await paymentAddress('receive', 35), 2_000n)
      chain.fund(await paymentAddress('receive', 25), 10_000n)
      // These addresses could have been issued, reserved or found paid after the last sync.
      await storeSealed(localKeys.walletState, 'wallet-state', {
        ...state,
        accountStates: {
          [`${state.activeWalletId}:regtest`]: {
            scanned: true,
            confirmedReceiveIndex,
            issuedReceiveIndex: 30,
            reservedReceiveIndexes: [29],
            usedReceiveIndexes,
          },
        },
      })

      const scannedThrough = confirmedReceiveIndex + gapLimit
      const next = { start: scannedThrough + 1, end: scannedThrough + gapLimit }
      expect((await activeAddressScanState()).chains.receive).toMatchObject({
        scannedThrough,
        next,
      })
      const scan = await scanMoreActiveAddresses()
      expect(scan.checked.receive).toEqual(next)
      expect(scan.found.receive).toEqual([25])
      expect(scan.foundSats).toBe('10000')
    },
  )

  it('refuses used ordinals indexes that are no list of counts', () => {
    const walletId = state.wallets[0]?.id ?? ''
    const withIndexes = (usedOrdinalsIndexes: unknown) => ({
      ...state,
      accountStates: { [`${walletId}:regtest`]: { usedOrdinalsIndexes } },
    })

    expect(parseWalletState(withIndexes([0, 2])).accountStates).toEqual(
      withIndexes([0, 2]).accountStates,
    )
    expect(() => parseWalletState(withIndexes([-1]))).toThrow()
    expect(() => parseWalletState(withIndexes('0'))).toThrow()
  })

  it('refuses added ordinals indexes that are no list of counts, and a chosen one that is no count', () => {
    const walletId = state.wallets[0]?.id ?? ''
    const withAccountState = (accountState: Record<string, unknown>) => ({
      ...state,
      accountStates: { [`${walletId}:regtest`]: accountState },
    })
    const saved = withAccountState({ addedOrdinalsIndexes: [1, 3], chosenOrdinalsIndex: 3 })

    expect(parseWalletState(saved).accountStates).toEqual(saved.accountStates)
    expect(() => parseWalletState(withAccountState({ addedOrdinalsIndexes: [1.5] }))).toThrow()
    expect(() => parseWalletState(withAccountState({ addedOrdinalsIndexes: 1 }))).toThrow()
    expect(() => parseWalletState(withAccountState({ chosenOrdinalsIndex: -1 }))).toThrow()
    expect(() => parseWalletState(withAccountState({ chosenOrdinalsIndex: '1' }))).toThrow()
  })

  it('refuses state a newer Saffron saved, before it can be rewritten', async () => {
    await storeSealed(localKeys.walletState, 'wallet-state', { ...state, version: 4 })

    await expect(loadWalletState()).rejects.toThrow(newerStateMessage)
  })

  it('reads version 1, where an invite link was a portalLink, as version 3', () => {
    const vault = vaultUnder(state)
    const inviteLink = 'https://portal.example/#secret'
    const { addressBook: _omitted, ...withoutBook } = state
    const saved = {
      ...withoutBook,
      version: 1,
      wallets: [...state.wallets, { ...vault, portalLink: inviteLink }],
    }

    expect(parseWalletState(saved)).toEqual({
      ...state,
      version: 3,
      wallets: [...state.wallets, { ...vault, inviteLink }],
      addressBook: {},
    })
  })

  it('reads version 2, before the address book existed, as version 3 with an empty book', () => {
    const { addressBook: _omitted, ...withoutBook } = state
    const saved = { ...withoutBook, version: 2 }

    expect(parseWalletState(saved)).toEqual({
      ...state,
      version: 3,
      addressBook: {},
    })
  })

  it('preserves additional version 3 account fields when a contact is saved', async () => {
    const key = `${state.activeWalletId}:regtest`
    const account = { scanned: true, reservedReceiveIndex: 3, futureField: [7] }
    await storeSealed(localKeys.walletState, 'wallet-state', {
      ...state,
      accountStates: { [key]: account },
    })
    await saveContact({ name: 'Alice', bitcoinAddress: externalAddress, ordinalsAddress: null })
    await lock()
    await unlock(vaultPassword)
    expect((await loadWalletState()).accountStates[key]).toEqual(account)
  })

  it.each([
    {
      reservations: [...Array.from({ length: gapLimit }, (_, index) => index), 22],
      used: [],
      issued: 21,
      retained: [20, 21, 23],
    },
    { reservations: [10], used: [29], issued: 30, retained: [30] },
    { reservations: [25], used: [28], issued: 32, retained: [29, 30, 31, 32] },
    { reservations: [29, 33], used: [28], issued: 31, retained: [30, 31, 34] },
    { reservations: [10], used: [29, 32, 36], issued: 32, retained: [30, 31, 33] },
  ])(
    'preserves provable old issuances through index $issued past the recovery gap',
    async ({ reservations, used, issued, retained }) => {
      await storeSealed(localKeys.walletState, 'wallet-state', {
        ...state,
        accountStates: {
          [`${state.activeWalletId}:regtest`]: {
            scanned: true,
            issuedReceiveIndex: issued,
            reservedReceiveIndexes: reservations,
            usedReceiveIndexes: used,
          },
        },
      })
      const answer = await currentReceiveAddresses()
      expect(
        answer?.paymentAddresses
          .filter(({ index, unavailable }) => index >= gapLimit && !unavailable)
          .map(({ index }) => index),
      ).toEqual(retained)
    },
  )

  it('keeps possibly issued receive addresses visible after upgrading and unlocking again', async () => {
    await storeSealed(localKeys.walletState, 'wallet-state', {
      ...state,
      accountStates: {
        [`${state.activeWalletId}:regtest`]: {
          scanned: true,
          issuedReceiveIndex: 29,
          reservedReceiveIndexes: [
            ...Array.from({ length: gapLimit }, (_, index) => index + 6),
            30,
          ],
          usedReceiveIndexes: [28],
        },
      },
    })

    const rows = async () =>
      (await currentReceiveAddresses())?.paymentAddresses
        .filter(({ index }) => index >= 26)
        .map(({ index, unavailable }) => [index, unavailable])
    const expected = [
      [26, true],
      [27, true],
      [28, true],
      [29, undefined],
      [30, 'payout'],
      [31, undefined],
    ]
    expect(await rows()).toEqual(expected)
    await lock()
    await unlock(vaultPassword)
    expect(await rows()).toEqual(expected)
  })

  it.each([-1, 39])(
    'uses the live recovery window for uncertain legacy rows after upgrading at confirmed index %i',
    async (confirmedReceiveIndex) => {
      chain.fund(await paymentAddress('receive', 39), 1_000n)
      await storeSealed(localKeys.walletState, 'wallet-state', {
        ...state,
        accountStates: {
          [`${state.activeWalletId}:regtest`]: {
            scanned: true,
            issuedReceiveIndex: 40,
            confirmedReceiveIndex,
            usedReceiveIndexes: [19, 39],
          },
        },
      })

      const rows = async () =>
        (await currentReceiveAddresses())?.paymentAddresses
          .filter(({ index }) => [0, 30, 39, 40].includes(index))
          .map(({ index, unavailable }) => [index, unavailable])
      const onlyHistory = confirmedReceiveIndex === -1 ? true : undefined
      expect(await rows()).toEqual([
        [0, undefined],
        [30, onlyHistory],
        [39, onlyHistory],
        [40, undefined],
      ])

      // Persist the migration, then sync after the payment at 19 has disappeared.
      await newReceiveAddress()
      await syncActiveWallet()
      expect((await activeAccountState()).confirmedReceiveIndex).toBe(-1)
      expect(await rows()).toEqual([
        [0, undefined],
        [30, true],
        [39, true],
        [40, undefined],
      ])
    },
  )

  it('drops signing records and preserves receive indexes previously reserved through a listing', async () => {
    const [seed] = state.wallets
    if (seed?.kind !== 'mnemonic') throw new Error('No seed wallet')
    const ledger = {
      id: 'ledger',
      name: 'Nano',
      kind: 'ledger',
      network: 'regtest',
      fingerprint: 'f5acc2fd',
      accounts: seed.accounts[1],
    }
    const payout = await paymentAddress('receive', 1)
    const change = await paymentAddress('change', 2)
    const kept = { issuedReceiveIndex: 3, futureField: [7] }
    const history = {
      listings: [payout, payout, externalAddress, change, null].map((address, index) => ({
        outpoint: `${'aa'.repeat(32)}:${index}`,
        address,
        value: '50000',
        signedAt: 1,
      })),
      cosigned: [
        { txid: 'ab'.repeat(32), outpoints: [], changeIndex: 4, leaving: '1000', signedAt: 1 },
      ],
    }
    const saved = {
      ...state,
      wallets: [...state.wallets, ledger],
      accountStates: {
        [`${seed.id}:regtest`]: { ...kept, ...history },
        'ledger:regtest': { ...kept, ...history, reservedReceiveIndexes: [4] },
      },
    }
    const migrated = parseWalletState(saved)
    expect(migrated.accountStates).toEqual({
      [`${seed.id}:regtest`]: { ...kept, reservedReceiveIndexes: [1] },
      'ledger:regtest': { ...kept, reservedReceiveIndexes: [1, 4] },
    })
    expect(parseWalletState(migrated)).toEqual(migrated)
  })

  it('reads a stored address book and refuses damaged entries', () => {
    const entry = {
      id: 'contact-1',
      name: 'Alice',
      bitcoinAddress: externalAddress,
      ordinalsAddress: null,
      createdAt: 1_700_000_000_000,
    }
    const withBook = { ...state, addressBook: { regtest: [entry] } }

    expect(parseWalletState(withBook)).toEqual(withBook)

    const earlierContact = {
      ...entry,
      name: 'Al\u061cice',
      bitcoinAddress: externalAddress.toUpperCase(),
    }
    const earlierBook = { ...state, addressBook: { regtest: [earlierContact] } }
    expect(parseWalletState(earlierBook).addressBook.regtest).toEqual([
      { ...entry, name: 'Al\ufffdice' },
    ])

    const damagedBooks: unknown[] = [
      null,
      [],
      { testnet4: [entry] },
      { regtest: 'not-a-list' },
      { regtest: [entry, entry] },
      { regtest: [{ ...entry, id: '' }] },
      { regtest: [{ ...entry, name: '   ' }] },
      { regtest: [{ ...entry, name: 'a'.repeat(65) }] },
      { regtest: [{ ...entry, name: 'Alice\u202eBob' }] },
      { regtest: [{ ...entry, bitcoinAddress: null, ordinalsAddress: null }] },
      { regtest: [{ ...entry, bitcoinAddress: '   ' }] },
      { regtest: [{ ...entry, bitcoinAddress: 42 }] },
      { regtest: [{ ...entry, createdAt: -1 }] },
    ]

    for (const addressBook of damagedBooks) {
      expect(() => parseWalletState({ ...state, addressBook })).toThrow(damagedStateMessage)
    }
  })

  it('keeps old contacts editable and refuses to send to an address shared by two of them', async () => {
    const alice = {
      id: 'alice',
      name: 'Alice',
      bitcoinAddress: externalAddress.toUpperCase(),
      ordinalsAddress: null,
      createdAt: 1,
    }
    const bob = {
      ...alice,
      id: 'bob',
      name: 'Bob',
      bitcoinAddress: null,
      ordinalsAddress: externalAddress,
    }
    await storeSealed(localKeys.walletState, 'wallet-state', {
      ...state,
      addressBook: { regtest: [alice, bob] },
    })
    chain.fund(await paymentAddress('receive', 0), 50_000n)
    await expect(send('10000')).rejects.toThrow('Edit or remove the duplicate')
    await removeContact('alice')
    const preview = await send('10000')
    expect(preview.recipientCheck).toEqual({
      kind: 'contact',
      lane: 'ordinals',
      contactName: 'Bob',
    })
    expect(preview.needsRecipientCheck).toBe(true)
  })

  it('reads an invite link at a portal only another build may trust as none', () => {
    const savedWith = (inviteLink: string | null) => ({
      ...state,
      wallets: [...state.wallets, { ...vaultUnder(state), inviteLink }],
    })
    const atLocalPortal = [`${localPortalUrl}/#secret`, 'http://localhost:5174/#secret']
    const atOtherPortals = [`${hostedPortalUrl}/#secret`, 'https://portal.example/#secret']

    // Vitest's build takes the local portal as its own, as the build that kept the link did.
    for (const inviteLink of [...atLocalPortal, ...atOtherPortals]) {
      expect(parseWalletState(savedWith(inviteLink))).toEqual(savedWith(inviteLink))
    }

    vi.stubEnv('MODE', 'production')

    for (const inviteLink of atLocalPortal) {
      expect(parseWalletState(savedWith(inviteLink))).toEqual(savedWith(null))
    }

    for (const inviteLink of atOtherPortals) {
      expect(parseWalletState(savedWith(inviteLink))).toEqual(savedWith(inviteLink))
    }

    const versionOne = {
      ...state,
      version: 1,
      wallets: [...state.wallets, { ...vaultUnder(state), portalLink: atLocalPortal[0] }],
    }

    expect(parseWalletState(versionOne)).toEqual(savedWith(null))
  })

  it('saves a wallet without the invite link its build read as none', async () => {
    const inviteLink = `${localPortalUrl}/#secret`
    const keptLink = async () =>
      (await loadWalletState()).wallets.flatMap((wallet) =>
        wallet.kind === 'miniscript' ? [wallet.inviteLink] : [],
      )

    await storeSealed(localKeys.walletState, 'wallet-state', {
      ...state,
      wallets: [...state.wallets, { ...vaultUnder(state), inviteLink }],
    })
    expect(await keptLink()).toEqual([inviteLink])

    // A release build reads the state, and its next write saves what it read.
    await lock()
    vi.stubEnv('MODE', 'production')
    await unlock(vaultPassword)
    expect(await keptLink()).toEqual([null])
    await updateWalletState((current) => ({ state: current, result: undefined }))

    // So the build that kept the link reads none either.
    await lock()
    vi.unstubAllEnvs()
    await unlock(vaultPassword)
    expect(await keptLink()).toEqual([null])
  })

  it('refuses a damaged shape', () => {
    const [wallet] = state.wallets

    if (!wallet) throw new Error('No wallet')

    const damaged: unknown[] = [
      null,
      { ...state, version: '1' },
      { ...state, wallets: {} },
      { ...state, wallets: [wallet, wallet] },
      { ...state, wallets: [{ ...wallet, kind: 'watch-only' }] },
      { ...state, wallets: [{ ...wallet, accounts: { 2: {} } }] },
      { ...state, activeWalletId: 7 },
      { ...state, accountStates: { [`${wallet.id}:regtest`]: { usedChangeIndexes: [-2] } } },
      { ...state, accountStates: { [`${wallet.id}:regtest`]: { coinLabels: ['note'] } } },
      { ...state, accountStates: { [`${wallet.id}:regtest`]: { coinLabels: { a: 7 } } } },
      { ...state, accountStates: { [`${wallet.id}:regtest`]: { sent: [{ txid: 'a' }] } } },
      { ...state, accountStates: { [`${wallet.id}:regtest`]: { stalledInscriptions: 'a' } } },
      { ...state, accountStates: { [`${wallet.id}:regtest`]: { stalledInscriptions: [7] } } },
    ]

    for (const value of damaged) {
      expect(() => parseWalletState(value)).toThrow(damagedStateMessage)
    }
  })

  it('reads a Ledger wallet, and refuses one without its network or fingerprint', () => {
    const [wallet] = state.wallets

    if (wallet?.kind !== 'mnemonic') throw new Error('No seed wallet')

    const ledger = {
      id: 'ledger',
      name: 'Nano',
      kind: 'ledger',
      network: 'regtest',
      fingerprint: 'f5acc2fd',
      accounts: wallet.accounts[1],
    }
    const withLedger = { ...state, wallets: [...state.wallets, ledger] }

    expect(parseWalletState(withLedger)).toEqual(withLedger)

    for (const damaged of [
      { ...ledger, network: 'testnet4' },
      { ...ledger, fingerprint: 'F5ACC2FD' },
      { ...ledger, accounts: { ordinalsExtendedPublicKey: 'xpub' } },
    ]) {
      expect(() => parseWalletState({ ...state, wallets: [damaged] })).toThrow(damagedStateMessage)
    }

    const { fingerprint: _omitted, ...legacySeed } = wallet

    expect(parseWalletState({ ...state, wallets: [legacySeed] }).wallets).toEqual([legacySeed])
    expect(
      parseWalletState({ ...state, wallets: [{ ...legacySeed, fingerprint: '73c5da0a' }] }).wallets,
    ).toEqual([{ ...legacySeed, fingerprint: '73c5da0a' }])

    for (const badFingerprint of ['73C5DA0A', '73c5da0', '73c5da0aa', 'zzzzzzzz', 123]) {
      expect(() =>
        parseWalletState({ ...state, wallets: [{ ...legacySeed, fingerprint: badFingerprint }] }),
      ).toThrow(damagedStateMessage)
    }
  })

  it('refuses a damaged wallet secret', async () => {
    const walletId = state.wallets[0]?.id ?? ''

    await storeSealed(localKeys.walletSecret(walletId), `wallet-secret:${walletId}`, {
      kind: 'mnemonic',
      mnemonic: 12,
    })

    await expect(loadWalletSecret(walletId)).rejects.toThrow(damagedStateMessage)
  })

  it('keeps a write that lands while a read of the stored state is under way', async () => {
    const first = `${'aa'.repeat(32)}:0`
    const second = `${'bb'.repeat(32)}:1`

    await restartBrowser()
    await unlock(vaultPassword)

    const read = holdRead(localKeys.walletState)
    const reading = loadWalletState()

    await read.held
    await setOutpointLabel(first, 'First')
    read.release()
    await reading
    await setOutpointLabel(second, 'Second')
    await restartBrowser()
    await unlock(vaultPassword)

    expect((await activeAccountState()).coinLabels).toEqual({
      [first]: 'First',
      [second]: 'Second',
    })
  })

  it('keeps nothing a read opened while the vault was reset, so a new vault starts empty', async () => {
    await restartBrowser()
    await unlock(vaultPassword)

    const read = holdRead(localKeys.walletState)
    const reading = loadWalletState()

    await read.held
    await resetVault()
    read.release()
    await expect(reading).rejects.toBeInstanceOf(LockedError)

    await createVault(vaultPassword)
    expect((await loadWalletState()).wallets).toEqual([])
  })

  it('adds no key to a new vault whose script type was being read when Saffron was reset', async () => {
    const read = chain.hold()
    const adding = addPrivateKeyWallet({ name: '', privateKey: '01'.repeat(32), scriptType: null })

    await read.held
    await resetVault()
    await createVault(vaultPassword)
    read.release()
    await expect(adding).rejects.toBeInstanceOf(LockedError)

    expect((await loadWalletState()).wallets).toEqual([])
  })

  it.each([
    ['recovery phrase', () => addMnemonicWallet({ name: '', mnemonic, passphrase: 'another' })],
    [
      'private key',
      () => addPrivateKeyWallet({ name: '', privateKey: '01'.repeat(32), scriptType: 'p2tr' }),
    ],
    [
      'Ledger',
      async () => addLedgerWallet({ name: '', network: 'regtest', keys: (await ledgerOf()).keys }),
    ],
  ] as const)('keeps a %s import out of a replacement vault', async (_, add) => {
    // The import has read the old state when the reset lands.
    vi.spyOn(store, 'loadWalletState').mockImplementationOnce(async () => {
      await resetVault()
      await createVault(vaultPassword)

      return state
    })

    await expect(add()).rejects.toBeInstanceOf(LockedError)
    expect(Object.keys(await fakeBrowser.storage.local.get(null))).toEqual([localKeys.vault])
  })

  it('clears a wallet secret whose write was already under way at reset', async () => {
    const id = crypto.randomUUID()

    vi.spyOn(crypto, 'randomUUID').mockReturnValueOnce(id)
    const write = holdWrite(localKeys.walletSecret(id), 'local')
    const adding = addPrivateKeyWallet({
      name: '',
      privateKey: '01'.repeat(32),
      scriptType: 'p2tr',
    })

    await write.held
    const resetting = resetVault()

    await macrotask()
    write.release()
    await resetting
    await expect(adding).rejects.toBeInstanceOf(LockedError)
    expect(await fakeBrowser.storage.local.get(null)).toEqual({})
  })

  it.each(['snapshot', 'derived addresses'])(
    'leaves nothing of the %s a sync was storing when Saffron was reset',
    async (part) => {
      chain.fund(await paymentAddress('receive', 0), 50_000n)

      const write =
        part === 'snapshot'
          ? holdWrite(sessionKeys.snapshot(state.wallets[0]?.id ?? '', 'regtest'))
          : holdWrite(localKeys.derivedAddresses, 'local')
      const syncing = syncActiveWallet()

      await write.held

      const resetting = resetVault()

      await macrotask()
      write.release()
      await resetting
      await expect(syncing).rejects.toBeInstanceOf(LockedError)

      expect(await fakeBrowser.storage.session.get(null)).toEqual({})
      expect(await fakeBrowser.storage.local.get(null)).toEqual({})
    },
  )

  it("leaves nothing of a wallet's total that was being recorded when Saffron was reset", async () => {
    const write = holdWrite(sessionKeys.walletTotals('regtest'))
    const recording = recordWalletTotal(state.wallets[0]?.id ?? '', 'regtest', '50000')

    await write.held

    const resetting = resetVault()

    await macrotask()
    write.release()
    await resetting
    await recording

    expect(await fakeBrowser.storage.session.get(null)).toEqual({})
  })

  it('leaves nothing of a setting that was being changed when Saffron was reset', async () => {
    const write = holdWrite(localKeys.settings, 'local')
    const changing = setCollections(false)

    await write.held

    const resetting = resetVault()

    await macrotask()
    write.release()
    await resetting
    await changing

    expect(await fakeBrowser.storage.local.get(null)).toEqual({})
  })

  it('keeps nothing a read opened when Saffron locked while it was checking the session', async () => {
    await restartBrowser()
    await unlock(vaultPassword)

    const read = holdRead(localKeys.vault)
    const reading = loadWalletState()

    await read.held
    await lock()
    read.release()

    await expect(reading).rejects.toBeInstanceOf(LockedError)
  })

  it("hands over no wallet's key that Saffron locked while reading", async () => {
    const id = (await loadWalletState()).activeWalletId ?? ''
    const read = holdRead(localKeys.walletSecret(id))
    const reading = loadWalletSecret(id)

    await read.held
    await lock()
    read.release()

    await expect(reading).rejects.toBeInstanceOf(LockedError)
  })

  it('keeps no send plan, nor its secrets, that Saffron locked while storing', async () => {
    chain.fund(await paymentAddress('receive', 0), 50_000n)

    const write = holdWrite(sessionKeys.pendingPlan)
    const preparing = send('10000')

    await write.held
    await lock()
    write.release()

    await expect(preparing).rejects.toBeInstanceOf(LockedError)
    expect(await fakeBrowser.storage.session.get(sessionKeys.pendingPlan)).toEqual({})
  })

  it('keeps no send plan stored after a lock listed what to remove, and before it removed it', async () => {
    chain.fund(await paymentAddress('receive', 0), 50_000n)

    const write = holdWrite(sessionKeys.pendingPlan)
    const preparing = send('10000')

    await write.held

    const removal = holdRemove()
    const locking = lock()

    await removal.held
    write.release()

    const prepared = await preparing.then(
      () => 'stored',
      (error: unknown) => error,
    )

    removal.release()
    await locking

    expect(prepared).toBeInstanceOf(LockedError)
    expect(await fakeBrowser.storage.session.get(sessionKeys.pendingPlan)).toEqual({})
  })

  it('keeps no send plan built while a lock was already under way', async () => {
    chain.fund(await paymentAddress('receive', 0), 50_000n)

    const removal = holdRemove()
    const locking = lock()

    await removal.held

    const prepared = await send('10000').then(
      () => 'stored',
      (error: unknown) => error,
    )

    removal.release()
    await locking

    expect(prepared).toBeInstanceOf(LockedError)
    expect(await fakeBrowser.storage.session.get(sessionKeys.pendingPlan)).toEqual({})
  })

  it('keeps no word of a payment address written after a lock listed what to remove, and before it removed it', async () => {
    await syncActiveWallet()
    await lock()
    await unlock(vaultPassword)

    const write = holdWrite(sessionKeys.shownPaymentAddress)
    const giving = newReceiveAddress()

    await write.held

    const removal = holdRemove()
    const locking = lock()

    await removal.held
    write.release()
    await giving
    removal.release()
    await locking

    expect(await fakeBrowser.storage.session.get(sessionKeys.shownPaymentAddress)).toEqual({})
  })

  it('keeps no word of a payment address written after a lock that landed as it was given out', async () => {
    await syncActiveWallet()

    const write = holdWrite(sessionKeys.shownPaymentAddress)
    const giving = newReceiveAddress()

    await write.held
    await lock()
    write.release()
    await giving

    expect(await fakeBrowser.storage.session.get(sessionKeys.shownPaymentAddress)).toEqual({})
  })
})

// The next removal from session storage waits until released, then removes what it was given.
function holdRemove(): { held: Promise<void>; release: () => void } {
  const remove = fakeBrowser.storage.session.remove.bind(fakeBrowser.storage.session)
  let markHeld = () => {}
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    markHeld = resolve
  })
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  let holding = true

  vi.spyOn(fakeBrowser.storage.session, 'remove').mockImplementation(async (keys) => {
    if (holding) {
      holding = false
      markHeld()
      await released
    }

    return remove(keys)
  })

  return { held, release: () => release() }
}

// Long enough for everything that waits on storage alone, which the fake answers at once.
function macrotask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

// The next write of this key, a session one unless said, waits until released, then writes what it
// was given.
function holdWrite(
  key: string,
  area: 'session' | 'local' = 'session',
): { held: Promise<void>; release: () => void } {
  const storage = fakeBrowser.storage[area]
  const write = storage.set.bind(storage)
  let markHeld = () => {}
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    markHeld = resolve
  })
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  let holding = true

  vi.spyOn(storage, 'set').mockImplementation(async (items) => {
    if (holding && key in items) {
      holding = false
      markHeld()
      await released
    }

    return write(items)
  })

  return { held, release: () => release() }
}

// The next read of this stored key takes what is stored now, and answers only once released.
function holdRead(key: string): { held: Promise<void>; release: () => void } {
  const read = fakeBrowser.storage.local.get.bind(fakeBrowser.storage.local)
  let markHeld = () => {}
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    markHeld = resolve
  })
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  let holding = true

  vi.spyOn(fakeBrowser.storage.local, 'get').mockImplementation(async (keys) => {
    const values = await read(keys as never)

    if (holding && [keys].flat().includes(key)) {
      holding = false
      markHeld()
      await released
    }

    return values
  })

  return { held, release: () => release() }
}
