import { defaultEndpoints } from '@saffron/chain'
import { gapLimit, networks } from '@saffron/core'
import { providerErrorCodes } from '@saffron/provider'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import { handlers } from '../src/background/handlers'
import { approvalView, approve, rejectApproval } from '../src/background/provider/approvals'
import { otherAccountMessage } from '../src/background/provider/connections'
import { recordDocument, tabClosed } from '../src/background/provider/site-documents'
import { announceSyncedPrimary, announcingChanges } from '../src/background/provider/site-events'
import { chainFailure } from '../src/background/provider/site-failures'
import { connectedSites, disconnectActiveSite } from '../src/background/provider/site-list'
import { createRouter } from '../src/background/router'
import { withChosenOrdinalsAddress } from '../src/background/services/ordinals-addresses'
import { chooseOrdinalsAddress, newOrdinalsAddress } from '../src/background/services/receive'
import { lock, unlock } from '../src/background/services/session'
import { saveEndpoints } from '../src/background/services/settings'
import {
  invalidateSync,
  otherWalletMessage,
  syncActiveWallet,
} from '../src/background/services/sync'
import { walletAddresses } from '../src/background/services/wallet-addresses'
import {
  addMnemonicWallet,
  addPrivateKeyWallet,
  removeWallet,
  requireActiveWallet,
  selectWallet,
} from '../src/background/services/wallets'
import { updateAccountState } from '../src/background/state/state-store'
import { messageVersion, type OperationResponse } from '../src/messaging/operations'
import { sessionKeys } from '../src/shared/storage-keys'
import type { FakeChain } from './fake-chain'
import { esploraUrl, fakeInscriptionId, ordUrl } from './fake-chain'
import {
  call,
  callWbip,
  connect,
  failureOf,
  openWindows,
  origin,
  page,
  stopWatching,
  waitingRequest,
  watchApprovalWindows,
} from './provider-harness'
import {
  activeAccountState,
  asMainnetBuild,
  ordinalsAddress,
  paymentAddress,
  selectHighPrimary,
  startWallet,
  vaultPassword,
} from './service-setup'

let chain: FakeChain

function sentEvents() {
  return vi
    .mocked(fakeBrowser.tabs.sendMessage)
    .mock.calls.map(([tabId, message]) => ({ tabId, ...(message as object) }))
}

// Where each event went: the tab, the document and the event's name.
function eventTargets() {
  return vi
    .mocked(fakeBrowser.tabs.sendMessage)
    .mock.calls.map(([tabId, message, options]) => [
      tabId,
      (options as { documentId: string }).documentId,
      (message as { event: string }).event,
    ])
}

function pageIn(tabId: number, documentId: string) {
  return { id: 'saffron', documentId, tab: { id: tabId } } as never
}

beforeEach(async () => {
  chain = await startWallet()
  watchApprovalWindows()
  vi.spyOn(fakeBrowser.tabs, 'sendMessage').mockResolvedValue(undefined)
})

afterEach(stopWatching)

describe('connecting', () => {
  it('opens no window for a page that left while Saffron read whether the site is paused', async () => {
    const read = fakeBrowser.storage.session.get.bind(fakeBrowser.storage.session)

    vi.spyOn(fakeBrowser.storage.session, 'get').mockImplementation(async (keys) => {
      if ([keys].flat().includes(sessionKeys.sitePauses)) page.site.abort()

      return read(keys as never)
    })

    await expect(call('requestAccounts', {})).rejects.toMatchObject({
      code: providerErrorCodes.userRejected,
    })
    expect(page.requests).toEqual([])
  })

  it('shows the wallet and the address the site gets, and connects once approved', async () => {
    const answer = call('requestAccounts', {})
    const requestId = await waitingRequest()
    const wallet = await requireActiveWallet()

    expect(await approvalView(requestId)).toMatchObject({
      kind: 'connect',
      origin,
      network: 'regtest',
      walletId: wallet.id,
      walletName: wallet.name,
      account: await ordinalsAddress(),
    })

    await approve(requestId, { walletId: wallet.id })

    expect(await answer).toEqual([await ordinalsAddress()])
    expect(await call('getAccounts', {})).toEqual([await ordinalsAddress()])
    expect(await connectedSites()).toEqual([origin])

    // A connected site asks again without a window.
    expect(await call('requestAccounts', {})).toEqual([await ordinalsAddress()])
    expect(windowsCreated()).toBe(1)
  })

  it('answers no accounts and refuses reads before a site connects, or while Saffron is locked', async () => {
    expect(await call('getAccounts', {})).toEqual([])
    expect(await failureOf(call('getPublicKey', {}))).toMatchObject({
      code: providerErrorCodes.unauthorized,
    })

    await connect()
    await lock()

    expect(await call('getAccounts', {})).toEqual([])
    expect(await failureOf(call('getBalance', {}))).toMatchObject({
      code: providerErrorCodes.locked,
    })
    expect(await openWindows()).toBe(0)
  })

  it('refuses a rejected connection with 4001', async () => {
    const rejected = call('requestAccounts', {})

    await rejectApproval(await waitingRequest())

    expect(await failureOf(rejected)).toMatchObject({ code: providerErrorCodes.userRejected })
  })

  it('connects a private-key wallet', async () => {
    await addPrivateKeyWallet({
      name: 'Key',
      privateKey: '0000000000000000000000000000000000000000000000000000000000000001',
      scriptType: 'p2tr',
    })
    expect(await connect()).toEqual([await ordinalsAddress()])
  })

  it('connects only the wallet the window showed', async () => {
    const answer = call('requestAccounts', {})
    const requestId = await waitingRequest()
    const shown = await requireActiveWallet()

    await approvalView(requestId)
    await addSecondWallet()

    await expect(approve(requestId, { walletId: shown.id })).rejects.toThrow(/switched wallets/)

    await rejectApproval(requestId)
    await answer.catch(() => undefined)
    await selectWallet(shown.id)
    expect(await connectedSites()).toEqual([])
  })

  it('connects with the address the window showed, or not at all', async () => {
    await syncActiveWallet()

    const answer = call('requestAccounts', {})
    const requestId = await waitingRequest()
    const wallet = await requireActiveWallet()

    expect(await approvalView(requestId)).toMatchObject({ account: await ordinalsAddress(0) })
    await newOrdinalsAddress()
    await chooseOrdinalsAddress({ index: 1 })

    await expect(approve(requestId, { walletId: wallet.id })).rejects.toThrow(otherAccountMessage)

    await rejectApproval(requestId)
    await answer.catch(() => undefined)
    expect(await connectedSites()).toEqual([])
  })

  it('completes an approved connection before a primary change queued during the grant write', async () => {
    await syncActiveWallet()
    await newOrdinalsAddress()
    const answer = call('requestAccounts', {})
    const requestId = await waitingRequest()
    const { id } = await requireActiveWallet()
    await approvalView(requestId)

    const write = fakeBrowser.storage.local.set.bind(fakeBrowser.storage.local)
    let changed: Promise<unknown> | undefined
    vi.spyOn(fakeBrowser.storage.local, 'set').mockImplementationOnce(async (items) => {
      changed = updateAccountState(id, 'regtest', (current) =>
        withChosenOrdinalsAddress(current, 1),
      )
      await write(items)
    })
    await approve(requestId, { walletId: id })
    await changed
    expect(await answer).toEqual([await ordinalsAddress(0)])
    expect(await call('getAccounts', {})).toEqual([await ordinalsAddress(1)])
  })

  it('ends an unlock-only connection request if the grant has been revoked', async () => {
    await connect()
    await lock()

    const answer = failureOf(call('requestAccounts', {}))
    const requestId = await waitingRequest(2)

    await unlock(vaultPassword)

    expect(await approvalView(requestId)).toMatchObject({ kind: 'connect', account: null })

    const walletId = (await requireActiveWallet()).id
    await disconnectActiveSite(walletId, origin)
    await approve(requestId, { walletId, existingConnectionOnly: true })
    expect(await answer).toMatchObject({ code: providerErrorCodes.unauthorized })
    expect(await connectedSites()).toEqual([])
    expect(await openWindows()).toBe(0)
  })

  it('disconnects a site from every wallet, and tells its pages', async () => {
    const first = await requireActiveWallet()
    await connect()
    await addSecondWallet()
    await connect()
    await recordDocument({ id: 'saffron', documentId: 'document', tab: { id: 7 } } as never, origin)

    await call('disconnect', {})

    expect(await call('getAccounts', {})).toEqual([])
    await selectWallet(first.id)
    expect(await call('getAccounts', {})).toEqual([])
    expect(sentEvents()).toEqual([
      expect.objectContaining({ tabId: 7, origin, event: 'accountsChanged', values: [[]] }),
      expect.objectContaining({ tabId: 7, origin, event: 'disconnect', values: [] }),
    ])
  })

  it("lets the popup disconnect a site from the active wallet's list", async () => {
    await connect()
    await handlers['sites.disconnect']({ walletId: (await requireActiveWallet()).id, origin })

    expect(await connectedSites()).toEqual([])
    expect(await call('getAccounts', {})).toEqual([])
  })

  it.each(['switch', 'removal'])('refuses Disconnect after a wallet %s', async (change) => {
    const first = await requireActiveWallet()
    await connect()
    const second = await addSecondWallet()
    await connect()
    await selectWallet(first.id)
    await recordDocument(pageIn(7, 'document'), origin)

    const router = createRouter(handlers, {
      extensionId: 'saffron',
      extensionOrigin: 'chrome-extension://saffron/',
      activeWalletId: async () => {
        const shown = await requireActiveWallet()
        if (change === 'switch') await selectWallet(second.id)
        else await removeWallet(first.id)
        return shown.id
      },
    })
    const response = await new Promise<OperationResponse>((resolve) => {
      router(
        {
          version: messageVersion,
          operation: 'sites.disconnect',
          payload: { origin, walletId: first.id },
          shownWalletId: first.id,
        },
        { id: 'saffron', url: 'chrome-extension://saffron/popup.html' },
        resolve,
      )
    })

    expect(response).toMatchObject({ ok: false, code: 'wallet-changed' })
    expect(sentEvents()).toEqual([])
    expect(await connectedSites()).toEqual([origin])
    if (change === 'switch') {
      await selectWallet(first.id)
      expect(await connectedSites()).toEqual([origin])
    }
  })
})

describe('reading the wallet', () => {
  beforeEach(async () => {
    await connect()
  })

  it("says the wallet's kind, a recovery phrase's or a private key's, with no policy", async () => {
    expect(await call('getWalletInfo', null)).toEqual({ kind: 'recovery-phrase', policy: null })
    expect(await failureOf(call('getWalletInfo', null, 'https://other.example'))).toMatchObject({
      code: providerErrorCodes.unauthorized,
    })

    await addPrivateKeyWallet({
      name: 'Key',
      privateKey: '0000000000000000000000000000000000000000000000000000000000000001',
      scriptType: 'p2tr',
    })
    await connect()

    expect(await call('getWalletInfo', null)).toEqual({ kind: 'private-key', policy: null })

    await lock()

    expect(await failureOf(call('getWalletInfo', null))).toMatchObject({
      code: providerErrorCodes.locked,
    })
    expect(await openWindows()).toBe(0)
  })

  it('gives the ordinals key and both addresses, the payment one fresh', async () => {
    const publicKey = (await call('getPublicKey', {})) as string

    expect(publicKey).toMatch(/^0[23][0-9a-f]{64}$/)
    expect(await call('getAddresses', {})).toEqual([
      { address: await ordinalsAddress(), publicKey, purpose: 'ordinals' },
      {
        address: await paymentAddress('receive', 0),
        publicKey: expect.stringMatching(/^0[23][0-9a-f]{64}$/),
        purpose: 'payment',
      },
    ])
  })

  it('gives the primary protected address as the account, with its key', async () => {
    await syncActiveWallet()
    await newOrdinalsAddress()
    await chooseOrdinalsAddress({ index: 1 })

    const shown = (await walletAddresses(await requireActiveWallet(), networks.regtest)).ordinals(1)
    const publicKey = shown.spend.kind === 'key' ? shown.spend.publicKey : ''

    expect(shown.address).toBe(await ordinalsAddress(1))
    expect(await call('getAccounts', {})).toEqual([shown.address])
    expect(await call('requestAccounts', {})).toEqual([shown.address])
    expect(await call('getPublicKey', {})).toBe(publicKey)
    expect(await call('getAddresses', {})).toMatchObject([
      { address: shown.address, publicKey, purpose: 'ordinals' },
      { address: await paymentAddress('receive', 0), purpose: 'payment' },
    ])

    await chooseOrdinalsAddress({ index: 0 })

    expect(await call('getAccounts', {})).toEqual([await ordinalsAddress(0)])
    expect(await call('getAddresses', {})).toMatchObject([
      { address: await ordinalsAddress(0), purpose: 'ordinals' },
      { purpose: 'payment' },
    ])
  })

  it.each([false, true])(
    'discards an account read after a wallet switch (new grant: %s)',
    async (connected) => {
      const first = await requireActiveWallet()
      const second = await addSecondWallet()
      if (connected) await connect()
      await selectWallet(first.id)

      const { anchor } = await selectHighPrimary(chain)
      const proof = chain.hold(`/address/${anchor}`)
      const accounts = call('getAccounts', {})
      try {
        await proof.held
        await selectWallet(second.id)
      } finally {
        proof.release()
      }
      if (connected) await expect(accounts).rejects.toThrow(otherWalletMessage)
      else expect(await accounts).toEqual([])
    },
  )

  it('withholds the account if a lock ends the session during its primary address check', async () => {
    const { anchor, primary, anchorTxid } = await selectHighPrimary(chain)
    const proof = chain.hold(`/address/${anchor}`)
    const accounts = call('getAccounts', {})
    try {
      await proof.held
      await lock()
      await unlock(vaultPassword)
    } finally {
      proof.release()
    }
    expect(await accounts).toEqual([])
    expect(await call('getAccounts', {})).toEqual([primary])
    chain.drop(anchorTxid)
    expect(await call('requestAccounts', {})).toEqual([await ordinalsAddress(0)])
    chain.fund(await ordinalsAddress(gapLimit - 2), 10_000n)
    expect(await call('requestAccounts', {})).toEqual([primary])
  })

  it.each(['sync', 'getAccounts'] as const)(
    'keeps the range reconfirmed by %s while an older read is finishing',
    async (method) => {
      const { anchor, primary, anchorTxid } = await selectHighPrimary(chain)
      chain.drop(anchorTxid)

      const tip = chain.hold('/blocks')
      const accounts = call('getAccounts', {})
      try {
        await tip.held
        chain.fund(anchor, 20_000n)
        if (method === 'sync') await syncActiveWallet()
        else expect(await call(method, {})).toEqual([primary])
      } finally {
        tip.release()
      }
      expect(await accounts).toEqual([primary])
      expect((await activeAccountState()).confirmedOrdinalsIndex).toBe(gapLimit)
    },
  )

  it('narrows the window when a sync reads a confirmation loss after a site checked the account', async () => {
    const { anchor, primary, anchorTxid } = await selectHighPrimary(chain)
    const stats = chain.hold(`/address/${anchor}`)
    const syncing = syncActiveWallet()
    try {
      await stats.held
      expect(await call('getAccounts', {})).toEqual([primary])
      chain.drop(anchorTxid)
    } finally {
      stats.release()
    }

    await syncing
    expect((await activeAccountState()).confirmedOrdinalsIndex).toBe(-1)
  })

  it.each([
    { bridgeIndex: gapLimit, tipIndex: 2 * gapLimit - 1, confirmed: true },
    { bridgeIndex: gapLimit - 1, tipIndex: gapLimit, confirmed: false },
  ])(
    'keeps the selected account and narrows the saved window when index $bridgeIndex loses confirmation',
    async ({ bridgeIndex, tipIndex, confirmed }) => {
      const primary = await ordinalsAddress(gapLimit)
      chain.fund(await ordinalsAddress(0), 10_000n)
      const bridge = chain.fund(await ordinalsAddress(bridgeIndex), 10_000n)
      chain.fund(await ordinalsAddress(tipIndex), 10_000n, { confirmed })
      await syncActiveWallet()
      await chooseOrdinalsAddress({ index: gapLimit })
      const before = chain.requests.length

      expect(await call('getAccounts', {})).toEqual([primary])
      const historyReads = chain.requests.slice(before).filter((url) => !url.endsWith('/blocks'))
      expect(historyReads.length).toBeLessThanOrEqual(confirmed ? 3 : 1)
      expect((await activeAccountState()).confirmedOrdinalsIndex).toBe(
        confirmed ? tipIndex : bridgeIndex,
      )

      chain.drop(bridge.split(':')[0] ?? '')
      const replacement = chain.fund(await ordinalsAddress(gapLimit - 2), 10_000n)
      expect(await call('getAccounts', {})).toEqual([primary])
      expect((await activeAccountState()).confirmedOrdinalsIndex).toBe(gapLimit - 2)

      chain.drop(replacement.split(':')[0] ?? '')
      expect(await call('getAccounts', {})).toEqual([primary])
      expect((await activeAccountState()).confirmedOrdinalsIndex).toBe(0)
    },
  )

  it('answers a WBIP protected-only request without reading or issuing a payment address', async () => {
    chain.fund(await paymentAddress('receive', gapLimit - 1), 10_000n, { confirmed: false })
    await syncActiveWallet()
    invalidateSync()
    const before = chain.requests.length
    const address = await ordinalsAddress()

    expect(await callWbip('getAddresses', { purposes: ['ordinals'] })).toMatchObject({
      addresses: [{ address, purpose: 'ordinals' }],
    })
    expect(chain.requests).toHaveLength(before)
    expect((await activeAccountState()).issuedReceiveIndex).toBe(-1)
  })

  it.each(['getAccounts', 'wallet_getAccount'] as const)(
    'withholds %s when the site disconnects as a narrower recovery window is published',
    async (method) => {
      const { anchorTxid } = await selectHighPrimary(chain)
      chain.drop(anchorTxid)
      const write = fakeBrowser.storage.session.set.bind(fakeBrowser.storage.session)
      vi.spyOn(fakeBrowser.storage.session, 'set').mockImplementation(async (items) => {
        await write(items)
        if (sessionKeys.shownPaymentAddress in items) {
          await disconnectActiveSite((await requireActiveWallet()).id, origin)
        }
      })

      if (method === 'getAccounts') expect(await call('getAccounts', {})).toEqual([])
      else
        expect(await failureOf(callWbip('wallet_getAccount', null))).toMatchObject({
          code: providerErrorCodes.unauthorized,
        })
    },
  )

  it.each(['getAddresses', 'getBalance'] as const)(
    'withholds %s when the site disconnects during sync',
    async (method) => {
      invalidateSync()
      const scan = chain.hold('addresses/txs?max_txs=5')
      const answer = failureOf(call(method, {}))
      try {
        await scan.held
        await disconnectActiveSite((await requireActiveWallet()).id, origin)
      } finally {
        scan.release()
      }

      expect(await answer).toMatchObject({ code: providerErrorCodes.unauthorized })
      if (method === 'getAddresses')
        expect((await activeAccountState()).issuedReceiveIndex).toBe(-1)
    },
  )

  it('answers with the protected address made the primary while its sync was under way', async () => {
    await syncActiveWallet()
    await newOrdinalsAddress()
    invalidateSync()

    const scan = chain.hold('addresses/txs?max_txs=5')
    const asked = call('getAddresses', {})

    await scan.held
    await chooseOrdinalsAddress({ index: 1 })
    scan.release()

    expect(await asked).toMatchObject([
      { address: await ordinalsAddress(1), purpose: 'ordinals' },
      { address: await paymentAddress('receive', 0), purpose: 'payment' },
    ])
  })

  it('splits the balance as Home does, and lists only coins a send may spend', async () => {
    const payment = await paymentAddress('receive', 0)

    chain.fund(payment, 50_000n)
    chain.fund(payment, 20_000n, { confirmed: false })
    chain.fund(await ordinalsAddress(), 10_000n)

    expect(await call('getBalance', {})).toEqual({
      confirmed: 60_000,
      unconfirmed: 20_000,
      total: 80_000,
    })
    expect(await call('getBalanceV2', {})).toEqual({
      available: 50_000,
      unavailable: 30_000,
      total: 80_000,
    })
    expect(await call('getBitcoinUtxos', {})).toEqual([
      expect.objectContaining({ satoshis: 50_000, address: payment }),
    ])
  })

  it('lists plain bitcoin only, leaving out payment coins with inscriptions', async () => {
    const payment = await paymentAddress('receive', 0)

    chain.fund(payment, 50_000n)
    chain.inscribe(chain.fund(payment, 40_000n), fakeInscriptionId('on a payment coin'))

    expect(await call('getBitcoinUtxos', {})).toEqual([
      expect.objectContaining({ satoshis: 50_000, address: payment }),
    ])
  })

  it('pages inscriptions and coins', async () => {
    const coins = [10_000n, 20_000n, 30_000n].map(async (value) =>
      chain.fund(await ordinalsAddress(), value),
    )
    const outpoints = await Promise.all(coins)

    for (const [position, outpoint] of outpoints.entries()) {
      chain.inscribe(outpoint, fakeInscriptionId(`page ${position}`))
    }

    const page = (await call('getInscriptions', { cursor: 1, size: 1 })) as {
      total: number
      list: { inscriptionId: string; address: string }[]
    }

    expect(page.total).toBe(3)
    expect(page.list).toHaveLength(1)
    expect(page.list[0]?.address).toBe(await ordinalsAddress())
    expect(await failureOf(call('getBitcoinUtxos', { cursor: -1 }))).toMatchObject({
      code: providerErrorCodes.invalidParams,
    })
    expect(await failureOf(call('getInscriptions', { size: 101 }))).toMatchObject({
      code: providerErrorCodes.invalidParams,
    })
  })

  // A custom server's address can say who runs it, and where.
  it("gives an inscription's content and preview on the built-in ord server, whatever server the wallet reads", async () => {
    const custom = 'https://ord.example.com'
    const inscriptionId = fakeInscriptionId('read from a custom server')

    chain.inscribe(chain.fund(await ordinalsAddress(), 10_000n), inscriptionId)
    await saveEndpoints('regtest', {
      esploraUrl: defaultEndpoints.regtest.esploraUrl,
      ordUrl: custom,
    })
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
      chain.fetch(url.replace(`${custom}/`, ordUrl), init),
    )

    const inscriptions = await call('getInscriptions', {})

    expect(inscriptions).toMatchObject({
      list: [
        {
          inscriptionId,
          content: `${ordUrl}content/${inscriptionId}`,
          preview: `${ordUrl}preview/${inscriptionId}`,
        },
      ],
    })
    expect(JSON.stringify(inscriptions)).not.toContain('ord.example.com')
  })

  it('answers -1003 when a fresh chain read fails', async () => {
    chain.fund(await paymentAddress('receive', 0), 10_000n)
    invalidateSync()
    chain.setOrdDown(true)

    expect(await failureOf(call('getBalance', {}))).toMatchObject({
      code: providerErrorCodes.indexerUnavailable,
    })
  })

  // The reason quotes the server's answer, which can name a server the user never told the site.
  it("answers a failed read in Saffron's own words, with nothing the server said", async () => {
    chain.fund(await paymentAddress('receive', 0), 10_000n)
    invalidateSync()
    chain.fetch.mockImplementation(
      async () => new Response('Forbidden by node.example.com', { status: 403 }),
    )

    expect(await failureOf(call('getBalance', {}))).toEqual(chainFailure)
  })
})

describe('networks', () => {
  it("names Saffron's network as sites expect, without a connection", async () => {
    expect(await call('getNetwork', {}, 'https://anyone.example')).toBe('regtest')
    expect(await call('getChain', {}, 'https://anyone.example')).toEqual({
      enum: 'BITCOIN_REGTEST',
      name: 'Bitcoin Regtest',
      network: 'regtest',
    })
  })

  it('answers a switch to its own network at once, with no window or connection', async () => {
    expect(await call('switchNetwork', { network: 'regtest' }, 'https://anyone.example')).toBe(
      'regtest',
    )
    expect(await call('switchChain', { chain: 'BITCOIN_REGTEST' })).toMatchObject({
      enum: 'BITCOIN_REGTEST',
      network: 'regtest',
    })
    expect(await openWindows()).toBe(0)
  })

  it('refuses a switch to any other network, and one that names none', async () => {
    expect(await failureOf(call('switchNetwork', { network: 'livenet' }))).toEqual({
      code: providerErrorCodes.unsupportedNetwork,
      message: "Saffron doesn't run livenet",
    })
    expect(await failureOf(call('switchChain', { chain: 'BITCOIN_MAINNET' }))).toEqual({
      code: providerErrorCodes.unsupportedNetwork,
      message: "Saffron doesn't run BITCOIN_MAINNET",
    })
    expect(await failureOf(call('switchNetwork', { network: 'testnet' }))).toMatchObject({
      code: providerErrorCodes.unsupportedNetwork,
    })
    expect(await failureOf(call('switchNetwork', {}))).toMatchObject({
      code: providerErrorCodes.invalidParams,
    })
    expect(await failureOf(call('switchChain', { chain: 1 }))).toMatchObject({
      code: providerErrorCodes.invalidParams,
    })
    expect(await openWindows()).toBe(0)
  })

  it('names mainnet, and switches only to it, in a build that runs it', async () => {
    asMainnetBuild()

    expect(await call('getNetwork', {}, 'https://anyone.example')).toBe('livenet')
    expect(await call('getChain', {})).toEqual({
      enum: 'BITCOIN_MAINNET',
      name: 'Bitcoin Mainnet',
      network: 'livenet',
    })
    expect(await call('switchNetwork', { network: 'livenet' })).toBe('livenet')
    expect(await failureOf(call('switchNetwork', { network: 'regtest' }))).toEqual({
      code: providerErrorCodes.unsupportedNetwork,
      message: "Saffron doesn't run regtest",
    })
  })
})

describe('events', () => {
  it('stops sending accounts to an open page once its origin serves ord', async () => {
    const other = 'https://other.example'
    await connect()
    await connect(other)
    await recordDocument(pageIn(1, 'ord'), origin)
    await recordDocument(pageIn(2, 'other'), other)
    await saveEndpoints('regtest', { ...defaultEndpoints.regtest, ordUrl: origin })

    await announceSyncedPrimary((await requireActiveWallet()).id, 'regtest', true)
    expect(eventTargets()).toEqual([[2, 'other', 'accountsChanged']])
  })

  it("tells each site about the wallet it is connected to, and nothing about another's", async () => {
    const first = await requireActiveWallet()

    await connect()
    await recordDocument({ id: 'saffron', documentId: 'mine', tab: { id: 1 } } as never, origin)
    await recordDocument(
      { id: 'saffron', documentId: 'theirs', tab: { id: 2 } } as never,
      'https://other.example',
    )

    const second = await addSecondWallet()

    await selectWallet(first.id)
    vi.mocked(fakeBrowser.tabs.sendMessage).mockClear()
    await announcingChanges(() => selectWallet(second.id))
    await vi.waitFor(() => expect(sentEvents()).toHaveLength(1))

    expect(sentEvents()).toEqual([
      expect.objectContaining({ tabId: 1, origin, event: 'accountsChanged', values: [[]] }),
    ])

    vi.mocked(fakeBrowser.tabs.sendMessage).mockClear()
    await announcingChanges(() => selectWallet(first.id))
    await vi.waitFor(() => expect(sentEvents()).toHaveLength(1))

    expect(sentEvents()).toEqual([
      expect.objectContaining({
        tabId: 1,
        event: 'accountsChanged',
        values: [[await ordinalsAddress()]],
      }),
    ])
  })

  it('tells sites of a wallet switch even when what the popup then shows fails to be read', async () => {
    const first = await requireActiveWallet()

    await connect()
    await recordDocument({ id: 'saffron', documentId: 'mine', tab: { id: 1 } } as never, origin)

    const second = await addSecondWallet()

    await selectWallet(first.id)
    vi.mocked(fakeBrowser.tabs.sendMessage).mockClear()

    const snapshotKey = sessionKeys.snapshot(second.id, 'regtest')
    const bytesInUse = fakeBrowser.storage.session.getBytesInUse.bind(fakeBrowser.storage.session)

    vi.spyOn(fakeBrowser.storage.session, 'getBytesInUse').mockImplementation((keys?: unknown) =>
      JSON.stringify(keys).includes(snapshotKey)
        ? Promise.reject(new Error('Session storage failed'))
        : bytesInUse(keys as never),
    )

    await expect(handlers['wallet.select']({ walletId: second.id })).rejects.toThrow(
      'Session storage failed',
    )
    await vi.waitFor(() => expect(sentEvents()).toHaveLength(1))

    expect((await requireActiveWallet()).id).toBe(second.id)
    expect(sentEvents()).toEqual([
      expect.objectContaining({ tabId: 1, origin, event: 'accountsChanged', values: [[]] }),
    ])
  })

  it.each(['online', 'recovering'])('notifies the reloaded page once (%s)', async (indexer) => {
    const first = await requireActiveWallet()
    await connect()
    const second = await addSecondWallet()
    await connect()
    const { anchor, primary } = await selectHighPrimary(chain)
    await selectWallet(first.id)
    await recordDocument(pageIn(1, 'dapp'), origin)

    const reply =
      indexer === 'online'
        ? await chain.fetch(`${esploraUrl}address/${anchor}`)
        : new Response(null, { status: 404 })
    const proof = Promise.withResolvers<Response>()
    chain.fetch.mockClear().mockReturnValueOnce(proof.promise)
    const cleared = expect.objectContaining({ origin, event: 'accountsChanged', values: [[]] })
    try {
      await handlers['wallet.select']({ walletId: second.id })
      await vi.waitFor(() => expect(chain.fetch.mock.calls[0]?.[0]).toContain(`/address/${anchor}`))
      expect(sentEvents()).toEqual([cleared])
      await recordDocument(pageIn(1, 'reloaded'), origin)
      await syncActiveWallet()
      expect(sentEvents()).toEqual([cleared])
    } finally {
      proof.resolve(reply)
    }

    await vi.waitFor(() =>
      expect(sentEvents()).toEqual([
        cleared,
        expect.objectContaining({ origin, event: 'accountsChanged', values: [[primary]] }),
      ]),
    )
    expect(eventTargets()).toEqual([
      [1, 'dapp', 'accountsChanged'],
      [1, 'reloaded', 'accountsChanged'],
    ])
  })

  it('tells a connected site its account when another protected address is made the primary', async () => {
    const accountEvent = async (index: number) =>
      expect.objectContaining({
        tabId: 1,
        origin,
        event: 'accountsChanged',
        values: [[await ordinalsAddress(index)]],
      })

    await connect()
    await recordDocument(pageIn(1, 'dapp'), origin)
    await syncActiveWallet()
    vi.mocked(fakeBrowser.tabs.sendMessage).mockClear()

    // Adding an address changes no account.
    await handlers['wallet.newOrdinalsAddress'](null)
    await handlers['wallet.newOrdinalsAddress'](null)
    await handlers['wallet.chooseOrdinalsAddress']({ index: 1 })
    await vi.waitFor(() => expect(sentEvents()).toHaveLength(1))

    expect(sentEvents()).toEqual([await accountEvent(1)])

    // Nor does making the primary the primary again, or removing another address. Removing the
    // primary does.
    vi.mocked(fakeBrowser.tabs.sendMessage).mockClear()
    await handlers['wallet.chooseOrdinalsAddress']({ index: 1 })
    await handlers['wallet.removeOrdinalsAddress']({ index: 2 })
    await handlers['wallet.removeOrdinalsAddress']({ index: 1 })
    await vi.waitFor(() => expect(sentEvents()).toHaveLength(1))

    expect(sentEvents()).toEqual([await accountEvent(0)])
  })

  it('keeps a connected page however many pages in other tabs call', async () => {
    await connect()
    await recordDocument(pageIn(1, 'dapp'), origin)

    for (let index = 0; index < 150; index += 1) {
      await recordDocument(pageIn(100 + index, `other-${index}`), `https://site-${index}.example`)
    }

    await call('disconnect', {})

    expect(eventTargets()).toEqual([
      [1, 'dapp', 'accountsChanged'],
      [1, 'dapp', 'disconnect'],
    ])
  })

  it("tells only a tab's latest page, and nothing once the tab closes", async () => {
    await connect()
    await recordDocument(pageIn(1, 'before-reload'), origin)
    await recordDocument(pageIn(1, 'after-reload'), origin)
    await recordDocument(pageIn(2, 'other-tab'), origin)

    await call('disconnect', {})

    expect(eventTargets()).toEqual([
      [1, 'after-reload', 'accountsChanged'],
      [2, 'other-tab', 'accountsChanged'],
      [1, 'after-reload', 'disconnect'],
      [2, 'other-tab', 'disconnect'],
    ])

    await connect()
    await tabClosed(1)
    vi.mocked(fakeBrowser.tabs.sendMessage).mockClear()
    await call('disconnect', {})

    expect(eventTargets()).toEqual([
      [2, 'other-tab', 'accountsChanged'],
      [2, 'other-tab', 'disconnect'],
    ])
  })

  it('drops a page that is gone', async () => {
    await connect()
    await recordDocument({ id: 'saffron', documentId: 'gone', tab: { id: 3 } } as never, origin)
    vi.mocked(fakeBrowser.tabs.sendMessage).mockRejectedValue(new Error('No such document'))

    await call('disconnect', {})
    vi.mocked(fakeBrowser.tabs.sendMessage).mockClear()
    await connect()
    await call('disconnect', {})

    expect(sentEvents()).toEqual([])
  })
})

function addSecondWallet() {
  return addMnemonicWallet({
    name: 'Second',
    mnemonic: `${'zoo '.repeat(11)}wrong`,
    passphrase: '',
  })
}

function windowsCreated(): number {
  return vi.mocked(fakeBrowser.windows.create).mock.calls.length
}
