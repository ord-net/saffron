import type { ChainEndpoints } from '@saffron/chain'
import { defaultEndpoints, historyLength } from '@saffron/chain'
import { networks, UnknownBroadcastError } from '@saffron/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import { approvalView, approve, rejectApproval } from '../src/background/provider/approvals'
import { listActivity } from '../src/background/services/activity-list'
import { setEndpoints } from '../src/background/services/endpoints'
import { hostAccessMessage } from '../src/background/services/host-access'
import { confirmSend } from '../src/background/services/send'
import { LockedError, lock, unlock } from '../src/background/services/session'
import { loadSettings } from '../src/background/services/settings'
import { syncActiveWallet } from '../src/background/services/sync'
import { walletAddresses } from '../src/background/services/wallet-addresses'
import { cachedWalletTotals } from '../src/background/services/wallet-totals'
import { requireActiveWallet } from '../src/background/services/wallets'
import { hostPattern } from '../src/config/network'
import { localKeys, sessionKeys } from '../src/shared/storage-keys'
import {
  esploraUrl,
  externalAddress,
  type FakeChain,
  fakeInscriptionId,
  ordUrl,
} from './fake-chain'
import { call, connect, failureOf, waitingRequest, watchApprovalWindows } from './provider-harness'
import {
  ordinalsAddress,
  paymentAddress,
  selectHighPrimary,
  send,
  startWallet,
  vaultPassword,
} from './service-setup'

const custom = { esploraUrl: 'https://esplora.example.com', ordUrl: 'https://ord.example.com' }
const onLocalNetwork = {
  esploraUrl: 'http://192.168.1.10:3002',
  ordUrl: 'http://192.168.1.10:8080',
}
const builtInHosts = ['http://127.0.0.1/*']
const contentScriptHosts = ['https://*/*', 'http://localhost/*', 'http://127.0.0.1/*']
const healthyStatus = {
  chain: 'regtest',
  inscription_index: true,
  sat_index: true,
}

let chain: FakeChain
let granted: Set<string>
let requested: string[]

// The fake chain answers at the custom URLs as well, like a second server on the same chain.
function serveAt(endpoints: ChainEndpoints, status: object = healthyStatus): void {
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    requested.push(url)

    if (url === `${endpoints.ordUrl}/status`) {
      const height = Number(await (await chain.fetch(`${esploraUrl}blocks/tip/height`)).text())

      return Response.json({ height, ...status })
    }

    const translated = url
      .replace(`${endpoints.ordUrl}/`, ordUrl)
      .replace(`${endpoints.esploraUrl}/`, esploraUrl)

    return chain.fetch(translated, init)
  })
}

function endpointHosts(endpoints: ChainEndpoints): string[] {
  return Object.values(endpoints).map(hostPattern)
}

function hostsOf(urls: string[]): string[] {
  return [...new Set(urls.map((url) => new URL(url).host))]
}

beforeEach(async () => {
  chain = await startWallet()
  granted = new Set(builtInHosts)
  requested = []
  fakeBrowser.runtime.getManifest = () =>
    ({ host_permissions: builtInHosts }) as ReturnType<typeof fakeBrowser.runtime.getManifest>
  fakeBrowser.permissions.contains = async ({ origins = [] }) =>
    origins.every((origin) => granted.has(origin))
  // Like Chrome, which lists the content scripts' hosts with the granted ones, and refuses to
  // remove a host the manifest or a content script covers.
  fakeBrowser.permissions.getAll = async () => ({ origins: [...granted, ...contentScriptHosts] })
  fakeBrowser.permissions.remove = async ({ origins = [] }) => {
    if (origins.some(isRequired)) throw new Error('You cannot remove required permissions.')

    for (const origin of origins) granted.delete(origin)

    return true
  }
})

afterEach(() => {
  vi.restoreAllMocks()
})

function isRequired(origin: string): boolean {
  return (
    builtInHosts.includes(origin) ||
    contentScriptHosts.includes(origin) ||
    origin.startsWith('https://')
  )
}

function grant(endpoints: ChainEndpoints): void {
  for (const url of Object.values(endpoints)) granted.add(hostPattern(url))
}

async function switchServers(endpoints: ChainEndpoints = custom): Promise<void> {
  grant(endpoints)
  serveAt(endpoints)
  await setEndpoints({ network: 'regtest', endpoints })
}

describe('custom endpoints', () => {
  it.each(['another save', 'a lock'])(
    'discards a health check that finishes after %s',
    async (change) => {
      grant(custom)
      serveAt(custom)
      const tip = chain.hold('/blocks')
      const saving = setEndpoints({ network: 'regtest', endpoints: custom })
      await tip.held
      try {
        if (change === 'a lock') {
          await lock()
          await unlock(vaultPassword)
        } else {
          await switchServers(onLocalNetwork)
        }
      } finally {
        tip.release()
      }

      await expect(saving).rejects.toThrow(change === 'a lock' ? LockedError : 'servers')
      expect((await loadSettings()).endpoints.regtest).toEqual(
        change === 'a lock' ? undefined : onLocalNetwork,
      )
    },
  )

  it('drops a popup send reviewed before switching servers', async () => {
    chain.fund(await paymentAddress('receive', 0), 100_000n)
    const preview = await send('10000')
    await switchServers()

    await expect(confirmSend(preview.planId)).rejects.toThrow('Review it again')
    expect(chain.requests.some((url) => url.endsWith('/tx'))).toBe(false)
  })

  it('stops a retry during a server switch and keeps the unanswered payment warning', async () => {
    chain.fund(await paymentAddress('receive', 0), 100_000n)
    const preview = await send('10000')
    chain.replyToBroadcast(() => {
      throw new TypeError('Failed to fetch')
    })
    await expect(confirmSend(preview.planId)).rejects.toBeInstanceOf(UnknownBroadcastError)

    const payouts = await import('../src/background/services/local-payouts')
    const reserve = payouts.reserveLocalPayouts
    vi.spyOn(payouts, 'reserveLocalPayouts').mockImplementationOnce(async (...args) => {
      await reserve(...args)
      await switchServers()
    })

    await expect(confirmSend(preview.planId)).rejects.toBeInstanceOf(UnknownBroadcastError)
    expect(chain.requests.filter((url) => url.endsWith('/tx'))).toHaveLength(1)
  })

  it('refuses a site send reviewed before switching servers', async () => {
    chain.fund(await paymentAddress('receive', 0), 100_000n)
    watchApprovalWindows()
    await connect()
    const answer = call('sendBitcoin', { toAddress: externalAddress, satoshis: 10_000 })
    const requestId = await waitingRequest(2)
    const walletId = (await requireActiveWallet()).id
    expect(await approvalView(requestId)).toMatchObject({ kind: 'send' })

    await switchServers()

    await expect(approve(requestId, { walletId })).rejects.toThrow('servers changed')
    await rejectApproval(requestId)
    await failureOf(answer)
    expect(chain.requests.some((url) => url.endsWith('/tx'))).toBe(false)
  })

  it('stops a broadcast when servers change during the final spend check', async () => {
    const funding = chain.fund(externalAddress, 50_000n)
    const txid = chain.spendInMempool(funding)
    const rawtx = await (await fetch(`${esploraUrl}tx/${txid}/hex`)).text()
    chain.drop(txid)
    watchApprovalWindows()
    await connect()
    const answer = call('pushTx', { options: { rawtx } })
    const requestId = await waitingRequest(2)
    expect(await approvalView(requestId)).toMatchObject({ kind: 'broadcast', txid })

    const spend = chain.hold(`txs/outspends?txids=${funding.split(':')[0]}`)
    const approving = approve(requestId, { walletId: (await requireActiveWallet()).id })
    await spend.held
    try {
      await switchServers()
    } finally {
      spend.release()
    }

    await expect(approving).rejects.toThrow('servers changed')
    await rejectApproval(requestId)
    await failureOf(answer)
    expect(chain.requests.some((url) => url.endsWith('/tx'))).toBe(false)
  })

  it('drops older Activity pages when either server changes', async () => {
    const address = await ordinalsAddress()
    const [oldest = ''] = chain.fund(address, 1_000n).split(':')
    for (let index = 0; index < historyLength; index += 1) {
      chain.mine()
      chain.fund(address, 1_000n)
    }
    const list = async () =>
      (await listActivity(historyLength + 1)).activity.map(({ txid }) => txid)
    expect(await list()).toContain(oldest)

    await switchServers({ ...defaultEndpoints.regtest, ordUrl: custom.ordUrl })
    expect(await list()).toContain(oldest)
    expect(requested.some((url) => url.includes('/txs/chain/'))).toBe(true)

    chain.drop(oldest)
    await switchServers()
    expect(await list()).not.toContain(oldest)
  })

  it('are synced from once saved, and previews come only from the built-in ord', async () => {
    const ordinals = (
      await walletAddresses(await requireActiveWallet(), networks.regtest)
    ).ordinals(0)

    chain.inscribe(chain.fund(ordinals.address, 10_000n), fakeInscriptionId('customord'))
    grant(custom)
    serveAt(custom)

    expect(await setEndpoints({ network: 'regtest', endpoints: custom })).toEqual({ problems: [] })
    expect((await loadSettings()).endpoints).toEqual({ regtest: custom })

    requested = []

    const { snapshot } = await syncActiveWallet()

    expect(hostsOf(requested)).toEqual(['esplora.example.com', 'ord.example.com'].sort())
    expect(snapshot.inscriptions).toEqual([
      expect.objectContaining({
        contentUrl: `https://ord.example.com/content/${fakeInscriptionId('customord')}`,
        previewUrl: null,
      }),
    ])
  })

  it('need Saffron to have been allowed to reach their hosts', async () => {
    serveAt(custom)

    await expect(setEndpoints({ network: 'regtest', endpoints: custom })).rejects.toThrow(
      hostAccessMessage,
    )
    expect((await loadSettings()).endpoints).toEqual({})
    expect(requested).toEqual([])
  })

  it('are not saved while the servers have problems', async () => {
    grant(custom)
    serveAt(custom, { ...healthyStatus, chain: 'mainnet', sat_index: false })

    expect(await setEndpoints({ network: 'regtest', endpoints: custom })).toEqual({
      problems: [
        { kind: 'wrong-network', expected: 'regtest', actual: 'mainnet' },
        { kind: 'missing-sat-index' },
      ],
    })
    expect((await loadSettings()).endpoints).toEqual({})
  })

  it('refuse a URL that is not a plain web address', async () => {
    await expect(
      setEndpoints({ network: 'regtest', endpoints: { ...custom, ordUrl: 'ord.example.com' } }),
    ).rejects.toThrow('Enter a full URL')
  })

  it('go back to the built-in ones, keeping https hosts, which Chrome holds for the content scripts', async () => {
    grant(custom)
    serveAt(custom)
    await setEndpoints({ network: 'regtest', endpoints: custom })

    expect(await setEndpoints({ network: 'regtest', endpoints: null })).toEqual({ problems: [] })
    expect((await loadSettings()).endpoints).toEqual({})
    expect([...granted]).toEqual([...builtInHosts, ...endpointHosts(custom)])
  })

  it('give back a host on the local network once no network uses it', async () => {
    grant(onLocalNetwork)
    serveAt(onLocalNetwork)

    expect(await setEndpoints({ network: 'regtest', endpoints: onLocalNetwork })).toEqual({
      problems: [],
    })
    expect([...granted]).toEqual([...builtInHosts, 'http://192.168.1.10/*'])

    expect(await setEndpoints({ network: 'regtest', endpoints: null })).toEqual({ problems: [] })
    expect([...granted]).toEqual(builtInHosts)
  })

  it('switch from one custom pair to another', async () => {
    const other = { esploraUrl: 'https://esplora.example.org', ordUrl: 'https://ord.example.org' }

    grant(custom)
    serveAt(custom)
    await setEndpoints({ network: 'regtest', endpoints: custom })
    grant(other)
    serveAt(other)

    expect(await setEndpoints({ network: 'regtest', endpoints: other })).toEqual({ problems: [] })
    expect((await loadSettings()).endpoints).toEqual({ regtest: other })
  })

  it('that match the built-in URLs are not stored as custom', async () => {
    const builtIn = defaultEndpoints.regtest

    await setEndpoints({
      network: 'regtest',
      endpoints: { esploraUrl: `${builtIn.esploraUrl}/`, ordUrl: ` ${builtIn.ordUrl}` },
    })

    expect((await loadSettings()).endpoints).toEqual({})
  })

  it('drop the old snapshot, its sealed copy and the saved addresses', async () => {
    const walletId = (await requireActiveWallet()).id
    const snapshotKey = sessionKeys.snapshot(walletId, 'regtest')
    const sealedKey = localKeys.sealedSnapshot(walletId, 'regtest')

    await syncActiveWallet()

    expect(await fakeBrowser.storage.session.get(snapshotKey)).toHaveProperty(snapshotKey)
    expect(await fakeBrowser.storage.local.get(sealedKey)).toHaveProperty(sealedKey)
    expect(await fakeBrowser.storage.local.get(localKeys.derivedAddresses)).toHaveProperty(
      localKeys.derivedAddresses,
    )

    grant(custom)
    serveAt(custom)
    await setEndpoints({ network: 'regtest', endpoints: custom })

    expect(await fakeBrowser.storage.session.get(snapshotKey)).toEqual({})
    expect(await fakeBrowser.storage.local.get([sealedKey, localKeys.derivedAddresses])).toEqual({})
  })

  it('drop a wallet total the old sync was still recording when the servers changed', async () => {
    const wallet = await requireActiveWallet()
    const snapshot = sessionKeys.snapshot(wallet.id, 'regtest')
    const read = fakeBrowser.storage.session.get.bind(fakeBrowser.storage.session)
    const recording = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()

    chain.fund(await paymentAddress('receive', 0), 50_000n)
    vi.spyOn(fakeBrowser.storage.session, 'get').mockImplementation(async (keys) => {
      const result = await read(keys as never)
      if (keys === sessionKeys.walletTotals('regtest')) {
        recording.resolve()
        await resume.promise
      }
      return result
    })

    const syncing = syncActiveWallet()
    await recording.promise
    const changing = switchServers()
    await vi.waitFor(async () =>
      expect(await fakeBrowser.storage.session.get(snapshot)).toEqual({}),
    )

    // The list must be empty until the new servers answer the fresh sync.
    const tip = chain.hold('/blocks')
    resume.resolve()
    try {
      await changing
      await tip.held
      expect(await cachedWalletTotals()).toEqual({})
    } finally {
      tip.release()
      await syncing
    }
    expect(await cachedWalletTotals()).toEqual({ [wallet.id]: '50000' })
  })

  it('are asked for the history of an address a sync was reading from the old servers', async () => {
    const ordinals = (
      await walletAddresses(await requireActiveWallet(), networks.regtest)
    ).ordinals(0)
    const historyAt = (server: string) =>
      requested.filter((url) => url === `${server}/address/${ordinals.address}/txs?max_txs=5`)

    chain.fund(ordinals.address, 10_000n)
    grant(custom)
    serveAt(custom)

    const scan = chain.hold('addresses/txs?max_txs=5')
    const underWay = syncActiveWallet()

    await scan.held
    await setEndpoints({ network: 'regtest', endpoints: custom })
    scan.release()
    await underWay

    // The sync that was scanning read the old server, and the one that ran again read the new one.
    expect(historyAt(defaultEndpoints.regtest.esploraUrl)).toHaveLength(1)
    expect(historyAt(custom.esploraUrl)).toHaveLength(1)
  })

  it('discard a pending account read from the old Esplora', async () => {
    watchApprovalWindows()
    await connect()
    const { anchorTxid } = await selectHighPrimary(chain)
    grant(custom)
    serveAt(custom)

    const tip = chain.hold('/blocks')
    const account = call('getAccounts', {})
    try {
      await tip.held
      await setEndpoints({ network: 'regtest', endpoints: custom })
      chain.drop(anchorTxid)
    } finally {
      tip.release()
    }
    await expect(account).rejects.toThrow('The chain servers changed')
    expect(await call('getAccounts', {})).toEqual([await ordinalsAddress()])
  })

  it('are asked for the history of an address a sync went on to read from the old servers', async () => {
    const ordinals = (
      await walletAddresses(await requireActiveWallet(), networks.regtest)
    ).ordinals(0)
    const snapshotKey = sessionKeys.snapshot((await requireActiveWallet()).id, 'regtest')
    const readSession = fakeBrowser.storage.session.get.bind(fakeBrowser.storage.session)
    let markHeld = () => {}
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      markHeld = resolve
    })
    const released = new Promise<void>((resolve) => {
      release = resolve
    })

    chain.fund(ordinals.address, 10_000n)
    grant(custom)
    serveAt(custom)

    // The sync has its servers by the time it reads its last snapshot, and hasn't asked them yet.
    vi.spyOn(fakeBrowser.storage.session, 'get').mockImplementation(async (keys) => {
      if (keys === snapshotKey) {
        markHeld()
        await released
      }

      return readSession(keys as never)
    })

    const underWay = syncActiveWallet()

    await held
    await setEndpoints({ network: 'regtest', endpoints: custom })
    release()
    await underWay

    expect(
      requested.filter((url) => url.endsWith(`/address/${ordinals.address}/txs?max_txs=5`)),
    ).toEqual(
      [defaultEndpoints.regtest.esploraUrl, custom.esploraUrl].map(
        (server) => `${server}/address/${ordinals.address}/txs?max_txs=5`,
      ),
    )
  })
})
