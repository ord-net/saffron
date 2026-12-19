import { h } from 'preact'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import { appState as readAppState } from '../src/background/services/app-state'
import { chooseOrdinalsAddress, newOrdinalsAddress } from '../src/background/services/receive'
import { loadSettings, setInscriptionAddresses } from '../src/background/services/settings'
import { syncActiveWallet } from '../src/background/services/sync'
import { addLedgerWallet, addPrivateKeyWallet } from '../src/background/services/wallets'
import { groupedCollections } from '../src/shared/collection-value'
import { localKeys } from '../src/shared/storage-keys'
import type {
  AppState,
  InscriptionAddresses,
  SnapshotCollections,
  WalletSnapshot,
} from '../src/shared/wallet-types'
import { elsewhereMessage, nothingOnPrimaryMessage } from '../src/ui/format/coins-elsewhere'
import { listInscriptions } from '../src/ui/format/listed-inscriptions'
import { CollectionScreen } from '../src/ui/pages/popup/collection-screen'
import { InscriptionsTab } from '../src/ui/pages/popup/home/inscriptions-tab'
import { InscriptionSettings } from '../src/ui/pages/popup/inscription-settings'
import { appState, resetSyncTracking } from '../src/ui/stores/app'
import { resetTo } from '../src/ui/stores/navigation'
import {
  buttonNamed,
  click,
  screen,
  serve,
  show,
  snapshotInscription,
  snapshotUtxo,
  walletSnapshot,
  walletState,
} from './popup-render'
import { asMainnetBuild, ordinalsAddress, startWallet } from './service-setup'
import { ledgerOf } from './software-ledger'

const primary = 'bcrt1pprimary'
const other = 'bcrt1pother'
const payment = 'bcrt1qpayment'
const wizards = { slug: 'wizards', name: 'Wizards', floor: 150_000 }

function outpoint(vout: number): string {
  return `${'a'.repeat(64)}:${vout}`
}

const inscriptions = [
  snapshotInscription({ id: 'on-primary', number: 4, outpoint: outpoint(0), address: primary }),
  snapshotInscription({ id: 'on-other', number: 3, outpoint: outpoint(1), address: other }),
  snapshotInscription({ id: 'on-other-too', number: 2, outpoint: outpoint(1), address: other }),
  snapshotInscription({
    id: 'on-payment',
    number: 1,
    outpoint: outpoint(2),
    address: payment,
    protected: false,
  }),
]

function held(counts: [number, number, number] = [1, 2, 1]): WalletSnapshot {
  return walletSnapshot({
    inscriptions,
    utxos: [
      snapshotUtxo({
        outpoint: outpoint(0),
        address: primary,
        role: 'ordinals',
        inscriptionCount: counts[0],
      }),
      snapshotUtxo({
        outpoint: outpoint(1),
        address: other,
        role: 'ordinals',
        inscriptionCount: counts[1],
      }),
      snapshotUtxo({
        outpoint: outpoint(2),
        address: payment,
        role: 'receive',
        inscriptionCount: counts[2],
      }),
    ],
  })
}

function listedIds(snapshot: WalletSnapshot, address: string | null, from: InscriptionAddresses) {
  return listInscriptions(snapshot, address, from).inscriptions.map(({ id }) => id)
}

describe('the inscriptions Home lists', () => {
  it('are those on the primary protected address and on payment addresses', () => {
    expect(listInscriptions(held(), primary, 'primary')).toMatchObject({ elsewhere: 2, beyond: 0 })
    expect(listedIds(held(), primary, 'primary')).toEqual(['on-primary', 'on-payment'])
  })

  it('are all of them once every address is listed, and in a wallet of one protected address', () => {
    const all = ['on-primary', 'on-other', 'on-other-too', 'on-payment']

    expect(listInscriptions(held(), primary, 'all')).toMatchObject({ elsewhere: 0, beyond: 0 })
    expect(listedIds(held(), primary, 'all')).toEqual(all)
    expect(listedIds(held(), null, 'primary')).toEqual(all)
  })

  it('count what a coin holds past the ones it lists, apart from what is on other addresses', () => {
    const crowded = held([25, 30, 1])

    expect(listInscriptions(crowded, primary, 'primary')).toMatchObject({
      elsewhere: 30,
      beyond: 24,
    })
    expect(listInscriptions(crowded, primary, 'all')).toMatchObject({ elsewhere: 0, beyond: 52 })
  })
})

function collectionsOf(): SnapshotCollections {
  return {
    version: 'first',
    asOf: Math.floor(Date.now() / 1_000),
    readAt: Date.now(),
    failure: null,
    ...groupedCollections(
      inscriptions,
      { 'on-primary': 'wizards', 'on-other': 'wizards', 'on-other-too': null, 'on-payment': null },
      new Map([[wizards.slug, wizards]]),
    ),
  }
}

function holding(
  from: InscriptionAddresses,
  collections: SnapshotCollections | null = null,
  primaryOrdinalsAddress: string | null = primary,
): AppState {
  const state = walletState({ ...held(), collections })

  return {
    ...state,
    settings: { ...state.settings, inscriptionAddresses: from },
    primaryOrdinalsAddress,
  }
}

function tileIds(): (string | null)[] {
  return [...screen().querySelectorAll('[aria-label="Inscriptions"] button')].map((tile) =>
    tile.getAttribute('data-testid'),
  )
}

function rowTexts(): string[] {
  return [...screen().querySelectorAll('[aria-label="Collections"] button')].map((row) =>
    [...row.children]
      .slice(1)
      .map((part) => part.textContent)
      .join(''),
  )
}

function elsewhereLine(): string | undefined {
  return screen().querySelector('[data-testid="inscriptions-elsewhere"]')?.textContent ?? undefined
}

describe('the Inscriptions tab of a wallet with several protected addresses', () => {
  beforeEach(() => {
    fakeBrowser.reset()
    localStorage.clear()
    resetSyncTracking()
    resetTo({ name: 'home' })
    serve(() => ({ ok: true, result: null }))
  })

  afterEach(async () => {
    await show(null)
  })

  it("lists the primary address's inscriptions, and says how many more the others hold", async () => {
    appState.value = holding('primary')
    await show(h(InscriptionsTab, {}))

    expect(tileIds()).toEqual(['inscription-on-primary', 'inscription-on-payment'])
    expect(elsewhereLine()).toBe(elsewhereMessage(2))
    expect(elsewhereLine()).toContain('2 more on your other protected addresses')
  })

  it('lists every address’s once Settings says so', async () => {
    appState.value = holding('all')
    await show(h(InscriptionsTab, {}))

    expect(tileIds()).toHaveLength(4)
    expect(elsewhereLine()).toBeUndefined()
  })

  it('follows the primary address', async () => {
    appState.value = holding('primary', null, other)
    await show(h(InscriptionsTab, {}))

    expect(tileIds()).toEqual([
      'inscription-on-other',
      'inscription-on-other-too',
      'inscription-on-payment',
    ])
    expect(elsewhereLine()).toBe(elsewhereMessage(1))
  })

  it('says so when the primary address holds none', async () => {
    const state = holding('primary')

    appState.value = { ...state, primaryOrdinalsAddress: 'bcrt1pempty' }
    await show(h(InscriptionsTab, {}))

    expect(tileIds()).toEqual(['inscription-on-payment'])

    appState.value = {
      ...state,
      primaryOrdinalsAddress: 'bcrt1pempty',
      snapshot: walletSnapshot({
        inscriptions: inscriptions.slice(0, 3),
        utxos: held().utxos.slice(0, 2),
      }),
    }
    await show(h(InscriptionsTab, {}))

    expect(tileIds()).toEqual([])
    expect(screen().textContent).toContain(nothingOnPrimaryMessage)
    expect(elsewhereLine()).toBe(elsewhereMessage(3))
  })

  it('counts and values a collection for the inscriptions listed alone', async () => {
    appState.value = holding('primary', collectionsOf())
    await show(h(InscriptionsTab, {}))

    expect(rowTexts()).toEqual(['Wizards1 inscription0.0015'])
    expect(screen().querySelector('[data-testid="floor-value"]')?.textContent).toBe('0.0015')
    expect(tileIds()).toEqual(['inscription-on-payment'])

    appState.value = holding('all', collectionsOf())
    await show(h(InscriptionsTab, {}))

    expect(rowTexts()).toEqual(['Wizards2 inscriptions0.003'])
  })

  it('shows a collection with the inscriptions listed alone', async () => {
    appState.value = holding('primary', collectionsOf())
    await show(h(CollectionScreen, { slug: 'wizards' }))

    expect(screen().querySelector('dl > div')?.textContent).toBe('Inscriptions1')
    expect(tileIds()).toEqual(['inscription-on-primary'])
  })
})

describe('the inscriptions setting', () => {
  afterEach(async () => {
    await show(null)
  })

  it('chooses between the primary address and all addresses', async () => {
    const changes: InscriptionAddresses[] = []
    const { settings } = walletState()

    await show(
      h(InscriptionSettings, { settings, onChange: (addresses) => changes.push(addresses) }),
    )
    await click(buttonNamed('All addresses'))

    expect(changes).toEqual(['all'])
  })
})

describe('what the service worker keeps and tells a page', () => {
  beforeEach(async () => {
    await startWallet()
  })

  it('lists the primary address’s inscriptions until told otherwise, in settings stored before too', async () => {
    const { inscriptionAddresses: _unset, ...stored } = await loadSettings()

    await fakeBrowser.storage.local.set({ [localKeys.settings]: stored })

    expect((await loadSettings()).inscriptionAddresses).toBe('primary')

    await setInscriptionAddresses('all')

    expect((await loadSettings()).inscriptionAddresses).toBe('all')
    await expect(setInscriptionAddresses('some' as InscriptionAddresses)).rejects.toThrow(
      'Choose the primary address or all addresses',
    )
  })

  it('names the primary protected address of a wallet with several, as it changes', async () => {
    await syncActiveWallet()

    expect((await readAppState()).primaryOrdinalsAddress).toBe(await ordinalsAddress(0))

    await newOrdinalsAddress()

    expect((await readAppState()).primaryOrdinalsAddress).toBe(await ordinalsAddress(0))

    await chooseOrdinalsAddress({ index: 1 })

    expect((await readAppState()).primaryOrdinalsAddress).toBe(await ordinalsAddress(1))
  })

  it('names none of a wallet with one address', async () => {
    await addPrivateKeyWallet({
      name: '',
      privateKey: '0000000000000000000000000000000000000000000000000000000000000001',
      scriptType: 'p2tr',
    })

    expect((await readAppState()).primaryOrdinalsAddress).toBeNull()
  })

  it('names none of a Ledger wallet whose keys are for another network than the build runs', async () => {
    const { keys } = await ledgerOf()

    await addLedgerWallet({ name: 'Nano', network: 'regtest', keys })

    expect((await readAppState()).primaryOrdinalsAddress).toMatch(/^bcrt1p/)

    asMainnetBuild()

    expect((await readAppState()).primaryOrdinalsAddress).toBeNull()
  })
})
