import {
  changedListMessage,
  invalidListMessage,
  maximumFloorAgeSeconds,
  staleFloorsMessage,
} from '@saffron/chain'
import { maximumInscriptionsPerCoin } from '@saffron/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import { appState } from '../src/background/services/app-state'
import {
  maximumLookupsPerRead,
  refreshAfterMilliseconds,
  refreshCollections,
} from '../src/background/services/collections'
import { maximumDetailFetches } from '../src/background/services/inscription-details'
import { prepareBitcoinSend } from '../src/background/services/send'
import { lock, unlock } from '../src/background/services/session'
import { setCollections } from '../src/background/services/settings'
import { syncActiveWallet } from '../src/background/services/sync'
import { requireActiveWallet } from '../src/background/services/wallets'
import { readStorage } from '../src/background/storage/extension-storage'
import { localKeys, sessionKeys } from '../src/shared/storage-keys'
import type { SnapshotCollections, WalletSnapshot } from '../src/shared/wallet-types'
import { externalAddress, type FakeChain, fakeInscriptionId } from './fake-chain'
import { type FakeCollections, installFakeCollections } from './fake-collections'
import {
  ordinalsAddress,
  paymentAddress,
  restartBrowser,
  startWallet,
  vaultPassword,
} from './service-setup'

const wizardsParent = fakeInscriptionId('wizards parent')
const quietParent = fakeInscriptionId('quiet parent')
const wizards = { slug: 'wizards', name: 'Wizards', floor: 150_000 }
const quiet = { slug: 'quiet', name: 'Quiet', floor: null }

let chain: FakeChain
let api: FakeCollections

beforeEach(async () => {
  chain = await startWallet()
  api = installFakeCollections(chain)
  api.list({ ...wizards, parent: wizardsParent })
  api.list({ ...quiet, parent: quietParent })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

// An inscription on a coin of its own at the ordinals address, under these parents.
async function inscribe(label: string, parents: string[] = []): Promise<string> {
  const id = fakeInscriptionId(label)

  chain.inscribe(chain.fund(await ordinalsAddress(), 10_000n), id, parents)

  return id
}

async function keptSnapshot(): Promise<WalletSnapshot> {
  const { id } = await requireActiveWallet()
  const snapshot = await readStorage<WalletSnapshot>('session', sessionKeys.snapshot(id, 'regtest'))

  if (!snapshot) throw new Error('No snapshot is kept')

  return snapshot
}

async function keptCollections(): Promise<SnapshotCollections> {
  const { collections } = await keptSnapshot()

  if (!collections) throw new Error('No collections are kept')

  return collections
}

// A sync, then what the popup's Inscriptions tab asks for after it.
async function syncAndRefresh(): Promise<SnapshotCollections> {
  await syncActiveWallet()
  await refreshCollections()

  return keptCollections()
}

describe('collections', () => {
  it("groups the wallet's inscriptions by collection and values each at its floor", async () => {
    const first = await inscribe('first wizard', [wizardsParent])
    const second = await inscribe('second wizard', [fakeInscriptionId('other'), wizardsParent])
    const still = await inscribe('quiet one', [quietParent])
    const alone = await inscribe('alone')
    const collections = await syncAndRefresh()

    expect(collections.groups).toEqual([
      { ...quiet, count: 1, value: null },
      { ...wizards, count: 2, value: '300000' },
    ])
    expect(collections.total).toBe('300000')
    expect(collections.unchecked).toBe(0)
    expect(collections.failure).toBeNull()
    expect(collections.members).toEqual({
      [first]: 'wizards',
      [second]: 'wizards',
      [still]: 'quiet',
      [alone]: null,
    })
  })

  it('sends each inscription with the parents ord lists for it, and nothing else', async () => {
    const id = await inscribe('first wizard', [wizardsParent])

    await syncAndRefresh()

    expect(api.asked).toEqual([[{ id, parents: [wizardsParent] }]])
    expect(api.requests).toHaveLength(2)
  })

  it('answers a sync with what the API said before it', async () => {
    await inscribe('first wizard', [wizardsParent])

    const collections = await syncAndRefresh()
    const { snapshot } = await syncActiveWallet()

    expect(snapshot.collections).toEqual(collections)
    expect((await keptSnapshot()).collections).toEqual(collections)
  })

  it('asks nothing for a wallet with no inscription', async () => {
    chain.fund(await paymentAddress('receive', 0), 50_000n)

    await syncActiveWallet()
    await refreshCollections()

    expect(api.requests).toEqual([])
    expect((await keptSnapshot()).collections).toBeNull()
  })

  it('asks nothing with collections switched off', async () => {
    await inscribe('first wizard', [wizardsParent])
    await setCollections(false)
    await syncActiveWallet()
    await refreshCollections()

    expect(api.requests).toEqual([])
    expect((await keptSnapshot()).collections).toBeNull()

    await setCollections(true)
    await refreshCollections()

    expect((await keptCollections()).groups).toHaveLength(1)
  })
})

describe('reading again', () => {
  it('waits five minutes after an answer, then asks for the catalog alone', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    await inscribe('first wizard', [wizardsParent])
    await syncAndRefresh()
    await refreshCollections()

    expect(api.requests).toHaveLength(2)

    api.setFloor('wizards', 200_000)
    vi.setSystemTime(Date.now() + refreshAfterMilliseconds)
    await refreshCollections()

    expect(api.requests).toHaveLength(3)
    expect(api.asked).toHaveLength(1)
    expect((await keptCollections()).total).toBe('200000')
  })

  it('asks at once about an inscription that arrived, and only about it', async () => {
    await inscribe('first wizard', [wizardsParent])
    await syncAndRefresh()

    const arrived = await inscribe('second wizard', [wizardsParent])

    await syncActiveWallet()

    expect(await keptCollections()).toMatchObject({ unchecked: 1, total: '150000' })

    await refreshCollections()

    expect(api.askedIds().slice(1)).toEqual([arrived])
    expect(await keptCollections()).toMatchObject({ unchecked: 0, total: '300000' })
  })

  it('counts an inscription that left out of its group at the next sync, without asking', async () => {
    const coin = chain.fund(await ordinalsAddress(), 10_000n)

    chain.inscribe(coin, fakeInscriptionId('leaving wizard'), [wizardsParent])
    await inscribe('staying wizard', [wizardsParent])
    await syncAndRefresh()
    chain.spend(coin)
    await syncActiveWallet()

    expect(await keptCollections()).toMatchObject({
      groups: [{ ...wizards, count: 1, value: '150000' }],
      total: '150000',
      unchecked: 0,
    })
    expect(api.requests).toHaveLength(2)
  })

  it('asks about every inscription again once the list changed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })

    const first = await inscribe('first wizard', [wizardsParent])
    const second = await inscribe('second wizard', [wizardsParent])

    await syncAndRefresh()
    api.setVersion('second')
    vi.setSystemTime(Date.now() + refreshAfterMilliseconds)
    await refreshCollections()

    expect(api.asked).toHaveLength(2)
    expect(api.asked[1]?.map(({ id }) => id).sort()).toEqual([first, second].sort())
    expect((await keptCollections()).version).toBe('second')
  })

  it('asks about more than 100 inscriptions over several requests', async () => {
    for (let coin = 0; coin < 6; coin += 1) {
      const outpoint = chain.fund(await ordinalsAddress(), 10_000n)

      for (let index = 0; index < maximumInscriptionsPerCoin; index += 1) {
        chain.inscribe(outpoint, fakeInscriptionId(`${coin}:${index}`), [wizardsParent])
      }
    }

    const collections = await syncAndRefresh()

    expect(api.asked.map((inscriptions) => inscriptions.length).sort()).toEqual([100, 20])
    expect(collections.groups).toEqual([{ ...wizards, count: 120, value: '18000000' }])
  })

  it('asks about at most 1,000 inscriptions in one read, and about the rest in the next', async () => {
    const coins = maximumLookupsPerRead / maximumInscriptionsPerCoin + 1
    const held = coins * maximumInscriptionsPerCoin

    for (let coin = 0; coin < coins; coin += 1) {
      const outpoint = chain.fund(await ordinalsAddress(), 10_000n)

      for (let index = 0; index < maximumInscriptionsPerCoin; index += 1) {
        chain.inscribe(outpoint, fakeInscriptionId(`${coin}:${index}`), [wizardsParent])
      }
    }

    // A sync reads the parents of so many new inscriptions at a time.
    for (let read = 0; read < held; read += maximumDetailFetches) await syncActiveWallet()

    await refreshCollections()

    expect(await keptCollections()).toMatchObject({
      unchecked: maximumInscriptionsPerCoin,
      groups: [{ count: maximumLookupsPerRead }],
    })

    await refreshCollections()

    expect(await keptCollections()).toMatchObject({ unchecked: 0, groups: [{ count: held }] })
    expect(api.askedIds()).toHaveLength(held)
  })

  it('leaves out an inscription whose parents are not read yet, until a sync reads them', async () => {
    const coins = maximumDetailFetches / maximumInscriptionsPerCoin + 1

    for (let coin = 0; coin < coins; coin += 1) {
      const outpoint = chain.fund(await ordinalsAddress(), 10_000n)

      for (let index = 0; index < maximumInscriptionsPerCoin; index += 1) {
        chain.inscribe(outpoint, fakeInscriptionId(`${coin}:${index}`), [wizardsParent])
      }
    }

    expect(await syncAndRefresh()).toMatchObject({
      unchecked: maximumInscriptionsPerCoin,
      groups: [{ count: maximumDetailFetches }],
    })
    expect(await syncAndRefresh()).toMatchObject({
      unchecked: 0,
      groups: [{ count: maximumDetailFetches + maximumInscriptionsPerCoin }],
    })
    expect(api.askedIds()).toHaveLength(maximumDetailFetches + maximumInscriptionsPerCoin)
  })
})

describe('a read that fails', () => {
  it("keeps Saffron's own words for it, and a sync and a send still work", async () => {
    await inscribe('first wizard', [wizardsParent])
    chain.fund(await paymentAddress('receive', 0), 50_000n)
    api.setDown(true)

    const collections = await syncAndRefresh()

    expect(collections).toMatchObject({
      failure: "Saffron can't reach the collections server.",
      groups: [],
      total: '0',
      unchecked: 1,
    })
    await expect(syncActiveWallet()).resolves.toBeDefined()
    await expect(
      prepareBitcoinSend({
        recipient: externalAddress,
        amount: '10000',
        feeRate: 2,
        pathIndex: null,
        preimages: [],
        coins: null,
      }),
    ).resolves.toBeDefined()
  })

  it('is tried again at the next turn, and keeps what was answered before', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    await inscribe('first wizard', [wizardsParent])
    await syncAndRefresh()
    api.setDown(true)
    vi.setSystemTime(Date.now() + refreshAfterMilliseconds)
    await refreshCollections()

    expect(await keptCollections()).toMatchObject({
      failure: "Saffron can't reach the collections server.",
      total: '150000',
    })

    api.setDown(false)
    await refreshCollections()

    expect(await keptCollections()).toMatchObject({ failure: null, total: '150000' })
    expect(api.asked).toHaveLength(1)
  })

  it('refuses floors the API read more than an hour ago', async () => {
    await inscribe('first wizard', [wizardsParent])
    api.setFloorsAge(maximumFloorAgeSeconds + 60)

    expect(await syncAndRefresh()).toMatchObject({ failure: staleFloorsMessage, groups: [] })
  })

  it('refuses members answered from another list than the catalog', async () => {
    await inscribe('first wizard', [wizardsParent])
    api.setMembersVersion('second')

    expect(await syncAndRefresh()).toMatchObject({ failure: changedListMessage, groups: [] })
  })

  it("refuses a member of a collection the catalog doesn't list", async () => {
    await inscribe('first wizard', [wizardsParent])
    api.leaveOutOfCatalog('wizards')

    expect(await syncAndRefresh()).toMatchObject({ failure: invalidListMessage, groups: [] })
  })

  it('retries when writing the updated snapshot fails', async () => {
    await inscribe('first wizard', [wizardsParent])
    await syncActiveWallet()

    const setSpy = vi
      .spyOn(fakeBrowser.storage.session, 'set')
      .mockRejectedValueOnce(new Error('quota'))

    await expect(refreshCollections()).rejects.toThrow(
      'This wallet has more data than Saffron can keep.',
    )
    setSpy.mockRestore()

    await refreshCollections()
    expect(await keptCollections()).toMatchObject({ failure: null, total: '150000' })
  })
})

describe('a read under way', () => {
  it('refreshes newly synced inscriptions while sealing the snapshot to local storage is still running', async () => {
    await inscribe('first wizard', [wizardsParent])
    await syncAndRefresh()

    const { id } = await requireActiveWallet()
    const sealedKey = localKeys.sealedSnapshot(id, 'regtest')
    const originalLocalSet = fakeBrowser.storage.local.set.bind(fakeBrowser.storage.local)
    let sealingStarted = () => {}
    const waitForSealing = new Promise<void>((resolve) => {
      sealingStarted = resolve
    })
    let releaseSealing = () => {}
    const waitForRelease = new Promise<void>((resolve) => {
      releaseSealing = resolve
    })
    const localSetSpy = vi
      .spyOn(fakeBrowser.storage.local, 'set')
      .mockImplementation(async (items) => {
        if (Object.hasOwn(items, sealedKey)) {
          sealingStarted()
          await waitForRelease
        }
        return originalLocalSet(items)
      })
    let syncing: Promise<unknown> = Promise.resolve()
    let refreshing: Promise<unknown> = Promise.resolve()

    try {
      await inscribe('second wizard', [wizardsParent])
      syncing = syncActiveWallet()

      await waitForSealing
      refreshing = refreshCollections()

      await vi.waitFor(() => expect(api.askedIds()).toHaveLength(2))
      releaseSealing()
      await Promise.all([syncing, refreshing])
    } finally {
      releaseSealing()
      localSetSpy.mockRestore()
      await Promise.allSettled([syncing, refreshing])
    }

    expect(await keptCollections()).toMatchObject({
      failure: null,
      total: '300000',
      groups: [{ count: 2 }],
    })
  })

  it('is shared by a second request for it', async () => {
    await inscribe('first wizard', [wizardsParent])
    await syncActiveWallet()

    const hold = api.hold()
    const first = refreshCollections()

    await hold.held

    const second = refreshCollections()

    hold.release()
    await Promise.all([first, second])

    expect(api.requests).toHaveLength(2)
  })

  it('lands on the snapshot a sync stored meanwhile', async () => {
    await inscribe('first wizard', [wizardsParent])
    await syncActiveWallet()

    const hold = api.hold()
    const reading = refreshCollections()

    await hold.held
    chain.fund(await paymentAddress('receive', 0), 50_000n)

    const { snapshot } = await syncActiveWallet()

    hold.release()
    await reading

    expect(await keptSnapshot()).toMatchObject({
      syncedAt: snapshot.syncedAt,
      balances: { available: '50000' },
      collections: { total: '150000' },
    })
  })

  it('keeps nothing once the wallet locked', async () => {
    await inscribe('first wizard', [wizardsParent])
    await syncActiveWallet()

    const hold = api.hold()
    const reading = refreshCollections()

    await hold.held
    await lock()
    await unlock(vaultPassword)
    hold.release()
    await reading

    expect((await keptSnapshot()).collections).toBeNull()
    expect(api.requests).toHaveLength(1)
  })

  it('asks no more and keeps nothing once collections are switched off', async () => {
    await inscribe('first wizard', [wizardsParent])
    await syncActiveWallet()

    const hold = api.hold()
    const reading = refreshCollections()

    await hold.held
    await setCollections(false)
    hold.release()
    await reading

    expect((await keptSnapshot()).collections).toBeNull()
    expect(api.requests).toHaveLength(1)
    expect(api.asked).toEqual([])
  })
})

describe('kept collections', () => {
  it('show at once after a browser restart, sealed meanwhile', async () => {
    await inscribe('first wizard', [wizardsParent])

    const collections = await syncAndRefresh()

    await restartBrowser()
    await unlock(vaultPassword)
    await appState()

    expect((await keptSnapshot()).collections).toEqual(collections)
  })

  it('are not sealed again for a read that changed nothing', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    await inscribe('first wizard', [wizardsParent])
    await syncAndRefresh()

    const { id } = await requireActiveWallet()
    const sealed = await readStorage('local', localKeys.sealedSnapshot(id, 'regtest'))

    api.setFloorsAge(refreshAfterMilliseconds / 1_000)
    vi.setSystemTime(Date.now() + refreshAfterMilliseconds)
    await refreshCollections()

    expect(api.requests).toHaveLength(3)
    expect(await readStorage('local', localKeys.sealedSnapshot(id, 'regtest'))).toEqual(sealed)

    api.setFloor('wizards', 200_000)
    vi.setSystemTime(Date.now() + refreshAfterMilliseconds)
    await refreshCollections()

    expect(await readStorage('local', localKeys.sealedSnapshot(id, 'regtest'))).not.toEqual(sealed)
  })
})
