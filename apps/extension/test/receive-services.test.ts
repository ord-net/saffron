import { gapLimit, lastIssuableIndex, unusedAddressesMessage } from '@saffron/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import { scanMoreActiveAddresses } from '../src/background/services/address-scan'
import { reserveLocalPayouts } from '../src/background/services/local-payouts'
import {
  currentReceiveAddresses,
  givenOutAddressMessage,
  issueReceiveAddress,
  newReceiveAddress,
  paidAddressMessage,
} from '../src/background/services/receive'
import { prepareBitcoinSend } from '../src/background/services/send'
import { lock, unlock } from '../src/background/services/session'
import { syncActiveWallet } from '../src/background/services/sync'
import {
  addMnemonicWallet,
  removeWallet,
  requireActiveWallet,
} from '../src/background/services/wallets'
import { updateAccountState } from '../src/background/state/state-store'
import { externalAddress, type FakeChain } from './fake-chain'
import {
  activeAccountState,
  mnemonic,
  ordinalsAddress,
  paymentAddress,
  restartServiceWorker,
  startWallet,
  syncedAddresses,
  vaultPassword,
} from './service-setup'

let chain: FakeChain

beforeEach(async () => {
  chain = await startWallet()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

async function receiveIndex(address: string | null): Promise<number> {
  for (let index = 0; index < 100; index += 1) {
    if ((await paymentAddress('receive', index)) === address) return index
  }

  return -1
}

async function shownIndex(): Promise<number> {
  return receiveIndex((await syncedAddresses(currentReceiveAddresses())).payment)
}

describe('receive addresses', () => {
  it('shows none before the first sync, then the one after the last used', async () => {
    for (let index = 0; index < 30; index += 1) {
      chain.fund(await paymentAddress('receive', index), 1_000n)
    }

    expect(await currentReceiveAddresses()).toBeNull()
    expect(await newReceiveAddress()).toBeNull()
    await syncActiveWallet()

    expect(await shownIndex()).toBe(30)
  })

  it('gives the address earlier syncs found after the browser restarts, before a new sync', async () => {
    chain.fund(await paymentAddress('receive', 0), 1_000n)
    await syncActiveWallet()
    await lock()
    // Chrome empties session storage, snapshots included, when it quits.
    await fakeBrowser.storage.session.clear()
    await unlock(vaultPassword)

    const before = chain.requests.length

    expect(await shownIndex()).toBe(1)
    expect(chain.requests.length).toBe(before)
  })

  it('asks the chain nothing, and moves on once a sync finds the address used', async () => {
    await syncActiveWallet()

    const before = chain.requests.length

    expect(await shownIndex()).toBe(0)
    expect(chain.requests.length).toBe(before)

    chain.fund(await paymentAddress('receive', 0), 1_000n)

    expect(await shownIndex()).toBe(0)

    await syncActiveWallet()

    expect(await shownIndex()).toBe(1)
  })

  it('keeps local payments recoverable after finding receive history beyond the gap', async () => {
    const highIndex = gapLimit + 8
    const high = await paymentAddress('receive', highIndex)
    chain.spend(chain.fund(high, 1_000n))
    await syncActiveWallet()
    expect((await scanMoreActiveAddresses()).found.receive).toEqual([highIndex])

    const first = await syncedAddresses(currentReceiveAddresses())
    expect(first.paymentIndex).toBe(0)
    expect(first.paymentAddresses).toEqual([
      { index: 0, used: false, address: await paymentAddress('receive', 0) },
      { index: highIndex, used: true, address: high, unavailable: true },
    ])
    // An ordinary send back to this already-used address need not reserve it.
    await reserveLocalPayouts('regtest', [{ address: high }], () => false)
    expect((await activeAccountState()).reservedReceiveIndexes).toEqual([])

    for (let index = 1; index < gapLimit; index += 1) {
      expect((await newReceiveAddress())?.paymentIndex).toBe(index)
    }
    await expect(newReceiveAddress()).rejects.toThrow(unusedAddressesMessage)
    const last = await paymentAddress('receive', gapLimit - 1)
    expect((await currentReceiveAddresses())?.payment).toBe(last)
    chain.fund(last, 12_000n)

    await removeWallet((await requireActiveWallet()).id)
    await addMnemonicWallet({ name: '', mnemonic, passphrase: '' })
    const restored = await syncActiveWallet()
    expect(restored.snapshot.balances.total).toBe('12000')
    expect(restored.used.receive).toEqual([gapLimit - 1, highIndex])
    const bridged = await syncedAddresses(currentReceiveAddresses())
    expect(bridged.paymentIndex).toBe(highIndex + 1)
    expect(bridged.paymentAddresses[highIndex]).toEqual({
      index: highIndex,
      used: true,
      address: high,
    })
  })

  it.each(['Bitcoin', 'Protected'])(
    'keeps confirmation responsive while checking a %s payout after a deep receive recovery',
    async (lane) => {
      const recovered = 300
      chain.fund(await paymentAddress('receive', recovered), 100_000n)
      await updateAccountState((await requireActiveWallet()).id, 'regtest', (account) => ({
        ...account,
        scanned: true,
        usedReceiveIndexes: [recovered],
      }))
      const protectedOnly = lane === 'Protected'
      const preview = await prepareBitcoinSend({
        recipient: protectedOnly ? await ordinalsAddress(0) : externalAddress,
        amount: protectedOnly ? 'max' : '10000',
        feeRate: 1,
        pathIndex: null,
        preimages: [],
        coins: null,
      })
      await restartServiceWorker()
      const { confirmSend } = await import('../src/background/services/send')
      const core = await import('@saffron/core')
      const derive = core.paymentAddress
      let checked = 0
      let timerRan = false
      let yieldedBeforeEnd = false
      const observer = vi
        .spyOn(core, 'paymentAddress')
        .mockImplementation((account, path, index) => {
          if (path === 'receive' && index >= gapLimit && index < recovered) {
            checked++
            // The worker can still have some of the gap in session storage. Measure from
            // the first address it actually derives until the last one it derives.
            if (checked === 1)
              setTimeout(() => {
                timerRan = true
              }, 0)
            yieldedBeforeEnd = timerRan
          }
          return derive(account, path, index)
        })
      try {
        await expect(confirmSend(preview.planId, true)).resolves.toHaveProperty('txid')
        if (protectedOnly) expect(checked).toBe(0)
        else expect(yieldedBeforeEnd).toBe(true)
      } finally {
        observer.mockRestore()
      }
    },
  )

  it('keeps showing an issued address above the last used one', async () => {
    await syncActiveWallet()
    await newReceiveAddress()
    await newReceiveAddress()
    chain.fund(await paymentAddress('receive', 0), 1_000n)
    await syncActiveWallet()

    expect(await shownIndex()).toBe(2)
    expect((await activeAccountState()).issuedReceiveIndex).toBe(2)
  })

  it('keeps skipped addresses across the seed gap out of the copyable payout history', async () => {
    chain.fund(await paymentAddress('receive', 28), 5_000n)
    await syncActiveWallet()
    await scanMoreActiveAddresses()
    await currentReceiveAddresses()
    const payout = async (indexes: number[]) =>
      reserveLocalPayouts(
        'regtest',
        await Promise.all(
          indexes.map(async (index) => ({ address: await paymentAddress('receive', index) })),
        ),
        () => false,
        'market-payout',
      )
    await payout([29, 30])
    const afterPayout = await syncedAddresses(currentReceiveAddresses())
    expect(afterPayout.paymentIndex).toBe(31)
    const copyable = (addresses: typeof afterPayout) =>
      addresses.paymentAddresses.filter((row) => !row.unavailable).map((row) => row.index)
    expect(afterPayout.paymentAddresses.some(({ index }) => index === 24)).toBe(false)
    expect(copyable(afterPayout)).toEqual([0, 31])
    expect(afterPayout.paymentAddresses.find(({ index }) => index === 28)?.unavailable).toBe(true)
    await newReceiveAddress()
    await payout([36])
    const next = await syncedAddresses(currentReceiveAddresses())
    expect(copyable(next)).toEqual(expect.arrayContaining([31, 32, 37]))
    expect(copyable(next)).not.toContain(34)
    chain.fund(await paymentAddress('receive', 24), 1_000n)
    await syncActiveWallet()
    const paid = await syncedAddresses(currentReceiveAddresses())
    expect(paid.paymentAddresses.find(({ index }) => index === 24)).toMatchObject({
      used: true,
      unavailable: true,
    })
  })

  it('lists every payment address up to the shown one, and which of them a sync found used', async () => {
    await syncActiveWallet()

    expect((await syncedAddresses(currentReceiveAddresses())).paymentAddresses).toEqual([
      { index: 0, address: await paymentAddress('receive', 0), used: false },
    ])

    await newReceiveAddress()
    await newReceiveAddress()
    chain.fund(await paymentAddress('receive', 1), 1_000n)
    await syncActiveWallet()

    expect((await syncedAddresses(currentReceiveAddresses())).paymentAddresses).toEqual([
      { index: 0, address: await paymentAddress('receive', 0), used: false },
      { index: 1, address: await paymentAddress('receive', 1), used: true },
      { index: 2, address: await paymentAddress('receive', 2), used: false },
    ])

    // The address after the shown one is listed only once it is given out.
    chain.fund(await paymentAddress('receive', 2), 1_000n)
    await syncActiveWallet()

    const { paymentAddresses, paymentIndex } = await syncedAddresses(currentReceiveAddresses())

    expect(paymentIndex).toBe(3)
    expect(paymentAddresses?.map(({ index, used }) => [index, used])).toEqual([
      [0, false],
      [1, true],
      [2, true],
      [3, false],
    ])
  })

  it('previews the header address without issuing it and refuses to copy it after it moves', async () => {
    await syncActiveWallet()
    const address = await paymentAddress('receive', 0)
    expect(
      await currentReceiveAddresses({ listsPayments: false, issuePayment: false }),
    ).toMatchObject({
      payment: address,
      paymentIndex: 0,
      paymentAddresses: [],
    })
    expect((await activeAccountState()).issuedReceiveIndex).toBe(-1)
    await issueReceiveAddress({ address, paymentIndex: 0 })
    expect((await activeAccountState()).issuedReceiveIndex).toBe(0)

    await newReceiveAddress()
    await expect(issueReceiveAddress({ address, paymentIndex: 0 })).rejects.toThrow(
      givenOutAddressMessage,
    )
  })

  it('refuses a header address a sync has found paid since it was listed', async () => {
    const address = await paymentAddress('receive', 0)
    chain.fund(address, 1_000n)
    await syncActiveWallet()
    await expect(issueReceiveAddress({ address, paymentIndex: 0 })).rejects.toThrow(
      paidAddressMessage,
    )
  })

  it('previews and issues the address after a legacy reservation in the header and Receive', async () => {
    await syncActiveWallet()
    const wallet = await requireActiveWallet()
    await updateAccountState(wallet.id, 'regtest', (state) => ({
      ...state,
      reservedReceiveIndex: 34,
    }))

    const address = await paymentAddress('receive', 35)
    const preview = await currentReceiveAddresses({ listsPayments: false, issuePayment: false })
    expect(preview).toMatchObject({ payment: address, paymentIndex: 35 })
    expect((await activeAccountState()).issuedReceiveIndex).toBe(-1)
    await issueReceiveAddress({ address, paymentIndex: 35 })
    expect((await activeAccountState()).issuedReceiveIndex).toBe(35)
    const next = await syncedAddresses(newReceiveAddress())
    expect(next.payment).toBe(await paymentAddress('receive', 36))
    expect(next.paymentAddresses[34]?.unavailable).toBe('legacy-reservation')
  })

  it('skips paid indexes when showing or issuing addresses after a high reservation', async () => {
    const wallet = await requireActiveWallet()
    await updateAccountState(wallet.id, 'regtest', (state) => ({
      ...state,
      scanned: true,
      reservedReceiveIndexes: [27],
      usedReceiveIndexes: [28, 30],
    }))

    const current = await syncedAddresses(currentReceiveAddresses())
    expect(current.paymentIndex).toBe(29)
    const next = await syncedAddresses(newReceiveAddress())
    expect(next.paymentIndex).toBe(31)
    expect(next.paymentAddresses.find(({ index }) => index === 28)?.unavailable).toBe(true)
    expect(next.paymentAddresses.find(({ index }) => index === 30)?.unavailable).toBe(true)
  })

  it('stops at the last issuable index even when a payout reserves it', async () => {
    await syncActiveWallet()
    const wallet = await requireActiveWallet()
    await updateAccountState(wallet.id, 'regtest', (state) => ({
      ...state,
      reservedReceiveIndexes: [lastIssuableIndex],
    }))
    const preview = await currentReceiveAddresses({ listsPayments: false, issuePayment: false })
    expect(preview).toMatchObject({ payment: null, paymentIndex: lastIssuableIndex + 1 })
    await expect(newReceiveAddress()).rejects.toThrow('last Bitcoin receive address')
  })

  it('counts the twenty unused addresses from the last used one', async () => {
    chain.fund(await paymentAddress('receive', 5), 1_000n)
    await syncActiveWallet()

    for (let index = 7; index <= 25; index += 1) {
      expect(await receiveIndex((await syncedAddresses(newReceiveAddress())).payment)).toBe(index)
    }

    await expect(newReceiveAddress()).rejects.toThrow(unusedAddressesMessage)
    expect(await shownIndex()).toBe(25)
  })

  it('moves past observed payments even when the recovery window still depends on a confirmation', async () => {
    const twentieth = await paymentAddress('receive', 19)
    const pending = chain.fund(twentieth, 1_000n, { confirmed: false })
    chain.fund(await paymentAddress('receive', 39), 1_000n)

    await syncActiveWallet()
    const next = await paymentAddress('receive', 40)
    expect((await currentReceiveAddresses())?.payment).toBe(next)

    chain.drop(pending.split(':')[0] ?? '')
    await syncActiveWallet()
    expect((await currentReceiveAddresses())?.payment).toBe(next)
    expect((await activeAccountState()).usedReceiveIndexes).toContain(19)

    chain.fund(twentieth, 1_000n)
    await syncActiveWallet()
    expect((await currentReceiveAddresses())?.payment).toBe(next)
  })
})
