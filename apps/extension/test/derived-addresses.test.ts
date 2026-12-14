import { gapLimit, networks } from '@saffron/core'
import { afterEach, expect, it, vi } from 'vitest'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import { lock } from '../src/background/services/session'
import { syncActiveWallet } from '../src/background/services/sync'
import { walletAddresses } from '../src/background/services/wallet-addresses'
import { addLedgerWallet, requireActiveWallet } from '../src/background/services/wallets'
import { maximumKeptAddresses } from '../src/background/state/derived-addresses'
import { localKeys, sessionKeys } from '../src/shared/storage-keys'
import { restartServiceWorker, startWallet } from './service-setup'
import { ledgerOf } from './software-ledger'

const key = sessionKeys.derivedAddresses

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('reuses public derivations on the first paint and sync after Chrome stops the worker', async () => {
  const chain = await startWallet()
  const addresses = await walletAddresses(await requireActiveWallet(), networks.regtest)
  const receive = addresses.payment('receive', 0)
  const change = addresses.payment('change', 0)
  const protectedAddress = addresses.ordinals(0)
  chain.fund(receive.address, 10_000n)
  chain.fund(change.address, 20_000n)
  chain.fund(protectedAddress.address, 30_000n)
  const initial = await syncActiveWallet()
  const next = addresses.payment('receive', 1)
  const requests: [string, RequestInit['body']][] = []
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    requests.push([url, init?.body])
    return chain.fetch(url, init)
  })
  await syncActiveWallet()
  const expected = requests.splice(0)

  const worker = await restartServiceWorker()
  const { appState } = await import('../src/background/services/app-state')
  const core = await import('@saffron/core')
  const payments = vi.spyOn(core, 'paymentAddress')
  const ordinals = vi.spyOn(core, 'ordinalsAddress')
  const writes = vi.spyOn(fakeBrowser.storage.session, 'set')
  expect((await appState()).primaryOrdinalsAddress).toBe(protectedAddress.address)
  const synced = await worker.syncActiveWallet()
  expect(synced.utxos).toEqual(initial.utxos)
  expect(synced.addresses.payment('receive', 1)).toEqual(next)
  expect(requests).toEqual(expected)
  expect(writes.mock.calls.some(([items]) => key in items)).toBe(false)
  expect(payments).not.toHaveBeenCalled()
  expect(ordinals).not.toHaveBeenCalled()

  // A new payment still opens the next index beyond the previous gap.
  chain.fund(next.address, 40_000n)
  const paid = await worker.syncActiveWallet()
  expect(paid.snapshot.balances.total).toBe('100000')
  expect(paid.used.receive).toEqual([0, 1])
  expect(writes.mock.calls.filter(([items]) => key in items)).toHaveLength(1)
  expect(payments.mock.calls.map(([, chain, index]) => [chain, index])).toEqual([
    ['receive', gapLimit + 1],
  ])
  expect(ordinals).not.toHaveBeenCalled()
})

it('issues the next receive address and signs with the right change after a restart', async () => {
  const chain = await startWallet()
  const addresses = await walletAddresses(await requireActiveWallet(), networks.regtest)
  chain.fund(addresses.payment('receive', 0).address, 100_000n)
  await syncActiveWallet()

  const worker = await restartServiceWorker()
  const { currentReceiveAddresses } = await import('../src/background/services/receive')
  const { send, changeAddressOf } = await import('./service-setup')
  const { confirmSend } = await import('../src/background/services/send')
  const change = addresses.payment('change', 0).address
  expect((await currentReceiveAddresses())?.payment).toBe(addresses.payment('receive', 1).address)
  const preview = await send('10000')
  expect(changeAddressOf(preview)).toBe(change)
  const { txid } = await confirmSend(preview.planId)
  chain.applyBroadcast(txid)
  chain.mine()
  const { utxos } = await worker.syncActiveWallet()
  expect(utxos.map((coin) => coin.address)).toEqual([change])
})

it('keeps only the last synced standard account and never mixes wallets or networks', async () => {
  const chain = await startWallet()
  const seed = await requireActiveWallet()
  const first = await walletAddresses(seed, networks.regtest)
  const bitcoin = await walletAddresses(seed, networks.mainnet)
  chain.fund(first.payment('receive', 0).address, 10_000n)
  await syncActiveWallet()

  const { keys } = await ledgerOf()
  const ledger = await addLedgerWallet({ name: '', network: 'regtest', keys })
  const second = await walletAddresses(await requireActiveWallet(), networks.regtest)
  chain.fund(second.payment('receive', 0).address, 20_000n)
  await syncActiveWallet()

  const worker = await restartServiceWorker()
  const wallets = await import('../src/background/services/wallets')
  const payments = vi.spyOn(await import('@saffron/core'), 'paymentAddress')
  expect((await worker.syncActiveWallet()).snapshot.balances.total).toBe('20000')
  expect(payments).not.toHaveBeenCalled()
  await wallets.selectWallet(seed.id)
  const synced = await worker.syncActiveWallet()
  expect(synced.snapshot.balances.total).toBe('10000')
  expect(payments).toHaveBeenCalled()
  const { walletAddresses: restartedAddresses } = await import(
    '../src/background/services/wallet-addresses'
  )
  expect((await restartedAddresses(seed, networks.mainnet)).ordinals(0)).toEqual(
    bitcoin.ordinals(0),
  )
  expect(synced.addresses.ordinals(0)).toEqual(first.ordinals(0))
  await wallets.removeWallet(ledger.id)
  expect(await fakeBrowser.storage.session.get(key)).toEqual({})
})

it('limits the session copy and derives the rest on demand', async () => {
  await startWallet()
  const addresses = await walletAddresses(await requireActiveWallet(), networks.regtest)
  for (let index = 0; index <= maximumKeptAddresses; index++) addresses.payment('receive', index)
  await syncActiveWallet()

  const worker = await restartServiceWorker()
  const synced = await worker.syncActiveWallet()
  const payments = vi.spyOn(await import('@saffron/core'), 'paymentAddress')
  for (const index of [maximumKeptAddresses - 1, maximumKeptAddresses]) {
    expect(synced.addresses.payment('receive', index)).toEqual(addresses.payment('receive', index))
  }
  expect(payments.mock.calls.map(([, , index]) => index)).toEqual([maximumKeptAddresses])
})

it('refuses a different sealed record in place of the public derivations', async () => {
  await startWallet()
  await syncActiveWallet()
  const { walletState } = localKeys
  const local = await fakeBrowser.storage.local.get(walletState)
  await fakeBrowser.storage.session.set({ [key]: local[walletState] })
  const worker = await restartServiceWorker()
  await expect(worker.syncActiveWallet()).rejects.toThrow('failed authentication')
})

it('removes the session copy even if a lock lands while Chrome writes it', async () => {
  await startWallet()
  const session = fakeBrowser.storage.session
  const write = session.set.bind(session)
  const started = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  vi.spyOn(session, 'set').mockImplementation(async (items) => {
    if (key in items) {
      started.resolve()
      await released.promise
    }
    return write(items)
  })
  const syncing = syncActiveWallet()
  await started.promise
  await lock()
  released.resolve()
  await expect(syncing).rejects.toThrow('locked')
  expect(await session.get(key)).toEqual({})
})
