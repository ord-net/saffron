import {
  gapLimit,
  networks,
  parseAddress,
  receiveWindowFullMessage,
  unusedAddressesMessage,
  verifyBip322Simple,
} from '@saffron/core'
import { type MarketAccount, type ProviderUtxo, providerErrorCodes } from '@saffron/provider'
import { base64, hex } from '@scure/base'
import { p2tr, p2tr_ms, p2wpkh, SigHash, Transaction } from '@scure/btc-signer'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { approvalView, approve, rejectApproval } from '../src/background/provider/approvals'
import { connectedRecord } from '../src/background/provider/connections'
import { commitDestinations, recordPaidQuotes } from '../src/background/provider/market-account'
import { scanMoreActiveAddresses } from '../src/background/services/address-scan'
import { setOutpointLocked } from '../src/background/services/coin-control'
import { reserveLocalPayouts } from '../src/background/services/local-payouts'
import {
  rememberTransactionOutput,
  verifiedOutputsGeneration,
} from '../src/background/services/previous-transactions'
import { currentReceiveAddresses, newReceiveAddress } from '../src/background/services/receive'
import { walletLookupsFor } from '../src/background/services/recipient-wallets'
import { invalidateSync, syncActiveWallet } from '../src/background/services/sync'
import {
  addLedgerWallet,
  addMnemonicWallet,
  addPrivateKeyWallet,
  removeWallet,
  requireActiveWallet,
  selectWallet,
} from '../src/background/services/wallets'
import { loadWalletState, updateAccountState } from '../src/background/state/state-store'
import { esploraUrl, externalAddress, type FakeChain, fakeInscriptionId } from './fake-chain'
import {
  call,
  callWbip,
  connect,
  failureOf,
  origin,
  page,
  stopWatching,
  waitingRequest,
  watchApprovalWindows,
} from './provider-harness'
import {
  activeAccountState,
  mnemonic,
  ordinalsAddress,
  paymentAddress,
  restartServiceWorker,
  startWallet,
  syncedAddresses,
} from './service-setup'
import { ledgerOf } from './software-ledger'

let chain: FakeChain
beforeEach(async () => {
  chain = await startWallet()
  watchApprovalWindows()
})
afterEach(() => {
  stopWatching()
})

function challenge(
  address: string,
  domain = new URL(origin).host,
  title = 'ORD.NET wallet verification',
) {
  return {
    address,
    message: [
      title,
      `Domain: ${domain}`,
      `Address: ${address}`,
      `Nonce: ${'ab'.repeat(16)}`,
      'Issued At: 2026-01-01T00:00:00.000Z',
      'Expiration Time: 2026-01-01T00:10:00.000Z',
    ].join('\n'),
  }
}
const payouts = (count: number) =>
  call('getMarketDestinations', { purpose: 'payout', count }) as Promise<string[]>
const read = () => call('getMarketAccount', {}) as Promise<MarketAccount>

// The protected address at index 20, the first whose account read checks the chain.
async function protectAtIndex20() {
  const wallet = await requireActiveWallet()
  const address = await ordinalsAddress(20)

  chain.fund(await ordinalsAddress(0), 5_000n)
  chain.fund(address, 5_000n)
  await updateAccountState(wallet.id, 'regtest', (account) => ({
    ...account,
    usedOrdinalsIndexes: [0, 20],
    confirmedOrdinalsIndex: 20,
    chosenOrdinalsIndex: 20,
  }))
  await syncActiveWallet()

  return { wallet, address }
}

describe('market account', () => {
  it('refuses another host’s exact challenge before any native or WBIP approval', async () => {
    await connect()
    const address = await ordinalsAddress()
    const foreign = challenge(address, 'elsewhere.example')
    const otherPort = challenge(address, `${new URL(origin).host}:8443`, 'Wallet verification')
    for (const ask of [
      () => call('signMessage', { text: foreign.message, type: 'bip322-simple' }),
      () => call('multiSignMessage', { messages: [{ text: 'Hi' }, { text: otherPort.message }] }),
      () => callWbip('signMessage', otherPort),
      () => callWbip('signMultipleMessages', [challenge(address), foreign]),
    ]) {
      await expect(ask()).rejects.toMatchObject({ code: providerErrorCodes.invalidParams })
    }
  })

  it('signs this host’s challenge and ordinary text quoting another host’s challenge', async () => {
    await connect()
    const address = await ordinalsAddress()
    const messages = [
      challenge(address).message,
      `${challenge(address, 'elsewhere.example').message}\nExample only`,
    ].map((text) => ({ text, type: 'bip322-simple' }))
    const answer = call('multiSignMessage', { messages })
    const id = await waitingRequest(page.requests.length + 1)

    expect(await approvalView(id)).toMatchObject({ kind: 'sign-message', messages })
    await approve(id, { walletId: (await requireActiveWallet()).id })
    expect(await answer).toHaveLength(2)
  })

  it('keeps both proof keys stable when an ordinary receive rotates and signs both exact challenges in one approval', async () => {
    await connect()
    const first = await read()
    chain.fund(first.payment.address, 20_000n)
    await syncActiveWallet()
    expect((await currentReceiveAddresses())?.payment).not.toBe(first.payment.address)
    expect(await read()).toEqual(first)
    const pair = {
      ordinals: challenge(first.ordinals.address),
      payment: challenge(first.payment.address),
    }
    const answer = call('signMarketMessages', pair)
    const id = await waitingRequest(page.requests.length + 1)
    expect(await approvalView(id)).toMatchObject({
      kind: 'sign-message',
      messages: Object.entries(pair).map(([purpose, proof]) => ({
        text: proof.message,
        signer: { address: proof.address, purpose },
      })),
    })
    await approve(id, { walletId: (await requireActiveWallet()).id })
    const signatures = (await answer) as { ordinals: string; payment: string }
    for (const role of ['ordinals', 'payment'] as const) {
      const { address, message } = pair[role]
      expect(
        verifyBip322Simple({
          address,
          message,
          signature: signatures[role],
          network: networks.regtest,
        }),
      ).toBe(true)
    }
    for (const payment of [
      challenge(first.payment.address, 'elsewhere.example'),
      { ...pair.payment, message: pair.ordinals.message },
      { ...pair.payment, message: 'Hello' },
    ]) {
      await expect(call('signMarketMessages', { ...pair, payment })).rejects.toMatchObject({
        code: providerErrorCodes.invalidParams,
      })
    }
  })
  it('requires a connection and a recovery phrase', async () => {
    expect((await failureOf(read())).code).toBe(providerErrorCodes.unauthorized)
    await addPrivateKeyWallet({ name: 'Private', privateKey: '01'.repeat(32), scriptType: 'p2tr' })
    await connect()
    for (const method of [
      'getMarketAccount',
      'getMarketFundingUtxos',
      'signMarketMessages',
      'signMarketPackage',
    ] as const) {
      expect((await failureOf(call(method, {}))).code).toBe(providerErrorCodes.unsupported)
    }
    expect(page.requests).toHaveLength(1)
  })
  it('scans past rune-bearing coins and quotes the native SegWit key of each clean receive and change output', async () => {
    const page = (cursor: number, size: number) =>
      call('getMarketFundingUtxos', { cursor, size }) as Promise<{
        utxos: ProviderUtxo[]
        nextCursor: number | null
      }>
    expect((await failureOf(page(0, 100))).code).toBe(providerErrorCodes.unauthorized)
    await connect()
    const receive = await paymentAddress('receive', 1)
    const change = await paymentAddress('change', 1)
    const spendable = [receive, change, receive, change]
      .map((address) => chain.fund(address, 20_000n))
      .sort()
    const rune = spendable.shift() as string
    chain.runeOutpoints.add(rune)
    chain.fund(change, 100_000n, { confirmed: false })
    const locked = chain.fund(receive, 200_000n)
    const inscribed = chain.fund(change, 300_000n)
    chain.inscribe(inscribed, fakeInscriptionId('asset on payment address'))
    await syncActiveWallet()
    await setOutpointLocked(locked, true)
    expect(await page(0, 1)).toEqual({ utxos: [], nextCursor: 1 })
    const start = chain.requests.length
    const rest = await page(1, 100)
    expect(rest.nextCursor).toBeNull()
    expect(rest.utxos.map((coin) => `${coin.txid}:${coin.vout}`)).toEqual(spendable)
    expect(new Set(rest.utxos.map((coin) => coin.address))).toEqual(new Set([receive, change]))
    for (const coin of rest.utxos) {
      const key = p2wpkh(hex.decode(coin.pubkey), networks.regtest.addressFormat)
      expect(coin).toMatchObject({
        address: key.address,
        scriptPk: hex.encode(key.script),
        satoshis: 20_000,
      })
    }
    expect(chain.requests.slice(start).filter((url) => url.endsWith('/outputs'))).toHaveLength(1)
    chain.disableRuneIndex()
    const unchecked = await page(0, 100)
    expect(unchecked.utxos.map((coin) => `${coin.txid}:${coin.vout}`)).toEqual([rune, ...spendable])
    await expect(page(500, 100)).resolves.toEqual({ utxos: [], nextCursor: null })
  })
  it('previews the same unused addresses until one signing reserves them, then refuses a stale quote', async () => {
    await connect()
    const wallet = await connectedRecord(origin)
    const shown = await ordinalsAddress()
    const quotes = await payouts(2)
    expect(await payouts(2)).toEqual(quotes)
    expect(quotes).toEqual([await paymentAddress('receive', 0), await paymentAddress('receive', 1)])
    await commitDestinations(wallet, origin, shown, quotes, [])
    await expect(commitDestinations(wallet, origin, shown, quotes, [])).rejects.toThrow(
      'no longer fresh',
    )
    expect(await payouts(1)).toEqual([await paymentAddress('receive', 2)])
    const rest = await payouts(gapLimit - 2)
    await commitDestinations(wallet, origin, shown, rest, [])

    const pastGap = [await paymentAddress('receive', gapLimit)]

    expect(await call('getMarketDestinations', { purpose: 'change', count: 1 })).toEqual(pastGap)
    expect(await payouts(1)).toEqual(pastGap)
    // The change quote started a sync, which ends before the next test empties storage.
    await syncActiveWallet()
  })
  it('keeps site payments recoverable after signing a listing with isolated receive history', async () => {
    await connect()
    const seller = await read()
    const carrier = chain.fund(seller.ordinals.address, 777n)
    chain.inscribe(carrier, fakeInscriptionId('listed after recovery'))
    const anchor = chain.fund(externalAddress, 500n)
    chain.fund(await paymentAddress('receive', 28), 1_000n)
    await syncActiveWallet()
    await scanMoreActiveAddresses()

    const payment = await paymentAddress('receive', 0)
    expect(await call('getAddresses', {})).toContainEqual(
      expect.objectContaining({ address: payment }),
    )
    const [payout] = await payouts(1)
    await signPackage(listingPackage(seller, carrier, anchor, payout ?? '').request)
    chain.fund(payment, 5_000n)
    chain.fund(payout ?? '', 3_000n)
    await syncActiveWallet()

    expect(await call('getAddresses', {})).toContainEqual(
      expect.objectContaining({ address: await paymentAddress('receive', 2) }),
    )
    expect(payout).toBe(await paymentAddress('receive', 1))
    expect((await activeAccountState()).reservedReceiveIndexes).toEqual([1])
  })

  async function quoteAcrossPaidAddress() {
    await connect()
    const seller = await read()
    chain.fund(await paymentAddress('receive', 20), 1_000n)
    await syncActiveWallet()
    await scanMoreActiveAddresses()
    await commitDestinations(
      await connectedRecord(origin),
      origin,
      seller.ordinals.address,
      await payouts(19),
      [],
    )
    const quoted = await payouts(2)
    expect(quoted).toEqual([
      await paymentAddress('receive', 21),
      await paymentAddress('receive', 22),
    ])
    expect(await payouts(1)).toEqual([await paymentAddress('receive', 19)])
    const listing = (payout: string) => {
      const carrier = chain.fund(seller.ordinals.address, 777n)
      chain.inscribe(carrier, fakeInscriptionId(payout))
      const anchor = chain.fund(externalAddress, 500n)
      return listingPackage(seller, carrier, anchor, payout).request
    }
    return { quoted, listing }
  }

  it('signs each payout of a batch separately across an isolated paid address', async () => {
    const { quoted, listing } = await quoteAcrossPaidAddress()
    for (const payout of quoted) await signPackage(listing(payout))
    expect((await activeAccountState()).reservedReceiveIndexes.slice(-2)).toEqual([21, 22])
  })

  it.each([true, false])(
    'keeps an unused bridge after a payout confirms only if Receive offered it (opened: %s)',
    async (opened) => {
      const { quoted, listing } = await quoteAcrossPaidAddress()
      for (const payout of quoted) await signPackage(listing(payout))
      const bridge = { index: 19, address: await paymentAddress('receive', 19), used: false }

      await expect(call('getAddresses', {})).rejects.toThrow(receiveWindowFullMessage)
      await currentReceiveAddresses({ listsPayments: false, issuePayment: false })
      for (const wallet of await walletLookupsFor(await loadWalletState(), 'regtest')) {
        wallet.knownAddresses()
      }
      if (opened) expect((await currentReceiveAddresses())?.paymentAddresses).toContainEqual(bridge)

      chain.fund(await paymentAddress('receive', 0), 5_000n)
      await (await restartServiceWorker()).syncActiveWallet()
      const receive = await import('../src/background/services/receive')
      const rows = (await receive.currentReceiveAddresses())?.paymentAddresses ?? []
      expect(rows.filter(({ index }) => index === bridge.index)).toEqual(opened ? [bridge] : [])
    },
  )

  it('refuses a batch payout paid while its individual listing is open', async () => {
    const { quoted, listing } = await quoteAcrossPaidAddress()
    const [payout] = quoted
    if (!payout) throw new Error('Expected a payout address')
    const response = failureOf(call('signMarketPackage', listing(payout)))
    const id = await waitingRequest(page.requests.length + 1)
    expect(await approvalView(id)).toMatchObject({
      kind: 'market-package',
      payouts: [{ address: payout }],
    })

    chain.fund(payout, 5_000n)
    await expect(approve(id, { walletId: (await requireActiveWallet()).id })).rejects.toThrow(
      'must pay a fresh wallet address',
    )
    await rejectApproval(id)
    await response
    const state = await activeAccountState()
    expect(state.usedReceiveIndexes).toContain(21)
    expect(state.reservedReceiveIndexes).not.toContain(21)
  })

  it('keeps a payout batch contiguous when it would cross an isolated paid index', async () => {
    await connect()
    chain.fund(await paymentAddress('receive', 28), 1_000n)
    await syncActiveWallet()
    await scanMoreActiveAddresses()
    await currentReceiveAddresses()
    for (let index = 1; index <= 8; index++) await newReceiveAddress()
    const wallet = await connectedRecord(origin)
    const ordinals = await ordinalsAddress()
    expect(await payouts(1)).toEqual([await paymentAddress('receive', 9)])

    const batch = await payouts(gapLimit)
    expect(batch).toEqual(
      await Promise.all(
        Array.from({ length: gapLimit }, (_, i) => paymentAddress('receive', 29 + i)),
      ),
    )
    chain.fund(batch[0] ?? '', 5_000n)
    await recordPaidQuotes(wallet, await activeAccountState(), gapLimit)
    expect((await activeAccountState()).usedReceiveIndexes).toEqual([28, 29])
    await expect(commitDestinations(wallet, origin, ordinals, batch, [])).rejects.toThrow(
      'no longer fresh',
    )

    const fresh = await payouts(gapLimit)
    await commitDestinations(wallet, origin, ordinals, fresh, [])
    expect((await activeAccountState()).reservedReceiveIndexes).toEqual(
      Array.from({ length: gapLimit }, (_, i) => 30 + i),
    )
  })

  it('offers a recoverable payment in Receive when an older listing skipped the site window', async () => {
    await connect()
    chain.fund(await paymentAddress('receive', 28), 1_000n)
    await syncActiveWallet()
    await scanMoreActiveAddresses()
    const first = await paymentAddress('receive', 0)
    const payout = await paymentAddress('receive', 29)
    await call('getAddresses', {})
    await reserveLocalPayouts('regtest', [{ address: payout }], () => false, 'market-payout')
    const firstPayment = chain.fund(first, 5_000n)
    chain.fund(payout, 3_000n)
    await syncActiveWallet()
    await expect(call('getAddresses', {})).rejects.toThrow(receiveWindowFullMessage)

    const receive = await currentReceiveAddresses()
    const bridge = receive?.paymentAddresses.find(({ index }) => index === gapLimit)
    expect(bridge).toEqual({
      index: gapLimit,
      address: await paymentAddress('receive', gapLimit),
      used: false,
    })
    expect(receive?.paymentAddresses.some(({ index }) => index === 24)).toBe(false)
    expect(receive?.paymentAddresses.find(({ index }) => index === 29)?.unavailable).toBe('payout')
    expect(receive?.paymentAddresses.find(({ index }) => index === 28)?.unavailable).toBe(true)
    chain.drop(firstPayment.split(':')[0] ?? '')
    await syncActiveWallet()
    const afterReorg = await currentReceiveAddresses()
    expect(afterReorg?.paymentAddresses.find(({ index }) => index === gapLimit)).toEqual({
      ...bridge,
      unavailable: true,
    })
    chain.fund(first, 5_000n)
    await syncActiveWallet()
    expect((await currentReceiveAddresses())?.paymentAddresses).toContainEqual(bridge)
    chain.fund(bridge?.address ?? '', 1_000n)
    await syncActiveWallet()
    expect(await call('getAddresses', {})).toContainEqual(
      expect.objectContaining({ address: await paymentAddress('receive', 30) }),
    )
  })

  it('issues fresh local addresses after payments beyond unpaid market reservations', async () => {
    await connect()
    const reserved = await payouts(gapLimit)
    await commitDestinations(
      await connectedRecord(origin),
      origin,
      await ordinalsAddress(),
      reserved,
      [],
    )
    await syncActiveWallet()

    for (let index = gapLimit; index < 2 * gapLimit; index += 1) {
      const issued = await (index === gapLimit ? currentReceiveAddresses() : newReceiveAddress())
      const address = await paymentAddress('receive', index)
      expect(issued?.payment).toBe(address)
      chain.fund(address, 1_000n)
    }
    const firstOutside = 3 * gapLimit
    const disconnected = firstOutside + 1
    chain.fund(await paymentAddress('receive', disconnected), 1_000n)
    await syncActiveWallet()
    expect((await currentReceiveAddresses())?.paymentIndex).toBe(2 * gapLimit)
    expect((await scanMoreActiveAddresses()).found.receive).toEqual([disconnected])
    await expect(call('getAddresses', {})).rejects.toThrow(receiveWindowFullMessage)

    for (let index = 2 * gapLimit + 1; index < firstOutside; index += 1) {
      expect((await newReceiveAddress())?.paymentIndex).toBe(index)
    }
    await expect(newReceiveAddress()).rejects.toThrow(unusedAddressesMessage)
  })

  it('quotes payouts from the account as the last sync saved it, reading nothing from the chain', async () => {
    await connect()
    const first = await paymentAddress('receive', 0)
    chain.fund(first, 5_000n)
    invalidateSync()

    const before = chain.requests.length

    expect(await payouts(1)).toEqual([first])
    expect(chain.requests.slice(before)).toEqual([])

    await syncActiveWallet()

    expect(await payouts(1)).toEqual([await paymentAddress('receive', 1)])
  })
  it('quotes change from the account as the last sync saved it, and starts a sync it does not wait for', async () => {
    await connect()
    const first = await paymentAddress('receive', 0)
    chain.fund(first, 5_000n)
    invalidateSync()

    const tip = chain.hold('/blocks')

    expect(await call('getMarketDestinations', { purpose: 'change', count: 1 })).toEqual([first])

    await tip.held
    tip.release()
    await syncActiveWallet()

    expect(await payouts(1)).toEqual([await paymentAddress('receive', 1)])
  })
  it('quotes payouts without a chain read when the protected address is past the first twenty', async () => {
    await connect()
    await protectAtIndex20()
    const first = await paymentAddress('receive', 0)

    const before = chain.requests.length

    expect(await payouts(1)).toEqual([first])
    expect(chain.requests.slice(before)).toEqual([])
  })
})

const chainNetwork = networks.regtest
const scriptOf = (address: string) => parseAddress(address, chainNetwork).scriptPubKey
const encode = (transaction: Transaction) => base64.encode(transaction.toPSBT(0))
function input(point: string, script: Uint8Array, amount: bigint) {
  const [txid = '', vout] = point.split(':')
  return { txid, index: Number(vout), sequence: 0xfffffffd, witnessUtxo: { script, amount } }
}
// One listing of a 777 SAT carrier: its transfer, the seller's sale and the recovery.
function listingPackage(seller: MarketAccount, carrier: string, anchor: string, payout: string) {
  const anchorScript = scriptOf(externalAddress)
  const internal = hex.decode(seller.ordinals.publicKey).slice(1)
  const sellerOutput = p2tr(internal).tweakedPubkey
  const cosigner = hex.decode('79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798')
  const pass = p2tr(
    sellerOutput,
    { script: p2tr_ms(2, [sellerOutput, cosigner]).script },
    chainNetwork.addressFormat,
    true,
  )
  const transfer = new Transaction()
  transfer.addInput({
    ...input(carrier, scriptOf(seller.ordinals.address), 777n),
    tapInternalKey: internal,
  })
  transfer.addInput(input(anchor, anchorScript, 500n))
  transfer.addOutput({ script: pass.script, amount: 777n })
  transfer.addOutput({ script: anchorScript, amount: 470n })
  const passthrough = input(`${transfer.id}:0`, pass.script, 777n)
  const sale = new Transaction()
  sale.addInput({
    ...passthrough,
    tapLeafScript: pass.tapLeafScript ?? [],
    sighashType: SigHash.SINGLE_ANYONECANPAY,
  })
  sale.addOutput({ script: scriptOf(payout), amount: 10_777n })
  const recovery = new Transaction()
  recovery.addInput({
    ...passthrough,
    tapInternalKey: sellerOutput,
    tapMerkleRoot: pass.tapMerkleRoot,
    sighashType: SigHash.ALL_ANYONECANPAY,
  })
  recovery.addOutput({ script: scriptOf(seller.ordinals.address), amount: 777n })

  return {
    transfer,
    sale,
    request: {
      version: 1,
      kind: 'listing',
      parents: [],
      psbts: [transfer, sale, recovery].map(encode),
    },
  }
}
async function signPackage(request: unknown) {
  const answer = call('signMarketPackage', request)
  const id = await waitingRequest(page.requests.length + 1)
  const view = await approvalView(id)
  expect(view.kind, JSON.stringify(view)).toBe('market-package')
  await approve(id, { walletId: (await requireActiveWallet()).id })
  return {
    view,
    signed: ((await answer) as string[]).map((psbt) => Transaction.fromPSBT(base64.decode(psbt))),
  }
}

it('signs a reviewed listing and its purchase with a different recovery phrase, before the parent is published', async () => {
  await connect()
  const seller = await read()
  const carrier = chain.fund(seller.ordinals.address, 777n)
  chain.inscribe(carrier, fakeInscriptionId('market asset'))
  // The marketplace can collect signatures before its coinbase anchor matures for broadcast.
  const anchor = chain.fund(externalAddress, 500n, { coinbase: true })
  const anchorScript = scriptOf(externalAddress)

  // Twenty payouts reserved first put this listing's past the gap a seed restore scans.
  await commitDestinations(
    await connectedRecord(origin),
    origin,
    seller.ordinals.address,
    await payouts(gapLimit),
    [],
  )

  const [payout] = await payouts(1)

  expect(payout).toBe(await paymentAddress('receive', gapLimit))
  const {
    transfer,
    sale,
    request: listingRequest,
  } = listingPackage(seller, carrier, anchor, payout ?? '')
  const beforeRunes = failureOf(call('signMarketPackage', listingRequest))
  const pending = await waitingRequest(page.requests.length + 1)
  expect(await approvalView(pending)).toMatchObject({ kind: 'market-package', warnings: [] })
  chain.runeOutpoints.add(anchor)
  await expect(approve(pending, { walletId: (await requireActiveWallet()).id })).rejects.toThrow(
    'changed while this window was open',
  )
  expect(await approvalView(pending)).toMatchObject({ warnings: [expect.stringContaining(anchor)] })
  await rejectApproval(pending)
  expect(await beforeRunes).toMatchObject({ code: providerErrorCodes.userRejected })
  expect(await payouts(1)).toEqual([payout])
  chain.disableRuneIndex()
  const listed = await signPackage(listingRequest)
  const { id: sellerId, name: sellerName } = await requireActiveWallet()
  const sellerWallet = { id: sellerId, name: sellerName }
  expect(listed.view).toMatchObject({
    warnings: [expect.stringContaining('rune balances are unknown')],
    payouts: [{ address: payout, value: '10777' }],
    walletsPastRestoreWindow: [],
  })
  expect(await activeAccountState()).not.toHaveProperty('listings')
  expect(listed.signed[1]?.getInput(0).tapScriptSig).toHaveLength(1)
  expect(listed.signed[2]?.getInput(0).tapKeySig).toBeDefined()

  const [royaltyAddress] = await payouts(1)
  expect(royaltyAddress).toBe(await paymentAddress('receive', gapLimit + 1))
  // A restore now reaches the signed payout at 20, but misses the royalty at 21.
  chain.fund(await paymentAddress('receive', 0), 5_000n)
  await syncActiveWallet()

  const ledger = await addLedgerWallet({
    name: 'Nano',
    network: 'regtest',
    keys: (await ledgerOf()).keys,
  })
  await updateAccountState(ledger.id, 'regtest', (account) => ({
    ...account,
    issuedReceiveIndex: gapLimit - 1,
  }))
  const ledgerRoyalty = await paymentAddress('receive', gapLimit)

  const restoredSeed = { name: 'Royalty recipient', mnemonic, passphrase: 'test royalty' }
  const recipient = await addMnemonicWallet(restoredSeed)
  const recoveredRoyalty = await paymentAddress('receive', 28)
  chain.spend(chain.fund(recoveredRoyalty, 1_000n))
  await syncActiveWallet()
  expect((await scanMoreActiveAddresses()).found.receive).toEqual([28])

  await addMnemonicWallet({ name: 'Buyer', mnemonic, passphrase: 'test buyer' })
  await connect()
  const buyer = await read()
  const funding = chain.fund(buyer.payment.address, 100_000n, { coinbase: true })
  const protectedFunding = chain.fund(buyer.ordinals.address, 2_000n)
  const fundingInscription = fakeInscriptionId('buyer funding')
  chain.inscribe(protectedFunding, fundingInscription)
  // A restore of the buyer reaches both royalty indexes.
  chain.fund(await paymentAddress('receive', 1), 5_000n)
  chain.runeOutpoints.add(funding)
  const pendingFunding = chain.fund(buyer.payment.address, 1_000n, { confirmed: false })
  const purchaseAnchor = chain.fund(externalAddress, 330n, { confirmed: false })
  await syncActiveWallet()
  const [change] = (await call('getMarketDestinations', {
    purpose: 'change',
    count: 1,
  })) as string[]
  const settle = new Transaction()
  settle.addInput(input(`${transfer.id}:1`, anchorScript, 470n))
  settle.addInput(input(purchaseAnchor, anchorScript, 330n))
  settle.addInput(sale.getInput(0))
  settle.addInput(input(funding, scriptOf(buyer.payment.address), 100_000n))
  settle.addInput(input(protectedFunding, scriptOf(buyer.ordinals.address), 2_000n))
  settle.addInput(input(pendingFunding, scriptOf(buyer.payment.address), 1_000n))
  settle.addOutput({ script: anchorScript, amount: 800n })
  settle.addOutput({ script: scriptOf(buyer.ordinals.address), amount: 777n })
  settle.addOutput(sale.getOutput(0))
  settle.addOutput({ script: scriptOf(royaltyAddress ?? ''), amount: 100n })
  settle.addOutput({ script: scriptOf(ledgerRoyalty), amount: 100n })
  settle.addOutput({ script: scriptOf(recoveredRoyalty), amount: 100n })
  settle.addOutput({ script: scriptOf(await paymentAddress('change', 0)), amount: 100n })
  settle.addOutput({ script: scriptOf(change ?? ''), amount: 100n })
  const changeValue = settle.fee - 1_000n
  settle.addOutput({ script: scriptOf(change ?? ''), amount: changeValue })
  const purchaseRequest = {
    version: 1,
    kind: 'purchase',
    expectedSpendSats: Number(103_000n - changeValue),
    psbts: [encode(settle)],
    parents: [hex.encode(transfer.unsignedTx)],
  }
  const purchased = await signPackage(purchaseRequest)
  expect(purchased.view).toMatchObject({
    assets: [{ sellingWallet: expect.any(String) }],
    leaving: purchaseRequest.expectedSpendSats.toString(),
    warnings: expect.arrayContaining([
      expect.stringContaining('coinbase maturity'),
      expect.stringContaining(`Input ${purchaseAnchor} is unconfirmed`),
      expect.stringContaining(`Input ${pendingFunding} is unconfirmed`),
      expect.stringContaining('rune balances are unknown'),
      expect.stringContaining(fundingInscription),
    ]),
    walletsPastRestoreWindow: [
      sellerWallet,
      { id: ledger.id, name: ledger.name },
      { id: recipient.id, name: recipient.name },
    ],
  })
  expect(
    purchased.view.kind === 'market-package' && purchased.view.outputs.map(({ own }) => own),
  ).toEqual([null, 'ordinals', null, null, null, null, 'receive', 'receive', 'change'])
  expect(purchased.signed[0]?.getInput(3).partialSig).toHaveLength(1)
  expect(purchased.signed[0]?.getInput(3).finalScriptWitness).toBeUndefined()
  expect(purchased.signed[0]?.getInput(4).tapKeySig).toBeDefined()
  expect(purchased.signed[0]?.getInput(5).partialSig).toHaveLength(1)
  expect(await call('getMarketDestinations', { purpose: 'change', count: 1 })).not.toContain(change)
  await selectWallet(ledger.id)
  expect((await activeAccountState()).reservedReceiveIndexes).toEqual([gapLimit])

  // Paying a recovered address must leave the next deposit within reach of the recovery phrase.
  await selectWallet(recipient.id)
  expect((await activeAccountState()).reservedReceiveIndexes).toEqual([])
  const receive = await syncedAddresses(currentReceiveAddresses())
  const firstAddress = await paymentAddress('receive', 0)
  expect(receive.payment).toBe(firstAddress)
  chain.fund(firstAddress, 50_000n)
  expect((await syncActiveWallet()).snapshot.balances.total).toBe('50000')
  await removeWallet(recipient.id)
  await addMnemonicWallet(restoredSeed)
  expect((await syncActiveWallet()).snapshot.balances.total).toBe('50000')
  await selectWallet(sellerId)
  expect(await payouts(1)).toEqual([await paymentAddress('receive', gapLimit + 2)])

  // A checkout quoted in the buyer's account was reopened with the seller's account selected.
  const before = chain.requests.length
  const stale = failureOf(call('signMarketPackage', purchaseRequest))
  const requestId = await waitingRequest(page.requests.length + 1)
  const refusal = await approvalView(requestId)
  expect(chain.requests.slice(before).some((url) => url.includes(funding.slice(0, 64)))).toBe(false)
  expect(refusal).toMatchObject({ kind: 'refused', problem: expect.stringMatching(/funding/i) })
  await rejectApproval(requestId)
  expect(await stale).toMatchObject({ code: providerErrorCodes.invalidParams })
})

it('refuses a listing that pays a quoted address a payment reached, before or after its window opens, and quotes past it', async () => {
  await connect()
  const seller = await read()
  const carrier = chain.fund(seller.ordinals.address, 777n)
  chain.inscribe(carrier, fakeInscriptionId('stale quote asset'))
  const anchor = chain.fund(externalAddress, 500n)
  await syncActiveWallet()

  const [paid] = await payouts(1)
  if (!paid) throw new Error('Expected a payout address')

  chain.fund(paid, 5_000n)

  const refused = failureOf(
    call('signMarketPackage', listingPackage(seller, carrier, anchor, paid).request),
  )
  const early = await waitingRequest(page.requests.length + 1)

  expect(await approvalView(early)).toMatchObject({
    kind: 'refused',
    problem: expect.stringContaining('must pay a fresh wallet address'),
  })
  await rejectApproval(early)
  await refused

  const [payout] = await payouts(1)

  expect(payout).toBe(await paymentAddress('receive', 1))

  const answer = failureOf(
    call('signMarketPackage', listingPackage(seller, carrier, anchor, payout ?? '').request),
  )
  const late = await waitingRequest(page.requests.length + 1)

  expect(await approvalView(late)).toMatchObject({
    kind: 'market-package',
    payouts: [{ address: payout }],
  })
  chain.fund(payout ?? '', 5_000n)
  await expect(approve(late, { walletId: (await requireActiveWallet()).id })).rejects.toThrow(
    'must pay a fresh wallet address',
  )
  await rejectApproval(late)
  await answer
  expect(await payouts(1)).toEqual([await paymentAddress('receive', 2)])
})

it('avoids full tx JSON and skips confirmed root hex downloads and duplicate protected-window checks on listing approval', async () => {
  await connect()
  const { wallet, address: confirmed20 } = await protectAtIndex20()

  const seller = await read()
  expect(seller.ordinals.address).toBe(confirmed20)

  const scriptOf = (address: string) => parseAddress(address, networks.regtest).scriptPubKey
  const input = (outpoint: string, script: Uint8Array, amount: bigint) => {
    const [txid = '', vout = '0'] = outpoint.split(':')
    return { txid, index: Number(vout), witnessUtxo: { script, amount } }
  }
  const encode = (tx: Transaction) => base64.encode(tx.toPSBT())

  const internal = hex.decode(seller.ordinals.publicKey).slice(1)
  const sellerOutput = p2tr(internal).tweakedPubkey
  const cosigner = hex.decode('79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798')
  const anchorScript = scriptOf(externalAddress)
  const pass = p2tr(
    sellerOutput,
    { script: p2tr_ms(2, [sellerOutput, cosigner]).script },
    networks.regtest.addressFormat,
    true,
  )
  const asset = chain.fund(seller.ordinals.address, 777n)
  const anchor = chain.fund(externalAddress, 500n)
  chain.inscribe(asset, fakeInscriptionId('fast listing'))
  await syncActiveWallet()

  const [payout] = await payouts(1)
  if (!payout) throw new Error('Expected a payout address')

  const transfer = new Transaction()
  transfer.addInput({
    ...input(asset, scriptOf(seller.ordinals.address), 777n),
    tapInternalKey: internal,
  })
  transfer.addInput(input(anchor, anchorScript, 500n))
  transfer.addOutput({ script: pass.script, amount: 777n })
  transfer.addOutput({ script: anchorScript, amount: 470n })

  const passthrough = input(`${transfer.id}:0`, pass.script, 777n)
  const sale = new Transaction()
  sale.addInput({
    ...passthrough,
    tapLeafScript: pass.tapLeafScript ?? [],
    sighashType: SigHash.SINGLE_ANYONECANPAY,
  })
  sale.addOutput({ script: scriptOf(payout), amount: 10_777n })

  const recovery = new Transaction()
  recovery.addInput({
    ...passthrough,
    tapInternalKey: sellerOutput,
    tapMerkleRoot: pass.tapMerkleRoot,
    sighashType: SigHash.ALL_ANYONECANPAY,
  })
  recovery.addOutput({ script: scriptOf(seller.ordinals.address), amount: 777n })

  const listingRequest = {
    version: 1,
    kind: 'listing',
    parents: [],
    psbts: [transfer, sale, recovery].map(encode),
  }

  const [assetTxid = ''] = asset.split(':')
  const [anchorTxid = ''] = anchor.split(':')

  const beforeView = chain.requests.length
  const answer = call('signMarketPackage', listingRequest)
  const pending = await waitingRequest(page.requests.length + 1)
  const view = await approvalView(pending)
  const viewRequests = chain.requests.slice(beforeView)

  expect(view).toMatchObject({ kind: 'market-package', operation: 'listing' })
  expect(viewRequests).toContain(`${esploraUrl}tx/${assetTxid}/status`)
  expect(viewRequests).toContain(`${esploraUrl}tx/${assetTxid}/hex`)
  expect(viewRequests).toContain(`${esploraUrl}tx/${anchorTxid}/status`)
  expect(viewRequests).toContain(`${esploraUrl}tx/${anchorTxid}/hex`)
  expect(viewRequests).not.toContain(`${esploraUrl}tx/${assetTxid}`)
  expect(viewRequests).not.toContain(`${esploraUrl}tx/${anchorTxid}`)

  const beforeApprove = chain.requests.length
  await approve(pending, { walletId: wallet.id })
  const signed = (await answer) as string[]
  const approveRequests = chain.requests.slice(beforeApprove)

  expect(signed).toHaveLength(3)
  // Approve rechecks /status, /txs/outspends, and ord, but skips re-downloading confirmed /hex.
  expect(approveRequests).toContain(`${esploraUrl}tx/${assetTxid}/status`)
  expect(approveRequests).toContain(`${esploraUrl}tx/${anchorTxid}/status`)
  expect(approveRequests).not.toContain(`${esploraUrl}tx/${assetTxid}/hex`)
  expect(approveRequests).not.toContain(`${esploraUrl}tx/${anchorTxid}/hex`)
  // Only reviewForMarket runs refreshProtectedWindow; commitDestinations reuses its addresses.
  expect(
    approveRequests.filter((url) => url === `${esploraUrl}address/${confirmed20}`),
  ).toHaveLength(1)
})

it('warns of a coinbase carrier still maturing, reading its root whole when a read kept it without asking', async () => {
  await connect()
  const seller = await read()
  const carrier = chain.fund(seller.ordinals.address, 777n, { coinbase: true })
  const anchor = chain.fund(externalAddress, 500n)
  chain.inscribe(carrier, fakeInscriptionId('maturing carrier'))
  await syncActiveWallet()

  // A read that kept the carrier's output without decoding its transaction whole.
  rememberTransactionOutput(
    carrier,
    { amount: 777n, scriptPubKey: hex.encode(scriptOf(seller.ordinals.address)) },
    verifiedOutputsGeneration(),
  )

  const [payout] = await payouts(1)
  const [carrierTxid = ''] = carrier.split(':')
  const before = chain.requests.length
  const { view } = await signPackage(listingPackage(seller, carrier, anchor, payout ?? '').request)

  expect(view).toMatchObject({
    warnings: expect.arrayContaining([expect.stringContaining('coinbase maturity')]),
  })
  // The window reads the root whole, and its approval reuses what that read found.
  expect(
    chain.requests.slice(before).filter((url) => url === `${esploraUrl}tx/${carrierTxid}/hex`),
  ).toHaveLength(1)
})

it('reviews a listing against a sync until one has scanned the account for the addresses it used', async () => {
  await connect()
  const seller = await read()
  const carrier = chain.fund(seller.ordinals.address, 777n)
  const anchor = chain.fund(externalAddress, 500n)
  chain.inscribe(carrier, fakeInscriptionId('unscanned listing'))
  await syncActiveWallet()
  const wallet = await requireActiveWallet()

  await updateAccountState(wallet.id, 'regtest', (account) => ({ ...account, scanned: false }))
  invalidateSync()

  const [payout] = await payouts(1)
  const before = chain.requests.length
  const { signed } = await signPackage(
    listingPackage(seller, carrier, anchor, payout ?? '').request,
  )
  const synced = chain.requests
    .slice(before)
    .filter((url) => url === `${esploraUrl}address/${seller.ordinals.address}`)

  expect(signed).toHaveLength(3)
  expect(synced.length).toBeGreaterThan(0)
})

it("reviews consecutive listings against their roots and quoted payouts, reading no other of the wallet's histories", async () => {
  await connect()
  const seller = await read()
  const receive = await paymentAddress('receive', 0)
  chain.fund(receive, 40_000n)

  const firstCarrier = chain.fund(seller.ordinals.address, 777n)
  const firstAnchor = chain.fund(externalAddress, 500n)
  chain.inscribe(firstCarrier, fakeInscriptionId('consecutive listing 1'))
  await syncActiveWallet()

  // Minted after the last sync, so the window asks ord for its name once and approval reuses it.
  const secondCarrier = chain.fund(seller.ordinals.address, 777n)
  const secondAnchor = chain.fund(externalAddress, 500n)
  const secondInscription = fakeInscriptionId('consecutive listing 2')
  chain.inscribe(secondCarrier, secondInscription)

  const [firstPayout] = await payouts(1)
  await signPackage(listingPackage(seller, firstCarrier, firstAnchor, firstPayout ?? '').request)

  // The first listing dropped the sync, as its transfer can go out at once. The second needs none.
  const before = chain.requests.length
  const beforeAsked = chain.askedInscriptions.length
  const [secondPayout] = await payouts(1)
  const second = await signPackage(
    listingPackage(seller, secondCarrier, secondAnchor, secondPayout ?? '').request,
  )
  const requests = chain.requests.slice(before)

  expect(second.signed).toHaveLength(3)
  expect(second.view).toMatchObject({
    assets: [{ outpoint: secondCarrier, inscriptions: [{ id: secondInscription }] }],
  })
  expect(requests.filter((url) => url.includes(`address/${receive}`))).toEqual([])
  const histories = requests.filter((url) => /address(es)?\//.test(url) && url.includes('/txs'))

  // The window and its approval each ask in one read whether a payment reached a quoted payout.
  expect(histories).toHaveLength(2)
  expect(histories.every((url) => url.startsWith(`${esploraUrl}addresses/txs`))).toBe(true)
  expect(chain.askedInscriptions.slice(beforeAsked)).toEqual([secondInscription])
})
