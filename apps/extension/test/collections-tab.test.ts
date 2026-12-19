import { maximumFloorAgeSeconds } from '@saffron/chain'
import { h } from 'preact'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import { groupedCollections } from '../src/shared/collection-value'
import { pageKeys, sessionKeys } from '../src/shared/storage-keys'
import type { AppState, SnapshotCollections } from '../src/shared/wallet-types'
import { CollectionScreen, collectionGoneMessage } from '../src/ui/pages/popup/collection-screen'
import { CollectionSettings } from '../src/ui/pages/popup/collection-settings'
import { InscriptionsTab } from '../src/ui/pages/popup/home/inscriptions-tab'
import { appState, resetSyncTracking, watchSnapshots } from '../src/ui/stores/app'
import { currentScreen, resetTo } from '../src/ui/stores/navigation'
import {
  buttonNamed,
  click,
  menuItemNamed,
  requestsFor,
  screen,
  serve,
  settle,
  show,
  snapshotInscription,
  walletSnapshot,
  walletState,
} from './popup-render'

const wizards = { slug: 'wizards', name: 'Wizards', floor: 150_000 }
const apes = { slug: 'apes', name: 'Apes', floor: 400_000 }
const quiet = { slug: 'quiet', name: 'Quiet', floor: 90_000 }
const unlisted = { slug: 'unlisted', name: 'Unlisted', floor: null }
const described = new Map([wizards, apes, quiet, unlisted].map((listed) => [listed.slug, listed]))
const inscriptions = ['wizard-1', 'wizard-2', 'ape', 'still', 'unpriced', 'alone'].map(
  (id, index) => snapshotInscription({ id, number: index + 1 }),
)
const answers = {
  'wizard-1': 'wizards',
  'wizard-2': 'wizards',
  ape: 'apes',
  still: 'quiet',
  unpriced: 'unlisted',
  alone: null,
}

function collectionsOf(overrides: Partial<SnapshotCollections> = {}): SnapshotCollections {
  return {
    version: 'first',
    asOf: Math.floor(Date.now() / 1_000),
    readAt: Date.now(),
    failure: null,
    ...groupedCollections(inscriptions, answers, described),
    ...overrides,
  }
}

function holding(collections: SnapshotCollections | null, on = true): AppState {
  const state = walletState({ inscriptions, collections })

  return { ...state, settings: { ...state.settings, collections: on } }
}

// Each collection's row as it reads, after the square that draws one of its inscriptions.
function rowTexts(): string[] {
  return [...screen().querySelectorAll('[aria-label="Collections"] button')].map((row) =>
    [...row.children]
      .slice(1)
      .map((part) => part.textContent)
      .join(''),
  )
}

function tileIds(): (string | null)[] {
  return [...screen().querySelectorAll('[aria-label="Inscriptions"] button')].map((tile) =>
    tile.getAttribute('data-testid'),
  )
}

let requests: ReturnType<typeof serve>['requests']

beforeEach(() => {
  fakeBrowser.reset()
  localStorage.clear()
  resetSyncTracking()
  resetTo({ name: 'home' })
  requests = serve(() => ({ ok: true, result: null })).requests
})

afterEach(async () => {
  await show(null)
  vi.useRealTimers()
})

describe('the Inscriptions tab with collections', () => {
  it('lists each collection with what the wallet holds of it and its value, dearest first', async () => {
    appState.value = holding(collectionsOf())
    await show(h(InscriptionsTab, {}))

    expect(rowTexts()).toEqual([
      'Apes1 inscription0.004',
      'Wizards2 inscriptions0.003',
      'Quiet1 inscription0.0009',
      'Unlisted1 inscriptionNo floor price',
    ])
    expect(screen().querySelector('[data-testid="floor-value"]')?.textContent).toBe('0.0079')
    expect(screen().textContent).toContain('Estimated floor value')
  })

  // Its coin isn't protected, and a row would otherwise hide what the inscription's tile says.
  it('marks a collection that holds an inscription on a payment address', async () => {
    const state = holding(collectionsOf())
    const held = inscriptions.map((inscription) =>
      inscription.id === 'wizard-2' ? { ...inscription, protected: false } : inscription,
    )

    appState.value = {
      ...state,
      snapshot: walletSnapshot({ inscriptions: held, collections: collectionsOf() }),
    }
    await show(h(InscriptionsTab, {}))

    expect(rowTexts().filter((row) => row.includes('Payment'))).toEqual([
      'Wizards2 inscriptionsPayment0.003',
    ])
  })

  it('shows the inscriptions in no collection as tiles under the collections', async () => {
    appState.value = holding(collectionsOf())
    await show(h(InscriptionsTab, {}))

    expect(screen().textContent).toContain('Other inscriptions')
    expect(tileIds()).toEqual(['inscription-alone'])
  })

  it('says how many inscriptions the value leaves out', async () => {
    appState.value = holding(collectionsOf({ unchecked: 2 }))
    await show(h(InscriptionsTab, {}))

    expect(screen().querySelector('[data-testid="unchecked-inscriptions"]')?.textContent).toBe(
      "Leaves out 2 inscriptions Saffron hasn't checked yet.",
    )
  })

  it('orders the collections as chosen, and keeps the choice', async () => {
    appState.value = holding(collectionsOf())
    await show(h(InscriptionsTab, {}))
    await click(menuItemNamed('Sort collections', 'Name'))

    expect(rowTexts().map((text) => text.slice(0, 4))).toEqual(['Apes', 'Quie', 'Unli', 'Wiza'])
    expect(localStorage.getItem(pageKeys.collectionSort)).toBe('name')

    await click(menuItemNamed('Sort collections', 'Count'))

    expect(rowTexts()[0]).toContain('Wizards')
  })

  it('shows no value once the floors are more than an hour old', async () => {
    appState.value = holding(
      collectionsOf({ asOf: Math.floor(Date.now() / 1_000) - maximumFloorAgeSeconds - 1 }),
    )
    await show(h(InscriptionsTab, {}))

    expect(rowTexts()).toContain('Wizards2 inscriptions')
    expect(screen().textContent).not.toContain('Estimated floor value')
    expect(screen().textContent).toContain('4 collections')
  })

  it('asks for the collections when it opens, and again after a sync', async () => {
    appState.value = holding(null)
    await show(h(InscriptionsTab, {}))
    await settle()

    expect(requestsFor(requests, 'collections.refresh')).toBe(1)

    appState.value = holding(null)
    appState.value = {
      ...holding(null),
      snapshot: walletSnapshot({ inscriptions, syncedAt: 2 }),
    }
    await settle()

    expect(requestsFor(requests, 'collections.refresh')).toBe(2)
  })

  it('opens a collection from its row', async () => {
    appState.value = holding(collectionsOf())
    await show(h(InscriptionsTab, {}))
    await click(screen().querySelector('[data-testid="collection-wizards"]') ?? undefined)

    expect(currentScreen.value).toEqual({ name: 'collection', slug: 'wizards' })
  })
})

describe('the Inscriptions tab without collections', () => {
  it('lists every inscription as a tile before any are read', async () => {
    appState.value = holding(null)
    await show(h(InscriptionsTab, {}))

    expect(tileIds()).toHaveLength(inscriptions.length)
    expect(screen().querySelector('[aria-label="Collections"]')).toBeNull()
    expect(screen().textContent).not.toContain('Other inscriptions')
  })

  it('asks for nothing on a network whose build names no collections API', async () => {
    const state = holding(null)

    appState.value = { ...state, settings: { ...state.settings, network: 'mainnet' } }
    await show(h(InscriptionsTab, {}))
    await settle()

    expect(tileIds()).toHaveLength(inscriptions.length)
    expect(requests).toEqual([])
  })

  it('does the same switched off, and asks for nothing', async () => {
    appState.value = holding(collectionsOf(), false)
    await show(h(InscriptionsTab, {}))
    await settle()

    expect(tileIds()).toHaveLength(inscriptions.length)
    expect(screen().querySelector('[aria-label="Collections"]')).toBeNull()
    expect(requests).toEqual([])
  })

  it('says why a read failed over the tiles, and reads again on Try again', async () => {
    appState.value = holding(
      collectionsOf({ failure: "Saffron can't reach the collections server." }),
    )
    await show(h(InscriptionsTab, {}))
    await settle()

    expect(screen().querySelector('[role="alert"]')?.textContent).toContain(
      "Saffron couldn't read collections",
    )
    expect(screen().querySelector('[data-testid="collections-error"]')?.textContent).toBe(
      "Saffron can't reach the collections server.",
    )
    expect(tileIds()).toHaveLength(inscriptions.length)

    await click(buttonNamed('Try again'))
    await settle()

    expect(requestsFor(requests, 'collections.refresh')).toBe(2)
  })

  it('shows a request that failed in the same card', async () => {
    fakeBrowser.reset()
    serve(() => ({ ok: false, error: 'Session storage is full.' }))
    appState.value = holding(null)
    await show(h(InscriptionsTab, {}))
    await settle()

    expect(screen().querySelector('[data-testid="collections-error"]')?.textContent).toBe(
      'Session storage is full.',
    )
  })

  it('shows no card for a request that failed once collections are switched off', async () => {
    fakeBrowser.reset()
    serve(() => ({ ok: false, error: 'Session storage is full.' }))
    appState.value = holding(null)
    await show(h(InscriptionsTab, {}))
    await settle()
    appState.value = holding(null, false)
    await settle()

    expect(screen().querySelector('[role="alert"]')).toBeNull()
  })
})

describe('a read that lands while the popup is open', () => {
  it("shows on the sync's snapshot already on screen", async () => {
    appState.value = holding(null)
    watchSnapshots()
    await show(h(InscriptionsTab, {}))
    await fakeBrowser.storage.session.set({
      [sessionKeys.snapshot('first', 'regtest')]: walletSnapshot({
        inscriptions,
        collections: collectionsOf({ readAt: 10 }),
      }),
    })
    await settle()

    expect(rowTexts()).toHaveLength(4)
    expect(requestsFor(requests, 'collections.refresh')).toBe(1)
  })

  it('never gives way to an earlier one', async () => {
    appState.value = holding(collectionsOf({ readAt: 20 }))
    watchSnapshots()
    await show(h(InscriptionsTab, {}))
    await fakeBrowser.storage.session.set({
      [sessionKeys.snapshot('first', 'regtest')]: walletSnapshot({
        inscriptions,
        collections: collectionsOf({ readAt: 10, groups: [] }),
      }),
    })
    await settle()

    expect(rowTexts()).toHaveLength(4)
  })
})

describe('a collection', () => {
  it('shows what the wallet holds of it, its floor and its value', async () => {
    appState.value = holding(collectionsOf())
    await show(h(CollectionScreen, { slug: 'wizards' }))

    const facts = [...screen().querySelectorAll('dl > div')].map((fact) => fact.textContent)

    expect(screen().querySelector('h1')?.textContent).toBe('Wizards')
    expect(facts).toEqual(['Inscriptions2', 'Floor price0.0015BTC', 'Estimated value0.003BTC'])
    expect(tileIds()).toEqual(['inscription-wizard-2', 'inscription-wizard-1'].reverse())
  })

  it('gives its inscriptions no value while nothing of it is listed', async () => {
    appState.value = holding(collectionsOf())
    await show(h(CollectionScreen, { slug: 'unlisted' }))

    expect([...screen().querySelectorAll('dl > div')].map((fact) => fact.textContent)).toEqual([
      'Inscriptions1',
      'Floor priceNone listed',
    ])
  })

  it('leaves out its floor and value once the floors are more than an hour old', async () => {
    appState.value = holding(
      collectionsOf({ asOf: Math.floor(Date.now() / 1_000) - maximumFloorAgeSeconds - 1 }),
    )
    await show(h(CollectionScreen, { slug: 'wizards' }))

    expect([...screen().querySelectorAll('dl > div')].map((fact) => fact.textContent)).toEqual([
      'Inscriptions2',
    ])
    expect(tileIds()).toHaveLength(2)
  })

  it('says so once the wallet holds none of it', async () => {
    appState.value = holding(collectionsOf())
    await show(h(CollectionScreen, { slug: 'gone' }))

    expect(screen().textContent).toContain(collectionGoneMessage)
  })

  it('says why collections are missing after a read that failed', async () => {
    appState.value = holding(
      collectionsOf({ failure: 'The collections server returned HTTP 503.' }),
    )
    await show(h(CollectionScreen, { slug: 'wizards' }))

    expect(screen().querySelector('[data-testid="collections-error"]')?.textContent).toBe(
      'The collections server returned HTTP 503.',
    )
  })
})

describe('the collections setting', () => {
  it('says what the server is sent, and switches the asking off', async () => {
    const changes: boolean[] = []
    const { settings } = holding(null)

    await show(h(CollectionSettings, { settings, onChange: (enabled) => changes.push(enabled) }))

    expect(screen().textContent).toContain('the IDs of your inscriptions and of their parents')

    await click(buttonNamed('Off'))

    expect(changes).toEqual([false])
  })
})
