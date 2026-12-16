import { defaultEndpoints, historyLength, historyPageSize } from '@saffron/chain'
import { mnemonicToSeed, networks, paymentAccountPath, privateKeysAt } from '@saffron/core'
import { hex } from '@scure/base'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import { keptReadCharacters } from '../src/background/services/address-history'
import { LockedError, lock, unlock } from '../src/background/services/session'
import { saveEndpoints } from '../src/background/services/settings'
import { syncActiveWallet } from '../src/background/services/sync'
import {
  addPrivateKeyWallet,
  removeWallet,
  requireActiveWallet,
} from '../src/background/services/wallets'
import { sessionKeys } from '../src/shared/storage-keys'
import { esploraUrl, externalAddress, type FakeChain } from './fake-chain'
import {
  mnemonic,
  paymentAddress,
  restartServiceWorker,
  startWallet,
  vaultPassword,
} from './service-setup'

let chain: FakeChain

beforeEach(async () => {
  chain = await startWallet()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const firstPage = '/txs?max_txs=5'

function requestsFor(address: string, path: string): number {
  return chain.requests.filter((url) => url === `${esploraUrl}address/${address}${path}`).length
}

async function keptReads(): Promise<unknown> {
  return (await fakeBrowser.storage.session.get(sessionKeys.lastReads))[sessionKeys.lastReads]
}

// The next write of the kept reads waits until released.
function holdKeptReadsWrite(): { held: Promise<void>; release: () => void } {
  const write = fakeBrowser.storage.session.set.bind(fakeBrowser.storage.session)
  let markHeld = () => {}
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    markHeld = resolve
  })
  const released = new Promise<void>((resolve) => {
    release = resolve
  })

  vi.spyOn(fakeBrowser.storage.session, 'set').mockImplementation(async (items) => {
    if (sessionKeys.lastReads in items) {
      markHeld()
      await released
    }

    return write(items)
  })

  return { held, release }
}

describe('kept reads', () => {
  it("asks only for each used address's stats once the service worker restarted", async () => {
    const addresses = [await paymentAddress('receive', 0), await paymentAddress('receive', 1)]

    for (const address of addresses) chain.fund(address, 10_000n)

    await syncActiveWallet()

    const restarted = await restartServiceWorker()
    const start = chain.requests.length
    const { snapshot } = await restarted.syncActiveWallet()
    const asked = chain.requests.slice(start)

    for (const address of addresses) {
      expect(asked.filter((url) => url.startsWith(`${esploraUrl}address/${address}`))).toEqual([
        `${esploraUrl}address/${address}`,
      ])
    }

    expect(snapshot.balances.total).toBe('20000')
  })

  it('asks nothing of the coins a sync counted once the service worker restarted', async () => {
    const receive = await paymentAddress('receive', 0)
    const asked = () => chain.requests.filter((url) => url.includes('txs/outspends')).length

    // A full history leaves out what paid the oldest coin, so the sync that first reads the coins
    // asks which of them are spent, and counts them.
    for (let payment = 0; payment <= historyLength; payment += 1) chain.fund(receive, 1_000n)

    await syncActiveWallet()

    expect(asked()).toBe(2)

    const restarted = await restartServiceWorker()
    const { snapshot } = await restarted.syncActiveWallet()

    expect(snapshot.balances.total).toBe('51000')
    expect(asked()).toBe(2)
  })

  it('asks for one page of a long history once the service worker restarted and a payment confirmed', async () => {
    const address = await paymentAddress('receive', 0)

    for (let block = 0; block < historyLength + 5; block += 1) {
      chain.fund(address, 10_000n)
      chain.mine()
    }

    await syncActiveWallet()

    const payment = chain.fund(address, 20_000n, { confirmed: false }).split(':')[0]

    chain.mine()

    const restarted = await restartServiceWorker()
    const start = chain.requests.length
    const { snapshot } = await restarted.syncActiveWallet()
    const historyRequests = chain.requests
      .slice(start)
      .filter((url) => url.startsWith(`${esploraUrl}address/${address}/txs`))

    expect(historyRequests).toEqual([`${esploraUrl}address/${address}${firstPage}`])
    expect(snapshot.balances.total).toBe(String((historyLength + 5) * 10_000 + 20_000))
    expect(snapshot.activity[0]).toMatchObject({ txid: payment, netValue: '20000' })
    expect(snapshot.activity.slice(1).map((entry) => entry.netValue)).toEqual(
      Array.from({ length: historyLength - 2 }, () => '10000'),
    )
    expect(await keptReads()).toEqual(expect.any(String))
  })

  it('keeps what a failed sync read once the next sync has succeeded', async () => {
    const address = await paymentAddress('receive', 0)

    chain.fund(address, 10_000n)
    await syncActiveWallet()
    chain.fund(address, 5_000n)

    // The sync has read the address when its scan fails.
    const scan = chain.hold(`addresses/txs?max_txs=${historyPageSize}`)
    const failing = syncActiveWallet()

    await scan.held
    await vi.waitFor(() => expect(requestsFor(address, firstPage)).toBe(2))
    await new Promise((resolve) => setTimeout(resolve, 20))
    chain.setEsploraDown(true)
    scan.release()

    await expect(failing).rejects.toThrow()

    chain.setEsploraDown(false)
    await syncActiveWallet()

    const restarted = await restartServiceWorker()
    const start = chain.requests.length
    const { snapshot } = await restarted.syncActiveWallet()
    const asked = chain.requests.slice(start)

    expect(asked.filter((url) => url.startsWith(`${esploraUrl}address/${address}`))).toEqual([
      `${esploraUrl}address/${address}`,
    ])
    expect(snapshot.balances.total).toBe('15000')
  })

  it('drops the kept reads on lock, and reads the addresses again after unlocking', async () => {
    const address = await paymentAddress('receive', 0)

    chain.fund(address, 10_000n)
    await syncActiveWallet()

    expect(await keptReads()).toEqual(expect.any(String))

    await lock()

    expect(await keptReads()).toBeUndefined()

    await unlock(vaultPassword)
    await syncActiveWallet()

    expect(requestsFor(address, '/utxo')).toBe(2)
  })

  it('keeps nothing a load read once Saffron began locking while it read', async () => {
    const address = await paymentAddress('receive', 0)
    const coins = chain.hold(`${address}/utxo`)
    const remove = fakeBrowser.storage.session.remove.bind(fakeBrowser.storage.session)
    const written = vi.spyOn(fakeBrowser.storage.session, 'set')
    let finishLock = () => {}
    const lockFinished = new Promise<void>((resolve) => {
      finishLock = resolve
    })

    chain.fund(address, 10_000n)

    const underWay = syncActiveWallet()

    await coins.held

    // The lock has listed what it removes, and the load ends while it is still removing it.
    vi.spyOn(fakeBrowser.storage.session, 'remove').mockImplementation(async (keys) => {
      const listed: unknown[] = [keys].flat()

      if (listed.includes(sessionKeys.dataKey)) await lockFinished

      return remove(keys)
    })

    const locking = lock()

    coins.release()
    try {
      await expect(underWay).rejects.toThrow(LockedError)
    } finally {
      finishLock()
      await locking
    }

    expect(written.mock.calls.filter(([items]) => sessionKeys.lastReads in items)).toEqual([])
    expect(await keptReads()).toBeUndefined()
  })

  it('keeps nothing a load read once Saffron locked while it wrote', async () => {
    const write = holdKeptReadsWrite()

    chain.fund(await paymentAddress('receive', 0), 10_000n)

    const underWay = syncActiveWallet()

    await write.held
    await lock()
    write.release()

    await expect(underWay).rejects.toThrow(LockedError)
    expect(await keptReads()).toBeUndefined()
  })

  it.each([
    [
      'another wallet with the same address',
      async () => {
        const seed = await mnemonicToSeed(mnemonic)
        const path = `${paymentAccountPath(networks.regtest)}/0/0`
        const privateKey = privateKeysAt(seed, [path]).get(path) ?? new Uint8Array()

        await addPrivateKeyWallet({
          name: '',
          privateKey: hex.encode(privateKey),
          scriptType: 'p2wpkh',
        })
      },
    ],
    [
      'the same wallet on another Esplora',
      async () => {
        const other = 'https://esplora.example.com'

        await saveEndpoints('regtest', {
          esploraUrl: other,
          ordUrl: defaultEndpoints.regtest.ordUrl,
        })
        vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
          chain.fetch(url.replace(`${other}/`, esploraUrl), init),
        )
      },
    ],
  ])('hands no kept read to %s once the service worker restarted', async (_name, moveScope) => {
    const address = await paymentAddress('receive', 0)

    chain.fund(address, 10_000n)
    await syncActiveWallet()
    await moveScope()

    const restarted = await restartServiceWorker()
    const { snapshot } = await restarted.syncActiveWallet()

    expect(requestsFor(address, '/utxo')).toBe(2)
    expect(snapshot.balances.total).toBe('10000')
  })

  it('keeps no reads larger than the limit, and removes those kept before', async () => {
    const address = await paymentAddress('receive', 0)

    chain.fund(address, 10_000n)
    await syncActiveWallet()

    expect(await keptReads()).toEqual(expect.any(String))

    chain.fund(address, 20_000n)

    // Like a payer's transaction with very many outputs.
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const response = await chain.fetch(url, init)

      if (url !== `${esploraUrl}address/${address}${firstPage}`) return response

      const [newest, ...rest] = await response.json()
      const outputs = Array.from({ length: keptReadCharacters / 50 }, () => ({
        scriptpubkey_address: externalAddress,
        value: 1,
      }))

      return Response.json([{ ...newest, vout: [...newest.vout, ...outputs] }, ...rest])
    })

    const { snapshot } = await syncActiveWallet()

    expect(snapshot.balances.total).toBe('30000')
    expect(await keptReads()).toBeUndefined()
  })

  it('drops the kept reads when a wallet is removed', async () => {
    chain.fund(await paymentAddress('receive', 0), 10_000n)
    await syncActiveWallet()

    expect(await keptReads()).toEqual(expect.any(String))

    await removeWallet((await requireActiveWallet()).id)

    expect(await keptReads()).toBeUndefined()
  })

  it('keeps nothing a load read once its wallet was removed while it read', async () => {
    const address = await paymentAddress('receive', 0)
    const coins = chain.hold(`${address}/utxo`)

    chain.fund(address, 10_000n)

    const underWay = syncActiveWallet()

    await coins.held
    await removeWallet((await requireActiveWallet()).id)
    coins.release()

    await expect(underWay).rejects.toThrow('Add a wallet first')
    expect(await keptReads()).toBeUndefined()
  })

  it('reads the kept reads again after a read of them failed', async () => {
    const address = await paymentAddress('receive', 0)
    const read = fakeBrowser.storage.session.get.bind(fakeBrowser.storage.session)
    let failures = 0

    chain.fund(address, 10_000n)
    await syncActiveWallet()
    vi.spyOn(fakeBrowser.storage.session, 'get').mockImplementation(async (keys) => {
      if (keys === sessionKeys.lastReads && failures === 0) {
        failures += 1
        throw new Error('Session storage failed')
      }

      return read(keys as never)
    })

    const restarted = await restartServiceWorker()

    await expect(restarted.syncActiveWallet()).rejects.toThrow('Session storage failed')
    await restarted.syncActiveWallet()

    expect(requestsFor(address, '/utxo')).toBe(1)
  })
})
