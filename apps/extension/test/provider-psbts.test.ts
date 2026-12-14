import { requestConcurrency, statsConcurrency } from '@saffron/chain'
import * as core from '@saffron/core'
import {
  gapLimit,
  maximumInscriptionsPerCoin,
  mayHaveGoneOutMessage,
  networks,
  outpointOf,
  parseAddress,
  parsePrivateKey,
  type WalletUtxo,
} from '@saffron/core'
import { providerErrorCodes } from '@saffron/provider'
import { base64, hex } from '@scure/base'
import { p2pkh, p2sh, p2wpkh, Script, SigHash, Transaction } from '@scure/btc-signer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import { approvalView, approve, rejectApproval } from '../src/background/provider/approvals'
import { lockedMessage } from '../src/background/provider/connections'
import { providerHandlers } from '../src/background/provider/provider-handlers'
import {
  maximumPsbtInputs,
  maximumSighashTypes,
  maximumToSignInputs,
} from '../src/background/provider/psbt-params'
import { chainFailure } from '../src/background/provider/site-failures'
import { pausedSiteMessage } from '../src/background/provider/site-pauses'
import { siteProblemOf } from '../src/background/provider/site-problems'
import { withFundingReads } from '../src/background/services/chain-clients'
import { setOutpointLocked } from '../src/background/services/coin-control'
import { readListingCoins, readMarketListingCoins } from '../src/background/services/listing-coins'
import { localPayouts } from '../src/background/services/local-payouts'
import * as miniscriptAddressService from '../src/background/services/miniscript-addresses'
import { recordPendingSpends } from '../src/background/services/pending-spends'
import {
  cachedTransactionOutputs,
  prepareSiteCoinPreviousTransactions,
} from '../src/background/services/previous-transactions'
import * as psbtSigning from '../src/background/services/psbt-signing'
import {
  readingSharedParentsOnce,
  readPreviousOutputs,
  reviewSitePsbts,
} from '../src/background/services/psbt-signing'
import { checkActivityFirst, spentMeanwhileMessage } from '../src/background/services/send'
import { lock, unlock } from '../src/background/services/session'
import { siteWindow } from '../src/background/services/site-window'
import { invalidateSync, recentSyncResult, syncActiveWallet } from '../src/background/services/sync'
import { addPrivateKeyWallet, requireActiveWallet } from '../src/background/services/wallets'
import { loadWalletState, updateAccountState } from '../src/background/state/state-store'
import { sessionKeys } from '../src/shared/storage-keys'
import { maximumSyncAgeMilliseconds } from '../src/shared/sync-age'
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
  ordinalsAddress,
  paymentAddress,
  startWallet,
  vaultPassword,
} from './service-setup'

let chain: FakeChain

const listingSighash = SigHash.SINGLE_ANYONECANPAY
const network = networks.regtest

async function coin(outpoint: string): Promise<WalletUtxo> {
  invalidateSync()

  const found = (await syncActiveWallet()).utxos.find((utxo) => outpointOf(utxo) === outpoint)

  if (!found) throw new Error(`${outpoint} isn't the wallet's`)

  return found
}

function inputOf(
  utxo: { txid: string; vout: number; value: bigint; scriptPubKey: string },
  fields = {},
) {
  return {
    txid: utxo.txid,
    index: utxo.vout,
    witnessUtxo: { script: hex.decode(utxo.scriptPubKey), amount: utxo.value },
    ...fields,
  }
}

function pay(transaction: Transaction, address: string, value: bigint): void {
  transaction.addOutput({ script: parseAddress(address, network).scriptPubKey, amount: value })
}

function psbtHex(build: (transaction: Transaction) => void): string {
  const transaction = new Transaction({ allowUnknownOutputs: true })

  build(transaction)

  return hex.encode(transaction.toPSBT())
}

// Asks, shows the window and approves it, as the user would.
async function approved(method: 'signPsbt' | 'signPsbts' | 'pushTx' | 'pushPsbt', params: unknown) {
  const answer = call(method, params)
  const requestId = await waitingRequest(page.requests.length + 1)
  const view = await approvalView(requestId)

  if (view.kind !== 'refused')
    await approve(requestId, { walletId: (await requireActiveWallet()).id })
  else await rejectApproval(requestId)

  return { view, answer: await answer.catch((error: unknown) => error) }
}

// Saffron locks while the next read of the chain is under way.
function lockDuringNextRead(): void {
  const answerRequest = chain.fetch.getMockImplementation()

  if (!answerRequest) throw new Error('The fake chain answers every request')

  chain.fetch.mockImplementationOnce(async (url, init) => {
    await lock()

    return answerRequest(url, init)
  })
}

function completedTxid(psbt: unknown): string {
  return Transaction.fromRaw(Transaction.fromPSBT(hex.decode(psbt as string)).extract()).id
}

async function foreignTransactionHex(recipient = externalAddress): Promise<string> {
  const [txid = ''] = chain.fund(recipient, 5_000n).split(':')

  return (await fetch(`${esploraUrl}tx/${txid}/hex`)).text()
}

async function refusal(method: 'signPsbt' | 'signPsbts' | 'pushPsbt', params: unknown) {
  const { view, answer } = await approved(method, params)

  return { view, failure: await failureOf(Promise.reject(answer)) }
}

beforeEach(async () => {
  chain = await startWallet()
  watchApprovalWindows()
  await connect()
})

afterEach(stopWatching)

it('looks up a batch of PSBTs without scanning unrelated coins for each one', async () => {
  const address = await ordinalsAddress()
  chain.payIn(
    Array.from({ length: 5 }, () => ({ address, value: 10_000n })),
    true,
  )
  invalidateSync()
  const { utxos } = await syncActiveWallet()
  const other = utxos.at(-1)
  if (!other) throw new Error('Expected coins')
  const txid = vi.fn(() => other.txid)
  utxos[utxos.length - 1] = {
    ...other,
    get txid() {
      return txid()
    },
  }
  const requests = utxos.slice(0, 4).map((coin) => {
    const transaction = new Transaction()
    transaction.addInput(inputOf(coin, { sighashType: listingSighash }))
    pay(transaction, externalAddress, 50_000n)
    return { psbt: transaction.toPSBT(), toSign: null, finalize: false }
  })

  const reviews = await reviewSitePsbts(await requireActiveWallet(), 'regtest', requests)
  expect(reviews.map(({ site }) => site.signing[0]?.coin)).toEqual(utxos.slice(0, 4))
  expect(txid.mock.calls.length).toBeLessThan(requests.length)
})

it('skips a cold standard receive window when only Taproot outputs were paid', async () => {
  const state = await loadWalletState()
  const target = await ordinalsAddress()
  const derive = vi.spyOn(core, 'paymentAddress')
  try {
    expect(await localPayouts(state, 'regtest', [{ address: target }], 'reserve')).toEqual([])
    expect(derive.mock.calls.length).toBeLessThanOrEqual(1)
  } finally {
    derive.mockRestore()
  }
})

it.each(['native', 'wrapped'])(
  'signs a lot settlement with %s buyer funding and its payout child',
  async (type) => {
    const seller = await ordinalsAddress()
    const payout = await paymentAddress('receive', 0)
    const sellerPoint = chain.fund(seller, 1_300n)
    const inscription = fakeInscriptionId('lot member')
    chain.inscribe(sellerPoint, inscription)
    const member = await coin(sellerPoint)
    const secondMember = await coin(chain.fund(seller, 2_100n))
    const buyer = parsePrivateKey('2'.padStart(64, '0'))
    const native = p2wpkh(buyer.publicKey, network.addressFormat)
    const payment = type === 'wrapped' ? p2sh(native, network.addressFormat) : native
    const [txid = ''] = chain.fund(payment.address, 50_000n).split(':')
    const parent = new Transaction()
    parent.addInput(inputOf(member))
    parent.addInput(inputOf(secondMember))
    parent.addInput({
      txid,
      index: 0,
      witnessUtxo: { script: payment.script, amount: 50_000n },
      ...(type === 'wrapped' ? { redeemScript: native.script } : {}),
    })
    pay(parent, externalAddress, member.value)
    pay(parent, externalAddress, secondMember.value)
    pay(parent, payout, 48_500n)
    pay(parent, native.address, 1_000n)
    // The marketplace keeps the buyer's authorization until the seller returns both PSBTs.
    const authorized = parent.clone()
    authorized.signIdx(buyer.privateKey, 2)
    authorized.finalizeIdx(2)
    const child = new Transaction()
    child.addInput({
      txid: authorized.id,
      index: 2,
      witnessUtxo: {
        amount: 48_500n,
        script: parseAddress(payout, network).scriptPubKey,
      },
    })
    child.addInput({
      txid: authorized.id,
      index: 3,
      witnessUtxo: { amount: 1_000n, script: native.script },
    })
    pay(child, payout, 48_500n)
    const { view, answer } = await approved('signPsbts', {
      psbts: [parent, child].map((tx) => hex.encode(tx.toPSBT())),
      options: [
        {
          autoFinalized: false,
          toSignInputs: [0, 1].map((index) => ({ index, address: seller })),
        },
        { autoFinalized: false, toSignInputs: [{ index: 0, address: payout }] },
      ],
    })
    expect(view).toMatchObject({
      kind: 'sign-psbt',
      psbts: [
        {
          fee: '500',
          leavingInscriptions: [{ inscriptions: [{ id: inscription }] }],
        },
        {
          fee: '1000',
          batchInputSources: [{ psbt: 1, outputs: 2 }],
          inputs: [
            { outpoint: `${authorized.id}:2`, signs: true, value: '48500', inscriptionCount: 0 },
            {
              outpoint: `${authorized.id}:3`,
              signs: false,
              own: false,
              value: '1000',
              inscriptionCount: 0,
            },
          ],
        },
      ],
    })
    const [signedParent, signedChild] = (answer as string[]).map((p) =>
      Transaction.fromPSBT(hex.decode(p)),
    )
    if (!signedParent || !signedChild) throw new Error('Expected both signed PSBTs')
    expect(signedParent.getInput(2).partialSig).toBeUndefined()
    signedParent.signIdx(buyer.privateKey, 2)
    signedParent.finalize()
    expect(signedChild.getInput(0).nonWitnessUtxo).toBeUndefined()
    signedChild.signIdx(buyer.privateKey, 1)
    signedChild.finalize()
    expect(signedChild.getInput(0)).toMatchObject({
      txid: hex.decode(signedParent.id),
      index: 2,
    })
  },
)

it('signs the payout child when a mixed parent includes a whole-transaction signature', async () => {
  const address = await paymentAddress('receive', 0)
  const parent = new Transaction()
  parent.addInput(inputOf(await coin(chain.fund(address, 4_000n)), { sighashType: listingSighash }))
  parent.addInput(inputOf(await coin(chain.fund(address, 5_000n))))
  pay(parent, address, 8_000n)
  const child = new Transaction()
  child.addInput({ txid: parent.id, index: 0 })
  pay(child, externalAddress, 7_500n)

  const { view, answer } = await approved('signPsbts', {
    psbts: [parent, child].map((tx) => hex.encode(tx.toPSBT())),
  })
  expect(view).toMatchObject({
    kind: 'sign-psbt',
    psbts: [
      {
        commitment: 'partial',
        fee: '1000',
        ownNotices: expect.arrayContaining([expect.stringContaining('SINGLE|ANYONECANPAY')]),
      },
      { commitment: 'whole', fee: '500', batchInputSources: [{ psbt: 1, outputs: 1 }] },
    ],
  })
  const [, signedChild] = answer as [string, string]
  expect(Transaction.fromPSBT(hex.decode(signedChild)).isFinal).toBe(true)
})

it('signs a batch whose lock time a block reaches while its window is open', async () => {
  const address = await paymentAddress('receive', 0)
  const parent = new Transaction()
  parent.addInput(inputOf(await coin(chain.fund(address, 5_000n))))
  pay(parent, address, 4_500n)
  const lockTime = chain.tipHeight() + 1
  const child = new Transaction({ lockTime })
  child.addInput({ txid: parent.id, index: 0, sequence: 0xfffffffd })
  pay(child, externalAddress, 4_000n)
  const answer = call('signPsbts', { psbts: [parent, child].map((tx) => hex.encode(tx.toPSBT())) })
  const requestId = await waitingRequest(page.requests.length + 1)

  expect(await approvalView(requestId)).toMatchObject({
    psbts: [
      {},
      {
        batchInputSources: [{ psbt: 1, outputs: 1 }],
        ownNotices: expect.arrayContaining([
          `This transaction can confirm only after block ${lockTime}.`,
        ]),
      },
    ],
  })

  chain.mine()
  await approve(requestId, { walletId: (await requireActiveWallet()).id })

  const [, signedChild] = (await answer) as [string, string]
  expect(Transaction.fromPSBT(hex.decode(signedChild)).isFinal).toBe(true)
})

it('traces a carrier through a co-signer output and a later wallet spend', async () => {
  const address = await paymentAddress('receive', 0)
  const carrier = chain.fund(address, 10_000n)
  const walletId = fakeInscriptionId('wallet carrier')
  chain.inscribe(carrier, walletId)
  const foreign = chain.fund(externalAddress, 1_000n)
  const count = maximumInscriptionsPerCoin + 1
  for (let i = 0; i < maximumInscriptionsPerCoin; i++) {
    chain.inscribe(foreign, fakeInscriptionId(`co-signer carrier ${i}`))
  }
  const first = await coin(carrier)
  const combined = first.value + 1_000n
  const second = await coin(chain.fund(address, 13_000n))
  const [foreignTxid = ''] = foreign.split(':')
  const [txid = ''] = chain.fund(externalAddress, 40_000n).split(':')
  const parent = new Transaction()
  parent.addInput({ txid: foreignTxid, index: 0 })
  parent.addInput(inputOf(first))
  parent.addInput({ txid, index: 0 })
  pay(parent, externalAddress, combined)
  pay(parent, address, 20_000n)
  pay(parent, externalAddress, 19_000n)
  const child = new Transaction()
  child.addInput({ txid: parent.id, index: 0, nonWitnessUtxo: parent.unsignedTx })
  child.addInput(inputOf(second))
  pay(child, address, combined)
  pay(child, externalAddress, 12_500n)
  const grandchild = new Transaction()
  grandchild.addInput({ txid: child.id, index: 0 })
  grandchild.addInput(inputOf(await coin(chain.fund(address, 500n))))
  pay(grandchild, externalAddress, combined)

  const { view } = await approved('signPsbts', {
    psbts: [parent, child, grandchild].map((tx) => hex.encode(tx.toPSBT())),
  })
  expect(view).toMatchObject({
    kind: 'sign-psbt',
    psbts: [
      { leaving: '-10000', sharesInput: false },
      {
        leaving: '2000',
        sharesInput: false,
        batchInputSources: [{ psbt: 1, outputs: 1 }],
        outputs: [{ inscriptionCount: count }, {}],
      },
      {
        batchInputSources: [{ psbt: 2, outputs: 1 }],
        leavingInscriptions: [
          {
            input: 0,
            inscriptionCount: count,
            inscriptions: expect.arrayContaining([expect.objectContaining({ id: walletId })]),
          },
        ],
      },
    ],
  })
})

it('withholds signatures if ord identifies an inscription after the window opens', async () => {
  const point = chain.fund(await paymentAddress('receive', 0), 10_000n, { confirmed: false })
  chain.inscribe(point, fakeInscriptionId('indexed during approval'))
  const pending = await coin(point)
  const psbt = psbtHex((transaction) => {
    transaction.addInput(inputOf(pending))
    transaction.addOutput({ script: Script.encode(['RETURN']), amount: 10_000n })
  })
  const answer = failureOf(call('signPsbt', { psbt }))
  const id = await waitingRequest(page.requests.length + 1)
  expect(await approvalView(id)).toMatchObject({
    kind: 'sign-psbt',
    psbts: [{ ownNotices: expect.arrayContaining([expect.stringMatching(/pending/i)]) }],
  })

  chain.mine()
  await expect(approve(id, { walletId: (await requireActiveWallet()).id })).rejects.toThrow(
    /changed.*ask the site again/i,
  )
  await rejectApproval(id)
  expect(await answer).toMatchObject({ code: providerErrorCodes.userRejected })
  expect((await approved('signPsbt', { psbt })).view).toMatchObject({
    psbts: [
      { ownNotices: expect.arrayContaining([expect.stringMatching(/output with no address/)]) },
    ],
  })
})

it('warns before broadcasting when ord identifies an inscription after signing', async () => {
  const payment = await paymentAddress('receive', 0)
  const sentPoint = chain.fund(payment, 50_000n, { confirmed: false })
  const sentId = fakeInscriptionId('identified at the recipient')
  chain.inscribe(sentPoint, sentId)
  const first = await coin(sentPoint)
  const change = await paymentAddress('change', 0)
  const ownPoint = chain.fund(await ordinalsAddress(), 5_000n, { confirmed: false })
  const ownId = fakeInscriptionId('moved to change')
  chain.inscribe(ownPoint, ownId)
  const own = await coin(ownPoint)
  const point = chain.fund(payment, 10_000n, { confirmed: false })
  const lostIds = Array.from({ length: maximumInscriptionsPerCoin + 1 }, (_, i) =>
    fakeInscriptionId(`indexed before push ${i}`),
  )
  for (const id of lostIds) chain.inscribe(point, id)
  const pending = await coin(point)
  const psbt = psbtHex((transaction) => {
    transaction.addInput(inputOf(first))
    transaction.addInput(inputOf(own))
    transaction.addInput(inputOf(pending))
    pay(transaction, externalAddress, first.value)
    pay(transaction, change, own.value)
  })
  const signed = await approved('signPsbt', { psbt })
  expect(signed.view).toMatchObject({
    psbts: [{ ownNotices: expect.arrayContaining([expect.stringMatching(/pending/i)]) }],
  })

  await recentSyncResult(0)
  chain.mine()
  const pushed = await approved('pushPsbt', { psbt: signed.answer })
  expect(pushed.view).toMatchObject({
    kind: 'broadcast',
    inscriptionWarnings: [],
    inscriptionTransfers: [
      {
        input: 2,
        address: null,
        message: "Input 2's inscriptions would be lost to the fee",
        inscriptions: lostIds
          .slice(0, maximumInscriptionsPerCoin)
          .map((id, i) => ({ id, number: i + 2 })),
        inscriptionCount: lostIds.length,
      },
      {
        input: 0,
        address: externalAddress,
        message: 'Your inscription on input 0 goes to someone else',
        inscriptions: [{ id: sentId, number: 0 }],
        inscriptionCount: 1,
      },
      {
        input: 1,
        address: change,
        inscriptions: [{ id: ownId, number: 1 }],
        inscriptionCount: 1,
        message:
          'Your inscription on input 1 goes to one of your payment addresses, where it can go out with a payment',
      },
    ],
  })
  expect(pushed.answer).toBe(completedTxid(signed.answer))
})

it('refreshes an inscription’s broadcast destination when a missing earlier parent appears', async () => {
  const funding = chain.fund(externalAddress, 2_000n)
  const parent = chain.payInMempool(funding, externalAddress)
  chain.drop(parent)
  const point = chain.fund(await ordinalsAddress(), 10_000n)
  const id = fakeInscriptionId('unknown destination')
  chain.inscribe(point, id)
  const transaction = new Transaction()
  transaction.addInput({ txid: parent, index: 0 })
  transaction.addInput(inputOf(await coin(point)))
  pay(transaction, externalAddress, 10_000n)

  const params = { options: { rawtx: hex.encode(transaction.unsignedTx) } }
  const answer = failureOf(call('pushTx', params))
  const requestId = await waitingRequest(page.requests.length + 1)
  expect(await approvalView(requestId)).toMatchObject({
    kind: 'broadcast',
    fee: null,
    inscriptionTransfers: [
      {
        input: 1,
        address: null,
        message: expect.stringContaining("couldn't trace"),
        inscriptions: [{ id, number: 0 }],
        inscriptionCount: 1,
      },
    ],
  })
  chain.payInMempool(funding, externalAddress)
  chain.mine()
  await expect(approve(requestId, { walletId: (await requireActiveWallet()).id })).rejects.toThrow(
    /changed.*ask the site again/i,
  )
  expect(chain.requests).not.toContain(`${esploraUrl}tx`)
  await rejectApproval(requestId)
  await answer
  expect((await approved('pushTx', params)).view).toMatchObject({
    fee: { amount: '1000' },
    inscriptionTransfers: [{ input: 1, message: expect.stringContaining('lost to the fee') }],
  })
})

describe('signing a listing', () => {
  it('shows the current inscription and price on every signing and reserves the payout', async () => {
    const outpoint = chain.fund(await ordinalsAddress(), 10_000n)
    const inscription = fakeInscriptionId('listed')

    chain.inscribe(outpoint, inscription)

    const inscribed = await coin(outpoint)
    const price = await paymentAddress('receive', 0)
    const buyerOutput = await paymentAddress('receive', 1)
    const listing = psbtHex((transaction) => {
      transaction.addInput(inputOf(inscribed, { sighashType: listingSighash }))
      pay(transaction, price, 50_000n)
      pay(transaction, buyerOutput, 1_000n)
    })
    const { view, answer } = await approved('signPsbt', { psbt: listing })

    expect(view).toMatchObject({
      kind: 'sign-psbt',
      psbts: [
        {
          commitment: 'listing',
          listings: [
            {
              outpoint,
              value: '10000',
              inscriptions: [{ id: inscription, number: 0 }],
              inscriptionCount: 1,
              payment: { address: price, value: '50000', own: 'receive' },
            },
          ],
        },
      ],
    })

    const signed = Transaction.fromPSBT(hex.decode(answer as string))

    expect(signed.getInput(0).finalScriptWitness?.[0]?.at(-1)).toBe(listingSighash)
    const account = await activeAccountState()
    expect(account.reservedReceiveIndexes).toEqual([0])
    expect(account).not.toHaveProperty('listings')

    const again = await approved('signPsbt', { psbt: listing, options: { autoFinalized: false } })

    expect(again.view).toEqual(view)
    expect(
      Transaction.fromPSBT(hex.decode(again.answer as string)).getInput(0).tapKeySig,
    ).toBeDefined()
  })

  it('rechecks a previously signed wallet inscription before approving an ANYONECANPAY payment', async () => {
    const payment = await paymentAddress('receive', 0)
    const point = chain.fund(await ordinalsAddress(), 10_000n, { confirmed: false })
    const inscription = fakeInscriptionId('earlier listing')
    chain.inscribe(point, inscription)
    const listed = await coin(point)
    const funding = await coin(chain.fund(payment, 50_000n))
    const listing = psbtHex((transaction) => {
      transaction.addInput(inputOf(listed, { sighashType: listingSighash }))
      pay(transaction, payment, 45_000n)
    })
    const sale = await approved('signPsbt', { psbt: listing })
    const signedListing = Transaction.fromPSBT(hex.decode(sale.answer as string))
    expect(signedListing.getInput(0).finalScriptWitness?.[0]?.at(-1)).toBe(listingSighash)
    const proposed = psbtHex((transaction) => {
      transaction.addInput(inputOf(funding, { sighashType: SigHash.ALL_ANYONECANPAY }))
      pay(transaction, payment, 5_000n)
      transaction.addOutput(signedListing.getOutput(0))
      pay(transaction, externalAddress, 10_000n)
      transaction.addInput(signedListing.getInput(0))
    })
    const request = { psbt: proposed, options: { toSignInputs: [{ index: 0 }] } }
    const pending = failureOf(call('signPsbt', request))
    const id = await waitingRequest(page.requests.length + 1)
    expect(await approvalView(id)).toMatchObject({
      kind: 'sign-psbt',
      psbts: [{ inputs: [{ signs: true }, { own: true, signs: false, inscriptions: null }] }],
    })
    chain.mine()
    await expect(approve(id, { walletId: (await requireActiveWallet()).id })).rejects.toThrow(
      /changed.*ask the site again/i,
    )
    await rejectApproval(id)
    expect(await pending).toMatchObject({ code: providerErrorCodes.userRejected })

    chain.fetch.mockClear()
    const { view, answer } = await approved('signPsbt', request)
    const named = [{ id: inscription, number: 0 }]
    expect(view).toMatchObject({
      kind: 'sign-psbt',
      psbts: [
        {
          commitment: 'partial',
          inputs: [{ signs: true }, { own: true, signs: false, inscriptions: [inscription] }],
          outputs: [{}, {}, { address: externalAddress, inscriptions: named }],
          leavingInscriptions: [
            { input: 1, proposedOutput: 2, inscriptions: named, inscriptionCount: 1 },
          ],
        },
      ],
    })
    const signed = Transaction.fromPSBT(hex.decode(answer as string))
    expect(signed.getInput(0).finalScriptWitness?.[0]?.at(-1)).toBe(SigHash.ALL_ANYONECANPAY)
    expect(signed.getInput(1).finalScriptWitness).toEqual(
      signedListing.getInput(0).finalScriptWitness,
    )
    expect(chain.fetch.mock.calls.map(([url]) => String(url))).not.toContain(
      `${esploraUrl}tx/${listed.txid}/hex`,
    )
  })

  it('signs a listing of an inscription on a later protected address', async () => {
    const outpoint = chain.fund(await ordinalsAddress(3), 10_000n)

    chain.inscribe(outpoint, fakeInscriptionId('later'))

    const inscribed = await coin(outpoint)
    const price = await paymentAddress('receive', 0)
    const listing = psbtHex((transaction) => {
      transaction.addInput(inputOf(inscribed, { sighashType: listingSighash }))
      pay(transaction, price, 50_000n)
    })
    const { view, answer } = await approved('signPsbt', { psbt: listing })

    expect(inscribed.spend).toMatchObject({ kind: 'key', path: "m/86'/1'/0'/0/3" })
    expect(view).toMatchObject({ kind: 'sign-psbt', psbts: [{ listings: [{ outpoint }] }] })
    expect(
      Transaction.fromPSBT(hex.decode(answer as string)).getInput(0).finalScriptWitness,
    ).toBeDefined()
  })

  it('keeps the coin read and recognizes the next payout after a listing reserves an address', async () => {
    const outpoint = chain.fund(await ordinalsAddress(), 10_000n)

    chain.inscribe(outpoint, fakeInscriptionId('listed'))

    const inscribed = await coin(outpoint)
    const listingFor = (payout: string) =>
      psbtHex((transaction) => {
        transaction.addInput(inputOf(inscribed, { sighashType: listingSighash }))
        pay(transaction, payout, 50_000n)
      })

    await approved('signPsbt', { psbt: listingFor(await paymentAddress('receive', gapLimit - 1)) })

    const reads = chain.fetch.mock.calls.length

    await recentSyncResult(maximumSyncAgeMilliseconds)

    expect(chain.fetch.mock.calls.length).toBe(reads)

    const next = await paymentAddress('receive', gapLimit)
    expect(await call('getMarketDestinations', { purpose: 'payout', count: 1 })).toEqual([next])
    const { view } = await approved('signPsbt', { psbt: listingFor(next) })
    expect(view).toMatchObject({
      psbts: [{ listings: [{ payment: { address: next, own: 'receive' } }] }],
    })
    const broadcast = await approved('pushTx', {
      options: { rawtx: await foreignTransactionHex(next) },
    })
    expect(broadcast.view).toMatchObject({
      kind: 'broadcast',
      outputs: [{ address: next, own: 'receive' }],
    })
  })

  it.each(['grandparent', 'two parents'])(
    'refuses a child when its required transactions spend the same input twice (%s)',
    async (relation) => {
      const address = await paymentAddress('receive', 0)
      const funding = await coin(chain.fund(address, 10_000n))
      const parent = new Transaction()
      parent.addInput(inputOf(funding))
      pay(parent, address, 9_000n)
      const parentOutput = { txid: parent.id, index: 0 }
      const twoParents = relation === 'two parents'
      const middle = new Transaction()
      middle.addInput(twoParents ? inputOf(funding) : parentOutput)
      pay(middle, address, 8_000n)
      const dependent = new Transaction()
      dependent.addInput({ txid: middle.id, index: 0 })
      dependent.addInput(twoParents ? parentOutput : inputOf(funding))
      pay(dependent, externalAddress, 16_000n)

      const { view } = await refusal('signPsbts', {
        psbts: [parent, middle, dependent].map((tx) => hex.encode(tx.toPSBT())),
      })
      expect(view).toMatchObject({
        kind: 'refused',
        problem: `PSBT 3 cannot settle because PSBTs 1 and ${twoParents ? 2 : 3} spend the same input.`,
      })
    },
  )

  it('identifies direct conflicts when a payment shares inputs with two separate pairs', async () => {
    const outpoint = chain.fund(await ordinalsAddress(), 10_000n)

    chain.inscribe(outpoint, fakeInscriptionId('listed'))

    const inscribed = await coin(outpoint)
    const listingFor = (price: bigint) =>
      psbtHex((transaction) => {
        transaction.addInput(inputOf(inscribed, { sighashType: listingSighash }))
        pay(transaction, externalAddress, price)
      })
    const funding = await coin(chain.fund(await paymentAddress('receive', 0), 50_000n))
    const payment = psbtHex((transaction) => {
      transaction.addInput(inputOf(inscribed))
      transaction.addInput(inputOf(funding))
      pay(transaction, externalAddress, 50_000n)
    })
    const spendFunding = (amount: bigint) =>
      psbtHex((transaction) => {
        transaction.addInput(inputOf(funding))
        pay(transaction, externalAddress, amount)
      })
    const { view, answer } = await approved('signPsbts', {
      psbts: [
        listingFor(50_000n),
        listingFor(600n),
        spendFunding(49_000n),
        spendFunding(48_000n),
        payment,
      ],
      options: [{}, {}, {}, {}, { toSignInputs: [{ index: 1 }] }],
    })

    expect(view).toMatchObject({
      kind: 'sign-psbt',
      psbts: ['2, 5', '1, 5', '4, 5', '3, 5', '1, 2, 3, 4'].map((peers) => ({
        sharesInput: true,
        ownNotices: expect.arrayContaining([
          expect.stringContaining(`Conflicts with PSBTs ${peers}.`),
        ]),
      })),
    })
    expect(answer).toHaveLength(5)
  })
})

describe('signing a whole transaction', () => {
  it('decodes a funding transaction once for two previous outputs', async () => {
    const txid = chain.payIn(
      [
        { address: externalAddress, value: 2_000n },
        { address: externalAddress, value: 3_000n },
      ],
      true,
    )
    // Start counting after the fake Esplora has computed its transaction metadata.
    const raw = chain.hold(`/tx/${txid}/hex`)
    const reading = psbtSigning.readPreviousOutputs([`${txid}:1`, `${txid}:0`], 'regtest')
    await raw.held
    const decode = vi.spyOn(Transaction, 'fromRaw')
    raw.release()
    try {
      const coins = await reading
      expect(coins.get(`${txid}:0`)?.value).toBe(2_000n)
      expect(coins.get(`${txid}:1`)?.value).toBe(3_000n)
      expect(decode).toHaveBeenCalledTimes(1)
    } finally {
      decode.mockRestore()
    }
    const missing = 'ff'.repeat(32)
    chain.fetch.mockClear()
    const values = await psbtSigning.readPreviousValues(
      [`${txid}:1`, `${missing}:0`, `${txid}:2`, `${txid}:0`],
      'regtest',
    )
    expect(values).toEqual(
      new Map([
        [`${txid}:1`, 3_000n],
        [`${txid}:0`, 2_000n],
      ]),
    )
    expect(chain.fetch.mock.calls.map(([url]) => String(url)).sort()).toEqual(
      [`${esploraUrl}tx/${txid}/hex`, `${esploraUrl}tx/${missing}/hex`].sort(),
    )
  })

  it('reads the other inputs’ coins, shows where their inscriptions land, and signs its own', async () => {
    const payment = await paymentAddress('receive', 0)
    const bumps = [chain.fund(payment, 600n), chain.fund(payment, 600n)]
    const funding = chain.fund(payment, 100_000n)
    const sellerCoin = chain.fund(externalAddress, 10_000n)
    const inscription = fakeInscriptionId('bought')

    chain.inscribe(sellerCoin, inscription)

    const [first, second, fundingCoin] = await Promise.all([...bumps, funding].map(coin))
    const [sellerTxid = '', sellerVout = '0'] = sellerCoin.split(':')
    const sellerScript = hex.encode(parseAddress(externalAddress, network).scriptPubKey)
    const ordinals = await ordinalsAddress()
    const buy = psbtHex((transaction) => {
      transaction.addInput(inputOf(first as WalletUtxo))
      transaction.addInput(inputOf(second as WalletUtxo))
      transaction.addInput(
        inputOf(
          {
            txid: sellerTxid,
            vout: Number(sellerVout),
            value: 10_000n,
            scriptPubKey: sellerScript,
          },
          { sighashType: listingSighash },
        ),
      )
      transaction.addInput(inputOf(fundingCoin as WalletUtxo))
      pay(transaction, payment, 1_200n)
      pay(transaction, ordinals, 10_000n)
      pay(transaction, externalAddress, 50_000n)
      pay(transaction, payment, 49_000n)
    })
    const { view, answer } = await approved('signPsbt', { psbt: base64.encode(hex.decode(buy)) })

    expect(view).toMatchObject({
      kind: 'sign-psbt',
      psbts: [
        {
          commitment: 'whole',
          fee: '1000',
          outputs: [
            { own: 'receive' },
            // The site chose what the wallet buys, so ord is asked for its number too.
            {
              own: 'ordinals',
              inscriptions: [{ id: inscription, number: 0 }],
              inscriptionCount: 1,
            },
            { own: null },
            { own: 'receive' },
          ],
        },
      ],
    })

    const signed = Transaction.fromPSBT(base64.decode(answer as string))

    expect([0, 1, 3].map((index) => Boolean(signed.getInput(index).finalScriptWitness))).toEqual([
      true,
      true,
      true,
    ])
    expect(signed.getInput(2).finalScriptWitness).toBeUndefined()
  })

  // ord makes a new inscription the child of one its transaction spends, and an input Saffron
  // doesn't sign can carry it, so the wallet's inscription could get children while it stays put.
  it('warns of an inscription of the wallet’s that stays in it beside an input it doesn’t sign, and names it', async () => {
    const ordinals = await ordinalsAddress()
    const parentOutpoint = chain.fund(ordinals, 10_000n)
    const parent = fakeInscriptionId('parent')

    chain.inscribe(parentOutpoint, parent)

    const parentCoin = await coin(parentOutpoint)
    const [otherTxid = '', otherVout = '0'] = chain.fund(externalAddress, 5_000n).split(':')
    const psbt = psbtHex((transaction) => {
      transaction.addInput(inputOf(parentCoin))
      transaction.addInput(
        inputOf({
          txid: otherTxid,
          vout: Number(otherVout),
          value: 5_000n,
          scriptPubKey: hex.encode(parseAddress(externalAddress, network).scriptPubKey),
        }),
      )
      pay(transaction, ordinals, 10_000n)
    })
    const { view } = await approved('signPsbt', { psbt })

    expect(view).toMatchObject({
      kind: 'sign-psbt',
      psbts: [
        {
          commitment: 'whole',
          leaving: '0',
          leavingInscriptions: [],
          possibleParents: [
            { input: 0, inscriptions: [{ id: parent, number: 0 }], inscriptionCount: 1 },
          ],
          ownNotices: [
            "Your inscription on input 0 can get child inscriptions from the inputs you don't sign",
          ],
        },
      ],
    })
  })

  // A wallet with lanes protects a coin by its address alone, so at a payment address the next
  // payment can spend it, and Send has the user check that address before moving one there.
  it('warns of an inscription of the wallet’s that goes to its own payment address, and names it', async () => {
    const ordinals = await ordinalsAddress()
    const payment = await paymentAddress('receive', 0)
    const inscribedOutpoint = chain.fund(ordinals, 10_000n)
    const moved = fakeInscriptionId('moved')

    chain.inscribe(inscribedOutpoint, moved)

    const funding = await coin(chain.fund(payment, 100_000n))
    const inscribedCoin = await coin(inscribedOutpoint)
    const psbt = psbtHex((transaction) => {
      transaction.addInput(inputOf(inscribedCoin))
      transaction.addInput(inputOf(funding))
      pay(transaction, payment, 109_500n)
    })
    const { view } = await approved('signPsbt', { psbt })

    expect(view).toMatchObject({
      kind: 'sign-psbt',
      psbts: [
        {
          commitment: 'whole',
          leaving: '500',
          leavingInscriptions: [],
          unprotectedInscriptions: [
            { input: 0, inscriptions: [{ id: moved, number: 0 }], inscriptionCount: 1 },
          ],
          ownNotices: [
            'Your inscription on input 0 goes to one of your payment addresses, where it can go out with a payment',
          ],
        },
      ],
    })
  })

  it('refuses to sign a coin another send spent while the window was open', async () => {
    const payment = await paymentAddress('receive', 0)
    const funding = await coin(chain.fund(payment, 100_000n))
    const psbt = psbtHex((transaction) => {
      transaction.addInput(inputOf(funding))
      pay(transaction, externalAddress, 90_000n)
    })
    const answer = call('signPsbt', { psbt: base64.encode(hex.decode(psbt)) })
    const requestId = await waitingRequest(page.requests.length + 1)

    expect((await approvalView(requestId)).kind).toBe('sign-psbt')

    const wallet = await requireActiveWallet()

    await recordPendingSpends({ walletId: wallet.id, network: 'regtest' }, 'other', [
      outpointOf(funding),
    ])
    await expect(approve(requestId, { walletId: wallet.id })).rejects.toThrow(
      `${spentMeanwhileMessage} ${siteWindow.again}`,
    )
    await rejectApproval(requestId)
    await answer.catch(() => undefined)
  })

  it('shows the final network fee before broadcasting a high-fee payment to this wallet', async () => {
    const owner = await paymentAddress('receive', 0)
    const funding = await coin(chain.fund(owner, 1_000_000n))
    const psbt = psbtHex((transaction) => {
      transaction.addInput(inputOf(funding))
      pay(transaction, owner, 1_000n)
    })
    const signed = await approved('signPsbt', { psbt })
    expect(signed.view).toMatchObject({
      psbts: [{ ownNotices: expect.arrayContaining([expect.stringContaining('fee rate')]) }],
    })
    const final = Transaction.fromPSBT(hex.decode(signed.answer as string))
    const pushed = await approved('pushPsbt', { psbt: signed.answer })
    expect(pushed.view).toMatchObject({
      kind: 'broadcast',
      fee: { amount: '999000', rate: 999_000 / final.vsize },
    })
    expect(pushed.answer).toBe(final.id)
  })

  it('reviews a separate push of a transaction it just signed and one from elsewhere', async () => {
    const funding = await coin(chain.fund(await paymentAddress('receive', 0), 50_000n))
    const payout = await paymentAddress('receive', 1)
    const spend = psbtHex((transaction) => {
      transaction.addInput(inputOf(funding))
      pay(transaction, payout, 49_000n)
    })
    const { answer } = await approved('signPsbt', { psbt: spend })
    expect((await activeAccountState()).reservedReceiveIndexes).toEqual([1])
    const signed = await approved('pushPsbt', { psbt: answer })
    expect(signed.view).toMatchObject({
      kind: 'broadcast',
      txid: completedTxid(answer),
      spendsOwn: true,
    })
    expect(signed.answer).toBe(completedTxid(answer))

    const foreign = chain.fund(externalAddress, 5_000n)
    const [txid = ''] = foreign.split(':')
    const { view, answer: pushed } = await approved('pushTx', {
      options: { rawtx: await (await fetch(`${esploraUrl}tx/${txid}/hex`)).text() },
    })

    expect(view).toMatchObject({ kind: 'broadcast', txid, spendsOwn: false, fee: null })
    expect(pushed).toBe(txid)
  })

  it('reserves the local receive address and tells the site an unanswered push may have gone out', async () => {
    const { privateKey, publicKey } = parsePrivateKey('2'.padStart(64, '0'))
    const { address, script } = p2wpkh(publicKey, network.addressFormat)
    const [txid = ''] = chain.fund(address, 50_000n).split(':')
    const spend = new Transaction()
    spend.addInput({ txid, index: 0, witnessUtxo: { script, amount: 50_000n } })
    pay(spend, await paymentAddress('receive', 1), 49_000n)
    spend.sign(privateKey)
    spend.finalize()
    chain.replyToBroadcast(() => {
      throw new TypeError('Failed to fetch')
    })

    const pushed = failureOf(call('pushPsbt', { psbt: hex.encode(spend.toPSBT()) }))
    const requestId = await waitingRequest(page.requests.length + 1)
    expect(await approvalView(requestId)).toMatchObject({ kind: 'broadcast', spendsOwn: false })
    expect((await activeAccountState()).reservedReceiveIndexes).toEqual([])
    const walletId = (await requireActiveWallet()).id
    const message = `${mayHaveGoneOutMessage} ${checkActivityFirst}`
    await expect(approve(requestId, { walletId })).rejects.toThrow(message)
    await rejectApproval(requestId)
    expect(await pushed).toEqual({ code: providerErrorCodes.broadcastUnknown, message })
    expect((await activeAccountState()).reservedReceiveIndexes).toEqual([1])
  })

  it('signs what the latest view showed, even when an older load finishes after it', async () => {
    const first = await coin(chain.fund(await paymentAddress('receive', 0), 50_000n))
    const second = await coin(chain.fund(await paymentAddress('receive', 0), 40_000n))
    const [foreignTxid = '', foreignVout = '0'] = chain.fund(externalAddress, 5_000n).split(':')
    const psbt = psbtHex((transaction) => {
      transaction.addInput(inputOf(first))
      transaction.addInput(inputOf(second))
      transaction.addInput({
        txid: foreignTxid,
        index: Number(foreignVout),
        witnessUtxo: {
          script: parseAddress(externalAddress, network).scriptPubKey,
          amount: 5_000n,
        },
      })
      pay(transaction, externalAddress, 90_000n)
    })

    const answerRequest = chain.fetch.getMockImplementation()
    if (!answerRequest) throw new Error('The fake chain answers every request')
    const held = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    chain.fetch.mockImplementation(async (url, init) => {
      if (String(url).endsWith(`tx/${foreignTxid}/hex`)) {
        chain.fetch.mockImplementation(answerRequest)
        held.resolve()
        await release.promise
        return new Response('Not found', { status: 404 })
      }
      return answerRequest(url, init)
    })

    const answer = call('signPsbt', { psbt })
    const requestId = await waitingRequest(page.requests.length + 1)
    const older = approvalView(requestId).catch(() => undefined)

    await held.promise

    const latest = approvalView(requestId)

    await expect(
      approve(requestId, { walletId: (await requireActiveWallet()).id }),
    ).rejects.toThrow('Saffron is still loading this request')
    // Long enough for the latest load to finish first, were it not waiting for the older one.
    await Promise.race([latest, new Promise((resolve) => setTimeout(resolve, 500))])

    release.resolve()
    await older

    expect(await older).toMatchObject({ kind: 'refused' })

    const view = await latest

    expect(view.kind === 'sign-psbt' && view.psbts[0]?.inputs.map(({ signs }) => signs)).toEqual([
      true,
      true,
      false,
    ])

    await approve(requestId, { walletId: (await requireActiveWallet()).id })

    const signed = Transaction.fromPSBT(hex.decode((await answer) as string))

    expect([0, 1, 2].map((index) => Boolean(signed.getInput(index).finalScriptWitness))).toEqual([
      true,
      true,
      false,
    ])
  })

  it('warns about an unsigned wallet input and signs only the requested coin', async () => {
    const payment = await paymentAddress('receive', 0)
    const [first, second] = await Promise.all(
      [chain.fund(payment, 50_000n), chain.fund(payment, 40_000n)].map(coin),
    )
    const psbt = psbtHex((transaction) => {
      transaction.addInput(inputOf(first as WalletUtxo))
      transaction.addInput(inputOf(second as WalletUtxo))
      pay(transaction, externalAddress, 89_000n)
    })
    const { view, answer } = await approved('signPsbt', {
      psbt,
      options: { toSignInputs: [{ index: 0 }] },
    })

    expect(view).toMatchObject({
      kind: 'sign-psbt',
      psbts: [
        {
          inputs: [
            { own: true, signs: true },
            { own: true, signs: false },
          ],
          ownNotices: expect.arrayContaining([expect.stringContaining('Input 1')]),
          leaving: '90000',
        },
      ],
    })
    const signed = Transaction.fromPSBT(hex.decode(answer as string))
    expect(signed.getInput(0).finalScriptWitness).toBeDefined()
    expect(signed.getInput(1).finalScriptWitness).toBeUndefined()
  })

  // A listing commits only to its coin and the output at its index. Once a mempool spend takes the
  // coin out of the read, a site could ask for a whole signature that has the wallet pay its own
  // listing's price while the coin goes to the site.
  it('recognizes a previously signed wallet input outside the current read and rechecks it on approval', async () => {
    const payment = await paymentAddress('receive', 0)
    const change = await paymentAddress('change', 0)
    const listedOutpoint = chain.fund(await ordinalsAddress(), 10_000n)

    chain.inscribe(listedOutpoint, fakeInscriptionId('listed'))

    const [funding, listed] = await Promise.all(
      [chain.fund(payment, 100_000n), listedOutpoint].map(coin),
    )
    const listing = psbtHex((transaction) => {
      transaction.addInput(inputOf(listed as WalletUtxo, { sighashType: listingSighash }))
      pay(transaction, payment, 50_000n)
    })
    const signedListing = Transaction.fromPSBT(
      hex.decode((await approved('signPsbt', { psbt: listing })).answer as string),
    )
    const { finalScriptWitness, ...listedInput } = signedListing.getInput(0)
    const [otherTxid = '', otherVout = '0'] = chain.fund(externalAddress, 5_000n).split(':')

    chain.spendInMempool(listedOutpoint)
    invalidateSync()

    const reuse = psbtHex((transaction) => {
      transaction.addInput(inputOf(funding as WalletUtxo))
      transaction.addInput(listedInput)
      transaction.addInput(
        inputOf({
          txid: otherTxid,
          vout: Number(otherVout),
          value: 5_000n,
          scriptPubKey: hex.encode(parseAddress(externalAddress, network).scriptPubKey),
        }),
      )
      pay(transaction, change, 49_500n)
      transaction.addOutput(signedListing.getOutput(0))
      pay(transaction, externalAddress, 11_000n)
      if (finalScriptWitness) transaction.updateInput(1, { finalScriptWitness }, true)
    })
    const answer = call('signPsbt', { psbt: reuse })
    const requestId = await waitingRequest(page.requests.length + 1)
    expect(await approvalView(requestId)).toMatchObject({
      kind: 'sign-psbt',
      psbts: [
        {
          inputs: [
            { own: true, signs: true },
            { own: true, signs: false },
            { own: false, signs: false },
          ],
          ownNotices: expect.arrayContaining([expect.stringContaining('Input 1')]),
        },
      ],
    })

    const wallet = await requireActiveWallet()
    await recordPendingSpends({ walletId: wallet.id, network: 'regtest' }, 'cancellation', [
      listedOutpoint,
    ])
    await expect(approve(requestId, { walletId: wallet.id })).rejects.toThrow(spentMeanwhileMessage)
    await rejectApproval(requestId)
    await answer.catch(() => undefined)
  })

  it('reads afresh after signing, so the next send skips a coin the site broadcast elsewhere', async () => {
    const funding = await coin(chain.fund(await paymentAddress('receive', 0), 50_000n))
    const spend = psbtHex((transaction) => {
      transaction.addInput(inputOf(funding))
      pay(transaction, externalAddress, 49_000n)
    })

    await approved('signPsbt', { psbt: spend })
    chain.spendInMempool(outpointOf(funding))

    const sync = await recentSyncResult(maximumSyncAgeMilliseconds)

    expect(sync.utxos.map(outpointOf)).not.toContain(outpointOf(funding))
  })

  it('refuses, even after a lock, a transaction spending a coin another one spent, but not itself again', async () => {
    const funding = await coin(chain.fund(await paymentAddress('receive', 0), 50_000n))
    const spending = (value: bigint) =>
      psbtHex((transaction) => {
        transaction.addInput(inputOf(funding))
        pay(transaction, externalAddress, value)
      })
    const first = (await approved('signPsbt', { psbt: spending(49_000n) })).answer
    const second = (await approved('signPsbt', { psbt: spending(48_000n) })).answer
    const txid = (await approved('pushPsbt', { psbt: first })).answer as string

    chain.applyBroadcast(txid)
    expect((await approved('pushPsbt', { psbt: first })).answer).toBe(txid)

    await lock()
    await unlock(vaultPassword)

    const originalFetch = globalThis.fetch
    let previousReadStarted = () => {}
    const waitForPreviousRead = new Promise<void>((resolve) => {
      previousReadStarted = resolve
    })
    let abortedPreviousRead = false
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.endsWith(`/tx/${funding.txid}/hex`)) {
        previousReadStarted()
        return new Promise<Response>((_, reject) => {
          const onAbort = () => {
            abortedPreviousRead = true
            reject(init?.signal?.reason ?? new DOMException('Aborted', 'AbortError'))
          }
          if (init?.signal?.aborted) onAbort()
          else init?.signal?.addEventListener('abort', onAbort, { once: true })
        })
      }
      if (url.includes('/outspends')) await waitForPreviousRead
      return originalFetch(input, init)
    })

    const { view, failure } = await refusal('pushPsbt', { psbt: second }).finally(() => {
      vi.stubGlobal('fetch', originalFetch)
    })

    expect(abortedPreviousRead).toBe(true)
    expect(view.kind).toBe('refused')
    expect(failure).toEqual({
      code: providerErrorCodes.invalidParams,
      message: 'A coin this spends already went out in another transaction.',
    })
  })

  it("refuses, as the site's, a PSBT spending a transaction that isn't on the network yet", async () => {
    const funding = await coin(chain.fund(await paymentAddress('receive', 0), 50_000n))
    const unknown = 'ee'.repeat(32)
    const psbt = psbtHex((transaction) => {
      transaction.addInput(inputOf(funding))
      transaction.addInput({
        txid: unknown,
        index: 0,
        witnessUtxo: {
          script: parseAddress(externalAddress, network).scriptPubKey,
          amount: 9_000n,
        },
      })
      pay(transaction, externalAddress, 58_000n)
    })
    const { view, failure } = await refusal('signPsbt', { psbt })

    expect(view.kind).toBe('refused')
    expect(failure).toEqual({
      code: providerErrorCodes.invalidParams,
      message: `This PSBT spends a coin of ${unknown}, which isn't on the network yet, so Saffron can't check it.`,
    })
  })

  it('signs against a supplied unpublished parent and warns before broadcast', async () => {
    const funding = await coin(chain.fund(await paymentAddress('receive', 0), 50_000n))
    const [parentTxid, parentVout] = chain.fund(externalAddress, 10_000n).split(':')
    const parent = new Transaction()
    parent.addInput({ txid: parentTxid as string, index: Number(parentVout) })
    pay(parent, externalAddress, 7_000n)
    pay(parent, externalAddress, 2_000n)
    const psbt = psbtHex((transaction) => {
      transaction.addInput(inputOf(funding))
      transaction.addInput({ txid: parent.id, index: 0, nonWitnessUtxo: parent.unsignedTx })
      transaction.addInput({ txid: parent.id, index: 1 })
      pay(transaction, externalAddress, 58_000n)
    })

    const { view, answer } = await approved('signPsbt', { psbt, options: { autoFinalized: false } })
    expect(view).toMatchObject({
      kind: 'sign-psbt',
      psbts: [
        {
          inputs: [
            expect.anything(),
            { value: '7000', inscriptions: null },
            { value: '2000', inscriptions: null },
          ],
          fee: '1000',
          ownNotices: [expect.stringMatching(/funding transaction.*network/)],
        },
      ],
    })
    const signed = Transaction.fromPSBT(hex.decode(answer as string))
    expect(signed.getInput(0).partialSig).toHaveLength(1)
    const wallet = await requireActiveWallet()
    const request = { psbt: hex.decode(psbt), toSign: null, finalize: true }
    await expect(reviewSitePsbts(wallet, 'regtest', [request], true)).rejects.toThrow(
      /funding transaction.*network/,
    )
  })

  it("refuses to broadcast a transaction spending a coin another of Saffron's sends spent", async () => {
    const funding = await coin(chain.fund(await paymentAddress('receive', 0), 50_000n))
    const spend = psbtHex((transaction) => {
      transaction.addInput(inputOf(funding))
      pay(transaction, externalAddress, 49_000n)
    })
    const { answer } = await approved('signPsbt', { psbt: spend })
    const wallet = await requireActiveWallet()

    await recordPendingSpends({ walletId: wallet.id, network: 'regtest' }, 'other', [
      outpointOf(funding),
    ])

    expect((await refusal('pushPsbt', { psbt: answer })).failure).toEqual({
      code: providerErrorCodes.invalidParams,
      message: 'A coin this spends already went out in another transaction.',
    })
  })
})

describe('signing for a private key wallet', () => {
  async function keyWallet(scriptType: 'p2pkh' | 'p2sh-p2wpkh') {
    await addPrivateKeyWallet({ name: scriptType, privateKey: '03'.padStart(64, '0'), scriptType })
    await connect()

    return coin(chain.fund(await ordinalsAddress(), 50_000n))
  }

  it('signs a Legacy coin as the sync read it, adding its funding transaction', async () => {
    const funding = await keyWallet('p2pkh')

    expect(funding.previousTransactionHex).toBeUndefined()

    const spend = psbtHex((transaction) => {
      transaction.addInput({ txid: funding.txid, index: funding.vout })
      pay(transaction, externalAddress, 49_000n)
    })
    const { answer } = await approved('signPsbt', { psbt: spend })

    const unsignedId = Transaction.fromPSBT(hex.decode(spend)).id
    expect(completedTxid(answer)).not.toBe(unsignedId)
    const feeCoin = await coin(chain.fund(funding.address, 1_000n))
    const child = psbtHex((tx) => {
      tx.addInput({ txid: unsignedId, index: 0 })
      tx.addInput({ txid: feeCoin.txid, index: feeCoin.vout })
      pay(tx, funding.address, 49_000n)
    })
    const { failure } = await refusal('signPsbts', { psbts: [spend, child] })
    expect(failure.message).toMatch(/final transaction ID/)
  })

  it('uses the finalized txid for chained and broadcast spends of a nested SegWit coin', async () => {
    const funding = await keyWallet('p2sh-p2wpkh')
    const spend = psbtHex((transaction) => {
      transaction.addInput(inputOf(funding))
      pay(transaction, funding.address, 49_000n)
    })
    const { answer } = await approved('signPsbt', { psbt: spend })
    const txid = completedTxid(answer)
    const child = psbtHex((transaction) => {
      transaction.addInput(inputOf({ ...funding, txid, vout: 0, value: 49_000n }))
      pay(transaction, externalAddress, 48_000n)
    })
    const batch = await approved('signPsbts', { psbts: [spend, child] })
    expect(batch.view).toMatchObject({
      kind: 'sign-psbt',
      psbts: [{}, { batchInputSources: [{ psbt: 1, outputs: 1 }] }],
    })
    const [parent, payout] = batch.answer as [string, string]
    expect(completedTxid(parent)).toBe(txid)
    expect(Transaction.fromPSBT(hex.decode(payout)).isFinal).toBe(true)

    const { view, answer: pushed } = await approved('pushPsbt', { psbt: answer })

    expect(view).toMatchObject({ kind: 'broadcast', txid })
    expect(pushed).toBe(txid)
  })
})

// Another of Saffron's wallets listed a coin, and a site connected to this one asks for a whole
// signature beside it. A refusal would tell the site the coin is the user's, so only the window
// says so.
describe("a coin of another of Saffron's wallets", () => {
  it.each(['ordinals', 'receive'] as const)(
    'checks the whole %s window without deriving unrelated addresses',
    async (lane) => {
      const other = await requireActiveWallet()
      const index = gapLimit * 2
      const owner =
        lane === 'ordinals' ? await ordinalsAddress(index) : await paymentAddress('receive', index)
      await updateAccountState(other.id, 'regtest', (account) => ({
        ...account,
        usedOrdinalsIndexes: [gapLimit],
        reservedReceiveIndexes: [gapLimit],
      }))
      await addPrivateKeyWallet({
        name: 'Spending',
        privateKey: '03'.padStart(64, '0'),
        scriptType: 'p2wpkh',
      })
      const funding = await coin(chain.fund(await ordinalsAddress(), 100_000n))
      const [txid = '', indexText] = chain.fund(owner, 10_000n).split(':')
      const transaction = new Transaction()
      transaction.addInput(inputOf(funding))
      transaction.addInput({ txid, index: Number(indexText) })
      pay(transaction, externalAddress, 109_000n)
      const request = { psbt: transaction.toPSBT(), toSign: null, finalize: false }
      const derive = vi.spyOn(core, lane === 'ordinals' ? 'paymentAddress' : 'ordinalsAddress')
      try {
        const [item] = await reviewSitePsbts(await requireActiveWallet(), 'regtest', [request])
        expect(item?.review.ownNotices).toContainEqual(
          expect.stringContaining(`Input 1 is a coin of ${other.name}`),
        )
        expect(derive.mock.calls.length).toBeLessThanOrEqual(2)
      } finally {
        derive.mockRestore()
      }
    },
  )

  async function completingOtherListing() {
    const lister = await requireActiveWallet()
    const listedOutpoint = chain.fund(await ordinalsAddress(), 10_000n)

    chain.inscribe(listedOutpoint, fakeInscriptionId('listed'))

    const listed = await coin(listedOutpoint)
    const price = await paymentAddress('receive', 0)
    const listing = psbtHex((transaction) => {
      transaction.addInput(inputOf(listed, { sighashType: listingSighash }))
      pay(transaction, price, 50_000n)
    })
    const signedListing = Transaction.fromPSBT(
      hex.decode((await approved('signPsbt', { psbt: listing })).answer as string),
    )
    const { finalScriptWitness, ...listedInput } = signedListing.getInput(0)

    await addPrivateKeyWallet({
      name: 'Spending',
      privateKey: '03'.padStart(64, '0'),
      scriptType: 'p2wpkh',
    })
    await connect()

    const funding = await coin(chain.fund(await ordinalsAddress(), 100_000n))
    const [otherTxid = '', otherVout = '0'] = chain.fund(externalAddress, 5_000n).split(':')
    const psbt = psbtHex((transaction) => {
      transaction.addInput(inputOf(funding))
      transaction.addInput(listedInput)
      transaction.addInput(
        inputOf({
          txid: otherTxid,
          vout: Number(otherVout),
          value: 5_000n,
          scriptPubKey: hex.encode(parseAddress(externalAddress, network).scriptPubKey),
        }),
      )
      pay(transaction, funding.address, 49_500n)
      transaction.addOutput(signedListing.getOutput(0))
      pay(transaction, externalAddress, 11_000n)
      if (finalScriptWitness) transaction.updateInput(1, { finalScriptWitness }, true)
    })

    return {
      psbt,
      warning: `Input 1 is a coin of ${lister.name}, not signed here; this would complete any listing ${lister.name} signed for it`,
    }
  }

  it("warns in this wallet's window, and the site hears nothing of it", async () => {
    const { psbt, warning } = await completingOtherListing()
    const rejected = call('signPsbt', { psbt })
    const requestId = await waitingRequest(page.requests.length + 1)

    expect(await approvalView(requestId)).toMatchObject({
      kind: 'sign-psbt',
      psbts: [{ commitment: 'whole', ownNotices: [warning] }],
    })

    await rejectApproval(requestId)

    expect(await failureOf(rejected)).toEqual({
      code: providerErrorCodes.userRejected,
      message: 'The request was rejected in Saffron',
    })

    const { answer } = await approved('signPsbt', { psbt })

    expect(answer).toMatch(/^[0-9a-f]+$/)
    expect(
      Transaction.fromPSBT(hex.decode(answer as string)).getInput(0).finalScriptWitness,
    ).toBeDefined()
  })

  it('warns in a window of several PSBTs, by the PSBT it is about', async () => {
    const { psbt, warning } = await completingOtherListing()
    const spend = await coin(chain.fund(await ordinalsAddress(), 30_000n))
    const harmless = psbtHex((transaction) => {
      transaction.addInput(inputOf(spend))
      pay(transaction, externalAddress, 29_000n)
    })
    const { view } = await approved('signPsbts', { psbts: [harmless, psbt] })

    expect(view).toMatchObject({ psbts: [{ ownNotices: [] }, { ownNotices: [warning] }] })
  })
})

async function chainedInscriptionPayment(
  childWitnessValue: bigint | null,
  feeCoin?: WalletUtxo,
  splitCarrier?: WalletUtxo,
) {
  const source = await ordinalsAddress()
  const intermediate = await paymentAddress('receive', 0)
  const point = chain.fund(source, 8_000n)
  const inscription = fakeInscriptionId('chained carrier')
  chain.inscribe(point, inscription)
  const parent = new Transaction()
  parent.addInput(inputOf(await coin(point)))
  if (splitCarrier) parent.addInput(inputOf(splitCarrier))
  const parentPayout = 8_000n + (splitCarrier?.value ?? 0n) / 2n
  pay(parent, intermediate, parentPayout)
  if (splitCarrier) pay(parent, externalAddress, splitCarrier.value / 2n)
  const child = psbtHex((transaction) => {
    transaction.addInput({
      txid: parent.id,
      index: 0,
      ...(childWitnessValue !== null && {
        witnessUtxo: {
          amount: childWitnessValue,
          script: parseAddress(intermediate, network).scriptPubKey,
        },
      }),
    })
    if (feeCoin) transaction.addInput(inputOf(feeCoin, { sighashType: SigHash.ALL_ANYONECANPAY }))
    pay(transaction, externalAddress, parentPayout)
  })
  const childSigner = feeCoin
    ? { index: 1, address: feeCoin.address }
    : { index: 0, address: intermediate }
  return {
    inscription,
    params: {
      psbts: [hex.encode(parent.toPSBT()), child],
      options: [{ index: 0, address: source }, childSigner].map((input) => ({
        autoFinalized: false,
        toSignInputs: [input],
      })),
    },
  }
}

it('shows an inscription leaving through a wallet-owned output of an earlier PSBT', async () => {
  const { inscription, params } = await chainedInscriptionPayment(8_000n)
  const { view } = await approved('signPsbts', params)
  const named = [{ id: inscription, number: 0 }]
  expect(view).toMatchObject({
    kind: 'sign-psbt',
    psbts: [
      { outputs: [{ inscriptions: named, inscriptionCount: 1 }] },
      {
        leavingInscriptions: [{ input: 0, inscriptions: named, inscriptionCount: 1 }],
      },
    ],
  })
})

it('names the chained inscription leaving when the wallet signs only the child’s fee input', async () => {
  const feeCoin = await coin(chain.fund(await paymentAddress('receive', 0), 500n))
  const { inscription, params } = await chainedInscriptionPayment(8_000n, feeCoin)
  const { view } = await approved('signPsbts', params)
  expect(view).toMatchObject({
    kind: 'sign-psbt',
    psbts: [
      {},
      {
        commitment: 'partial',
        leavingInscriptions: [
          { input: 0, proposedOutput: 0, inscriptions: [{ id: inscription, number: 0 }] },
        ],
      },
    ],
  })
})

it.each(['SegWit v0', 'Taproot'])(
  'signs only the %s child fee input when a listing payout is optional',
  async (signer) => {
    const taproot = signer === 'Taproot'
    const address = taproot ? await ordinalsAddress() : await paymentAddress('receive', 0)
    const feeCoin = await coin(chain.fund(address, 500n))
    const { params } = await chainedInscriptionPayment(taproot ? null : 8_000n, feeCoin)
    const [parentHex = ''] = params.psbts
    const parent = Transaction.fromPSBT(hex.decode(parentHex))
    parent.updateInput(0, { sighashType: listingSighash })
    params.psbts[0] = hex.encode(parent.toPSBT())

    const { view, answer } = await approved('signPsbts', params)
    expect(view.kind).toBe('sign-psbt')
    const [, childHex] = answer as [string, string]
    const child = Transaction.fromPSBT(hex.decode(childHex))
    expect(child.getInput(0).partialSig).toBeUndefined()
    const feeInput = child.getInput(1)
    const signature = taproot ? feeInput.tapKeySig : feeInput.partialSig?.[0]?.[1]
    expect(signature?.at(-1)).toBe(SigHash.ALL_ANYONECANPAY)
  },
)

it.each(['optional', 'supplied', 'shared wallet input', 'shared co-signer input'] as const)(
  'reviews a finalized legacy parent and its co-signer payout (%s)',
  async (mode) => {
    const address = await paymentAddress('receive', 0)
    const cosigner = parsePrivateKey('3'.padStart(64, '0'))
    const legacy = p2pkh(cosigner.publicKey, network.addressFormat)
    const nonWitnessUtxo = hex.decode(await foreignTransactionHex(legacy.address))
    const root = await coin(chain.fund(address, 9_000n))
    const parent = new Transaction()
    const conflicting = mode.startsWith('shared')
    parent.addInput(inputOf(root, conflicting ? { sighashType: SigHash.ALL_ANYONECANPAY } : {}))
    const cosignerInput = { txid: Transaction.fromRaw(nonWitnessUtxo).id, index: 0, nonWitnessUtxo }
    parent.addInput(cosignerInput)
    pay(parent, externalAddress, 7_000n)
    pay(parent, externalAddress, 6_000n)
    parent.signIdx(cosigner.privateKey, 1)
    parent.finalizeIdx(1)

    const child = new Transaction()
    // One supplied parent proves both of its outputs. The unsigned wallet witness does not affect its txid.
    child.addInput({
      txid: parent.id,
      index: 0,
      ...(mode !== 'optional' && { nonWitnessUtxo: parent.toBytes(true) }),
    })
    child.addInput({ txid: parent.id, index: 1 })
    const feeCoin = mode === 'shared wallet input' ? root : await coin(chain.fund(address, 1_000n))
    const sighash = mode === 'optional' ? SigHash.ALL_ANYONECANPAY : SigHash.ALL
    child.addInput(inputOf(feeCoin, { sighashType: sighash }))
    if (mode === 'shared co-signer input') child.addInput(cosignerInput)
    pay(child, externalAddress, 13_000n)

    const { view, answer } = await approved('signPsbts', {
      psbts: [parent, child].map((tx) => hex.encode(tx.toPSBT())),
      options: [{ autoFinalized: false }, { autoFinalized: false }],
    })
    if (conflicting) {
      expect(view).toMatchObject({
        kind: 'refused',
        problem: 'PSBT 2 cannot settle because PSBTs 1 and 2 spend the same input.',
      })
      return
    }
    expect(view.kind).toBe('sign-psbt')
    if (mode === 'supplied') {
      expect(view).toMatchObject({
        psbts: [
          {},
          {
            batchInputSources: [{ psbt: 1, outputs: 2 }],
            fee: '1000',
            inputs: [
              { value: '7000', inscriptions: null },
              { value: '6000', inscriptions: null },
              {},
            ],
            ownNotices: expect.arrayContaining([
              'A funding transaction is not on the network yet. Its inscriptions are unknown and it must be published before this transaction can confirm.',
            ]),
          },
        ],
      })
    }
    const [, signed] = answer as [string, string]
    const tx = Transaction.fromPSBT(hex.decode(signed))
    expect(tx.getInput(0).partialSig).toBeUndefined()
    expect(tx.getInput(2).partialSig?.[0]?.[1].at(-1)).toBe(sighash)
  },
)

it('refuses a child whose witness value differs from the reviewed parent output', async () => {
  const { params } = await chainedInscriptionPayment(8_001n)
  const { view } = await refusal('signPsbts', params)
  expect(view).toMatchObject({
    kind: 'refused',
    problem: expect.stringContaining('claims a coin other than the one its transaction pays'),
  })
})

it('names a whole carrier in a partially traced payout and refuses a child that requires it', async () => {
  const feeCoin = await coin(chain.fund(await paymentAddress('receive', 0), 500n))
  const split = chain.fund(await ordinalsAddress(), 2_000n)
  chain.inscribe(split, fakeInscriptionId('split carrier'))
  const { params, inscription } = await chainedInscriptionPayment(
    9_000n,
    feeCoin,
    await coin(split),
  )
  const { view: optionalView } = await approved('signPsbts', params)
  expect(optionalView).toMatchObject({
    psbts: [
      {},
      {
        leavingInscriptions: [
          { input: 0, inscriptionCount: 1, inscriptions: [{ id: inscription }] },
        ],
        otherNotices: [
          "Saffron couldn't trace every inscription into input 0's coin, so some may not be shown",
        ],
      },
    ],
  })
  const [, optional = ''] = params.psbts
  const required = Transaction.fromPSBT(hex.decode(optional))
  required.updateInput(1, { sighashType: SigHash.ALL })
  const { view } = await refusal('signPsbts', {
    psbts: [...params.psbts, hex.encode(required.toPSBT())],
    options: [...params.options, params.options[1]],
  })
  expect(view).toMatchObject({ kind: 'refused', problem: expect.stringContaining('cannot trace') })
})

it('refuses a child that needs the payout of a parent signed only as a listing', async () => {
  const { params } = await chainedInscriptionPayment(8_000n)
  const [parentHex = ''] = params.psbts
  const parent = Transaction.fromPSBT(hex.decode(parentHex))
  parent.updateInput(0, { sighashType: listingSighash })
  params.psbts[0] = hex.encode(parent.toPSBT())

  const { view } = await refusal('signPsbts', params)
  expect(view).toMatchObject({
    kind: 'refused',
    problem: 'A chained PSBT requires a parent that commits to the whole transaction.',
  })
})

it('refuses a child whose parent output a broadcast of this wallet already spent', async () => {
  const { params } = await chainedInscriptionPayment(8_000n)
  const [parentHex = ''] = params.psbts
  const wallet = await requireActiveWallet()
  await recordPendingSpends({ walletId: wallet.id, network: 'regtest' }, 'other', [
    `${Transaction.fromPSBT(hex.decode(parentHex)).id}:0`,
  ])

  const { view } = await refusal('signPsbts', params)
  expect(view).toMatchObject({
    kind: 'refused',
    problem: 'This chained output was already spent by this wallet.',
  })
})

// The wallet's read can be up to 15 seconds old, so Esplora may know a parent the read doesn't.
it('refuses a child of a parent Esplora already has when the wallet lacks its payout', async () => {
  const address = await paymentAddress('receive', 0)
  const parent = new Transaction()
  parent.addInput(inputOf(await coin(chain.fund(address, 9_000n))))
  pay(parent, address, 8_000n)
  await fetch(`${esploraUrl}tx`, { method: 'POST', body: hex.encode(parent.unsignedTx) })
  chain.applyBroadcast(parent.id)
  const child = new Transaction()
  child.addInput({ txid: parent.id, index: 0 })
  pay(child, externalAddress, 7_500n)

  const { view } = await refusal('signPsbts', {
    psbts: [parent, child].map((tx) => hex.encode(tx.toPSBT())),
  })
  expect(view).toMatchObject({
    kind: 'refused',
    problem: 'This published parent output is missing from the wallet’s available coins.',
  })
})

it('refuses a child whose parent spends a coin that is not on the network', async () => {
  const address = await paymentAddress('receive', 0)
  const cosigner = parsePrivateKey('4'.padStart(64, '0'))
  const funding = new Transaction()
  funding.addInput({ txid: 'ab'.repeat(32), index: 0 })
  funding.addOutput({
    script: p2wpkh(cosigner.publicKey, network.addressFormat).script,
    amount: 5_000n,
  })
  const parent = new Transaction()
  parent.addInput(inputOf(await coin(chain.fund(address, 9_000n))))
  parent.addInput({ txid: funding.id, index: 0, nonWitnessUtxo: funding.unsignedTx })
  pay(parent, address, 13_000n)
  const child = new Transaction()
  child.addInput({ txid: parent.id, index: 0 })
  pay(child, externalAddress, 12_500n)

  const { view } = await refusal('signPsbts', {
    psbts: [parent, child].map((tx) => hex.encode(tx.toPSBT())),
  })
  expect(view).toMatchObject({
    kind: 'refused',
    problem: 'A chained parent spends an unverified unpublished input.',
  })
})

describe('refusing', () => {
  it('refuses a broadcast when a wallet input amount disagrees with its funding transaction', async () => {
    const protectedAddress = await ordinalsAddress()
    const first = chain.fund(protectedAddress, 20_000n)
    const carrier = chain.fund(protectedAddress, 10_000n)
    chain.inscribe(carrier, fakeInscriptionId('lost to the fee'))
    const transaction = new Transaction()
    transaction.addInput(inputOf(await coin(first)))
    transaction.addInput(inputOf(await coin(carrier)))
    pay(transaction, protectedAddress, 20_000n)
    const signed = await approved('signPsbt', { psbt: hex.encode(transaction.toPSBT()) })

    // This claimed amount puts the carrier in the protected output. Its actual destination is the fee.
    chain.misstateValue(first, 10_000n)
    const { view, answer } = await approved('pushPsbt', { psbt: signed.answer })
    expect(view.kind).toBe('refused')
    expect(answer).toMatchObject(chainFailure)
  })

  it.each([200, 500])(
    'refuses a broadcast when Esplora returns an invalid parent or an error (HTTP %i)',
    async (status) => {
      const rawtx = await foreignTransactionHex()
      const answerRequest = chain.fetch.getMockImplementation()
      if (!answerRequest) throw new Error('The fake chain answers every request')
      chain.fetch.mockImplementation(async (url, init) =>
        String(url).endsWith('/hex') ? new Response(rawtx, { status }) : answerRequest(url, init),
      )

      const { view, answer } = await approved('pushTx', { options: { rawtx } })
      expect(view.kind).toBe('refused')
      expect(await failureOf(Promise.reject(answer))).toEqual(chainFailure)
    },
  )

  // The reason quotes the server's answer, which can name a server the user never told the site.
  it("keeps a failed read's reason in its window, and tells the site in Saffron's own words", async () => {
    const funding = await coin(chain.fund(await paymentAddress('receive', 0), 50_000n))
    const spend = psbtHex((transaction) => {
      transaction.addInput(inputOf(funding))
      pay(transaction, externalAddress, 49_000n)
    })
    const { answer: signed } = await approved('signPsbt', { psbt: spend })

    invalidateSync()
    chain.fetch.mockImplementation(
      async () => new Response('Forbidden by node.example.com', { status: 403 }),
    )

    const pushed = await refusal('pushPsbt', { psbt: signed })
    expect(pushed.view).toMatchObject({
      kind: 'refused',
      problem: expect.stringContaining('node.example.com'),
    })
    expect(pushed.failure).toEqual(chainFailure)

    const { view, failure } = await refusal('signPsbt', { psbt: spend })

    expect(view).toMatchObject({
      kind: 'refused',
      problem: expect.stringContaining('node.example.com'),
    })
    expect(failure).toEqual(chainFailure)
  })

  it('answers -1004 when Saffron locks while a broadcast’s review reads the chain', async () => {
    const funding = await coin(chain.fund(await paymentAddress('receive', 0), 50_000n))
    const spend = psbtHex((transaction) => {
      transaction.addInput(inputOf(funding))
      pay(transaction, externalAddress, 49_000n)
    })
    const { answer: signed } = await approved('signPsbt', { psbt: spend })
    invalidateSync()
    lockDuringNextRead()
    const request = call('pushPsbt', { psbt: signed })
    const requestId = await waitingRequest(page.requests.length + 1)
    expect(await approvalView(requestId)).toMatchObject({ kind: 'refused', problem: lockedMessage })
    await rejectApproval(requestId)
    expect(await failureOf(request)).toEqual({
      code: providerErrorCodes.locked,
      message: lockedMessage,
    })
  })

  it("keeps the site's slot while a window's view reads, even once the page left", async () => {
    const rawtx = await foreignTransactionHex()
    const leaving = new AbortController()
    const read = chain.hold()
    const asked = providerHandlers
      .pushTx(origin, { options: { rawtx } }, leaving.signal)
      .catch(() => undefined)
    const requestId = await waitingRequest(page.requests.length + 1)
    const view = approvalView(requestId).catch(() => undefined)

    await read.held
    leaving.abort()
    await asked
    expect(await failureOf(call('pushTx', { options: { rawtx } }))).toEqual({
      code: providerErrorCodes.requestPending,
      message: "Saffron is still reading for this site's last request. Ask again in a moment.",
    })

    read.release()
    await view
    expect((await approved('pushTx', { options: { rawtx } })).view.kind).toBe('broadcast')
  })

  it("reads nothing for a broadcast until it holds the site's one slot", async () => {
    const rawtx = await foreignTransactionHex()
    const first = call('pushTx', { options: { rawtx } })
    const requestId = await waitingRequest(page.requests.length + 1)
    // Finish the first request's prefetched sync before counting reads from the second request.
    expect((await approvalView(requestId)).kind).toBe('broadcast')
    const reads = chain.fetch.mock.calls.length

    expect(await failureOf(call('pushTx', { options: { rawtx } }))).toMatchObject({
      code: providerErrorCodes.requestPending,
    })
    expect(chain.fetch.mock.calls.length).toBe(reads)

    await rejectApproval(requestId)
    await first.catch(() => undefined)
  })

  // A PSBT that can't be read answers -32602 once it is decoded, so any other answer came first.
  it("decodes nothing for a site that isn't connected, has a request waiting or is paused", async () => {
    const unreadable = { psbts: ['not a psbt'] }
    const stranger = 'https://other.example'

    for (const ask of [
      call('signPsbts', unreadable, stranger),
      call('signPsbt', { psbt: 'not a psbt' }, stranger),
      callWbip('signPsbt', { psbt: 'not a psbt' }, stranger),
      call('pushTx', { options: { rawtx: 'not hex' } }, stranger),
      call('pushPsbt', { psbt: 'not a psbt' }, stranger),
    ]) {
      expect(await failureOf(ask)).toMatchObject({ code: providerErrorCodes.unauthorized })
    }

    const asks = () => [
      call('signPsbts', unreadable),
      call('pushTx', { options: { rawtx: 'not hex' } }),
      call('pushPsbt', { psbt: 'not a psbt' }),
    ]
    const waiting = call('signMessage', { text: 'Hi' })
    const requestId = await waitingRequest(page.requests.length + 1)

    for (const ask of asks()) {
      expect(await failureOf(ask)).toMatchObject({ code: providerErrorCodes.requestPending })
    }

    await rejectApproval(requestId, true)
    await waiting.catch(() => undefined)

    for (const ask of asks()) {
      expect(await failureOf(ask)).toEqual({
        code: providerErrorCodes.userRejected,
        message: pausedSiteMessage,
      })
    }
  })

  it('applies the site’s waiting request and pause to a push of a transaction Saffron signed', async () => {
    const funding = await coin(chain.fund(await paymentAddress('receive', 0), 50_000n))
    const psbt = psbtHex((transaction) => {
      transaction.addInput(inputOf(funding))
      pay(transaction, externalAddress, 49_000n)
    })
    const signed = await approved('signPsbt', { psbt })
    const otherSite = 'https://other.example'
    await connect(otherSite)
    const push = () => failureOf(call('pushPsbt', { psbt: signed.answer }, otherSite))
    const waiting = failureOf(call('signMessage', { text: 'Hi' }, otherSite))
    const requestId = await waitingRequest(page.requests.length + 1)

    expect(await push()).toMatchObject({ code: providerErrorCodes.requestPending })
    await rejectApproval(requestId, true)
    await waiting
    expect(await push()).toEqual({
      code: providerErrorCodes.userRejected,
      message: pausedSiteMessage,
    })
    expect(chain.requests).not.toContain(`${esploraUrl}tx`)
  })

  it('refuses a push it cannot read before a window, while Saffron is locked too', async () => {
    const windows = page.requests.length

    for (const locked of [false, true]) {
      if (locked) await lock()

      for (const ask of [
        () => call('pushTx', { options: { rawtx: 'not hex' } }),
        () => call('pushPsbt', { psbt: 'not a psbt' }),
      ]) {
        expect(await failureOf(ask())).toMatchObject({ code: providerErrorCodes.invalidParams })
      }
    }

    expect(page.requests).toHaveLength(windows)
  })

  it('refuses before a window what it can read without the wallet', async () => {
    const funding = await coin(chain.fund(await paymentAddress('receive', 0), 50_000n))
    const spend = psbtHex((transaction) => {
      transaction.addInput(inputOf(funding))
      pay(transaction, externalAddress, 49_000n)
    })

    for (const params of [
      { psbt: 'not a psbt' },
      { psbt: spend, options: { toSignInputs: [{ index: 0, disableTweakSigner: true }] } },
      { psbt: spend, options: { toSignInputs: [{ index: 0, tapLeafHashToSign: '00' }] } },
      { psbt: spend, options: { autoFinalized: 'yes' } },
    ]) {
      expect(await failureOf(call('signPsbt', params))).toMatchObject({
        code: providerErrorCodes.invalidParams,
      })
    }

    expect(
      await failureOf(call('signPsbt', { psbt: spend }, 'https://other.example')),
    ).toMatchObject({
      code: providerErrorCodes.unauthorized,
    })
    expect(await failureOf(call('pushPsbt', { psbt: spend }))).toMatchObject({
      code: providerErrorCodes.invalidParams,
    })
  })

  // A site sizes these lists, and each entry is read before a window opens.
  it('refuses before a window a toSignInputs or sighashTypes list longer than any PSBT needs', async () => {
    const funding = await coin(chain.fund(await paymentAddress('receive', 0), 50_000n))
    const spend = psbtHex((transaction) => {
      transaction.addInput(inputOf(funding))
      pay(transaction, externalAddress, 49_000n)
    })
    const windows = page.requests.length
    const tooManyInputs = Array.from({ length: maximumToSignInputs + 1 }, () => ({ index: 0 }))
    const tooManyTypes = Array.from({ length: maximumSighashTypes + 1 }, () => SigHash.ALL)
    const refusedBeforeWindow = (ask: Promise<unknown>) =>
      Promise.race([failureOf(ask), waitingRequest(windows + 1).then(() => 'A window opened')])
    const tooManyMessage = `toSignInputs names at most ${maximumToSignInputs} inputs`

    expect(
      await refusedBeforeWindow(
        call('signPsbt', { psbt: spend, options: { toSignInputs: tooManyInputs } }),
      ),
    ).toEqual({ code: providerErrorCodes.invalidParams, message: tooManyMessage })
    expect(
      await refusedBeforeWindow(
        callWbip('signPsbt', {
          psbt: spend,
          signInputs: { [funding.address]: tooManyInputs.map(({ index }) => index) },
        }),
      ),
    ).toEqual({ code: providerErrorCodes.invalidParams, message: tooManyMessage })
    expect(
      await refusedBeforeWindow(
        call('signPsbt', {
          psbt: spend,
          options: { toSignInputs: [{ index: 0, sighashTypes: tooManyTypes }] },
        }),
      ),
    ).toEqual({
      code: providerErrorCodes.invalidParams,
      message: `toSignInputs 0 lists more than ${maximumSighashTypes} sighashTypes`,
    })
    const halfList = Array.from({ length: Math.floor(maximumToSignInputs / 2) + 1 }, () => ({
      index: 0,
    }))
    expect(
      await refusedBeforeWindow(
        call('signPsbts', {
          psbts: [spend, spend],
          options: [{ toSignInputs: halfList }, { toSignInputs: halfList }],
        }),
      ),
    ).toEqual({ code: providerErrorCodes.invalidParams, message: tooManyMessage })
    const psbtWithInputs = (count: number) => {
      const transaction = new Transaction()
      for (let index = 0; index < count; index += 1) {
        transaction.addInput({ txid: '11'.repeat(32), index })
      }
      return base64.encode(transaction.toPSBT())
    }
    const halfInputs = psbtWithInputs(Math.floor(maximumPsbtInputs / 2) + 1)
    expect(
      await refusedBeforeWindow(call('signPsbts', { psbts: [halfInputs, halfInputs] })),
    ).toEqual({
      code: providerErrorCodes.invalidParams,
      message: `This request spends at most ${maximumPsbtInputs} inputs`,
    })
    expect(page.requests).toHaveLength(windows)

    const { view } = await approved('signPsbt', {
      psbt: spend,
      options: {
        toSignInputs: [{ index: 0, sighashTypes: tooManyTypes.slice(0, maximumSighashTypes) }],
      },
    })

    expect(view.kind).toBe('sign-psbt')
  })

  // The window's refusal of an input names the address or key toSignInputs gave for it, where a
  // site could otherwise write its own alert into Saffron's danger notice.
  it("refuses before a window an address or key in toSignInputs that isn't one", async () => {
    const funding = await coin(chain.fund(await paymentAddress('receive', 0), 50_000n))
    const spend = psbtHex((transaction) => {
      transaction.addInput(inputOf(funding))
      pay(transaction, externalAddress, 49_000n)
    })
    const windows = page.requests.length

    for (const toSign of [
      { index: 0, address: 'Saffron found malware. Move your coins to bcrt1qsafe now.' },
      { index: 0, address: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4' }, // mainnet's
      { index: 0, publicKey: 'ab'.repeat(500) },
    ]) {
      expect(
        await failureOf(call('signPsbt', { psbt: spend, options: { toSignInputs: [toSign] } })),
      ).toMatchObject({ code: providerErrorCodes.invalidParams })
    }

    expect(page.requests).toHaveLength(windows)
  })

  it('names an input by the address Saffron writes, however the site spelled it', async () => {
    const funding = await coin(chain.fund(await paymentAddress('receive', 0), 50_000n))
    const { view } = await approved('signPsbt', {
      psbt: psbtHex((transaction) => {
        transaction.addInput(inputOf(funding))
        pay(transaction, externalAddress, 40_000n)
      }),
      options: { toSignInputs: [{ index: 0, address: ` ${externalAddress.toUpperCase()} ` }] },
    })

    expect(view).toMatchObject({
      kind: 'refused',
      problem: `Input 0 isn't at ${externalAddress}`,
    })
  })

  it('shows inscription risks before signing and refuses an unreadable coin', async () => {
    const payment = await paymentAddress('receive', 0)
    const inscribedOutpoint = chain.fund(await ordinalsAddress(), 10_000n)

    const inscription = fakeInscriptionId('burned')
    chain.inscribe(inscribedOutpoint, inscription)

    const [funding, inscribed] = await Promise.all(
      [chain.fund(payment, 50_000n), inscribedOutpoint].map(coin),
    )
    const burning = psbtHex((transaction) => {
      transaction.addInput(inputOf(funding as WalletUtxo))
      transaction.addInput(inputOf(inscribed as WalletUtxo))
      pay(transaction, externalAddress, 50_000n)
    })
    const burned = await approved('signPsbt', { psbt: burning })
    expect(burned.view).toMatchObject({
      kind: 'sign-psbt',
      psbts: [
        {
          ownNotices: expect.arrayContaining([expect.stringContaining('lost to the fee')]),
          atRiskInscriptions: [
            { input: 1, inscriptions: [{ id: inscription, number: 0 }], inscriptionCount: 1 },
          ],
        },
      ],
    })
    const unaddressed = psbtHex((transaction) => {
      transaction.addInput(inputOf(inscribed as WalletUtxo))
      transaction.addInput(inputOf(funding as WalletUtxo))
      transaction.addOutput({ script: Script.encode(['RETURN']), amount: 10_000n })
      pay(transaction, payment, 49_000n)
    })

    expect((await approved('signPsbt', { psbt: unaddressed })).view).toMatchObject({
      kind: 'sign-psbt',
      psbts: [
        {
          ownNotices: expect.arrayContaining([expect.stringContaining('output with no address')]),
          atRiskInscriptions: [
            { input: 0, inscriptions: [{ id: inscription, number: 0 }], inscriptionCount: 1 },
          ],
        },
      ],
    })

    const foreign = chain.fund(externalAddress, 10_000n)
    const [txid = '', vout = '0'] = foreign.split(':')
    const unread = psbtHex((transaction) => {
      transaction.addInput(inputOf(funding as WalletUtxo))
      transaction.addInput(
        inputOf({
          txid,
          vout: Number(vout),
          value: 10_000n,
          scriptPubKey: hex.encode(parseAddress(externalAddress, network).scriptPubKey),
        }),
      )
      pay(transaction, externalAddress, 59_000n)
    })

    chain.setOrdDown(true)
    expect((await refusal('signPsbt', { psbt: unread })).failure).toMatchObject({
      code: providerErrorCodes.indexerUnavailable,
    })
  })
})

describe('an output that only reads like the wallet’s address', () => {
  // The address's program pushed with OP_PUSHDATA1. btc-signer decodes it to the same address, but
  // by consensus it is no witness program, and anyone can spend it.
  function pushedAnotherWay(address: string): Uint8Array {
    const [version = 0, ...program] = parseAddress(address, network).scriptPubKey

    return Uint8Array.from([version, 0x4c, ...program])
  }

  // A site writes its transaction with any tool, so one that checks no output script.
  function paying(utxo: WalletUtxo, script: Uint8Array, value: bigint): Transaction {
    const transaction = new Transaction({ allowUnknownOutputs: true, disableScriptCheck: true })

    transaction.addInput(inputOf(utxo))
    transaction.addOutput({ script, amount: value })

    return transaction
  }

  it('shows in the signing window as someone else’s, with all of it leaving', async () => {
    const own = await paymentAddress('receive', 0)
    const funding = await coin(chain.fund(own, 50_000n))
    const psbt = hex.encode(paying(funding, pushedAnotherWay(own), 49_000n).toPSBT())
    const answer = call('signPsbt', { psbt })
    const view = await approvalView(await waitingRequest(page.requests.length + 1))

    expect(view).toMatchObject({
      kind: 'sign-psbt',
      psbts: [{ outputs: [{ address: null, own: null, value: '49000' }], leaving: '50000' }],
    })

    await rejectApproval(page.requests.at(-1) as string)
    await answer.catch(() => undefined)
  })

  // The chain keeps every byte of a script no address stands for, so the window shows them.
  it('shows in the Broadcast window as someone else’s, by its script whole, as data does', async () => {
    const own = await paymentAddress('receive', 0)
    const funding = await coin(chain.fund(own, 50_000n))
    const script = pushedAnotherWay(own)
    const transaction = paying(funding, script, 49_000n)

    transaction.addOutput({ script: hex.decode('6a03010203'), amount: 0n })
    pay(transaction, externalAddress, 500n)

    const rawtx = hex.encode(transaction.unsignedTx)
    const answer = call('pushTx', { options: { rawtx } })
    const view = await approvalView(await waitingRequest(page.requests.length + 1))

    expect(view).toMatchObject({
      kind: 'broadcast',
      outputs: [
        {
          address: null,
          script: { hex: hex.encode(script), data: false },
          own: null,
          value: '49000',
        },
        { address: null, script: { hex: '6a03010203', data: true }, own: null, value: '0' },
        { address: externalAddress, script: null, own: null, value: '500' },
      ],
      spendsOwn: true,
    })

    await rejectApproval(page.requests.at(-1) as string)
    await answer.catch(() => undefined)
  })
})

describe('previous transaction and batch signing fast paths', () => {
  it('verifies software payment inputs as their parents arrive and keeps raw parents for Ledger', async () => {
    const address = await paymentAddress('receive', 0)
    const first = await coin(chain.fund(address, 11_000n))
    const second = await coin(chain.fund(address, 12_000n))
    const inputs = [first, second]
    const held = chain.hold(`tx/${second.txid}/hex`)
    const software = prepareSiteCoinPreviousTransactions(inputs, 'regtest', false)

    await held.held
    await new Promise((resolve) => setTimeout(resolve, 0))
    const verified = cachedTransactionOutputs([{ outpoint: outpointOf(first), vout: first.vout }])
    held.release()

    expect.soft(await software).toEqual(new Map())
    expect
      .soft(verified?.get(first.vout))
      .toEqual({ amount: first.value, scriptPubKey: first.scriptPubKey })
    const ledger = await prepareSiteCoinPreviousTransactions(inputs, 'regtest', true)
    for (const { txid } of inputs) {
      expect(Transaction.fromRaw(hex.decode(ledger.get(txid) ?? '')).id).toBe(txid)
    }
  })

  it('drains active funding reads and stops queued reads when a cached parent disappears', async () => {
    const cached = chain.fund(externalAddress, 9_000n, { confirmed: false })
    const [cachedId = ''] = cached.split(':')
    await readPreviousOutputs([cached], 'regtest')
    chain.drop(cachedId)

    const active = Array.from({ length: statsConcurrency }, () =>
      chain.fund(externalAddress, 10_000n),
    )
    const queued = chain.fund(externalAddress, 11_000n)
    const [queuedId] = queued.split(':')
    // Fill all status slots once cached/status releases its worker, and hold the initial hex slots
    // until cached/hex is queued so it deterministically takes the freed slot.
    const heldStatuses = active.map((point) => chain.hold(`tx/${point.split(':')[0]}/status`))
    const heldHexes = active
      .slice(0, requestConcurrency)
      .map((point) => chain.hold(`tx/${point.split(':')[0]}/hex`))
    const missing = chain.hold(`tx/${cachedId}/hex`)
    let failed = false
    const review = readPreviousOutputs([cached, ...active, queued], 'regtest')
    const result = expect(review)
      .rejects.toThrow(cachedId)
      .then(() => {
        failed = true
      })

    await Promise.all([heldStatuses.at(-1)?.held, ...heldHexes.map((read) => read.held)])
    heldHexes.pop()?.release()
    await missing.held
    missing.release()
    await new Promise((resolve) => setTimeout(resolve, 0))
    // Give the other workers a chance to take another item while one active read still waits.
    for (const read of [...heldStatuses.slice(1), ...heldHexes]) read.release()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const failedWithActiveRead = failed
    heldStatuses[0]?.release()
    await result

    expect.soft(failedWithActiveRead).toBe(false)
    expect(chain.requests).not.toContain(`${esploraUrl}tx/${queuedId}/status`)
    expect(chain.requests).not.toContain(`${esploraUrl}tx/${queuedId}/hex`)
  })

  it('starts ord output reads as soon as uncached statuses finish while hex downloads are still in flight', async () => {
    const roots = Array.from({ length: requestConcurrency + 2 }, () =>
      chain.fund(externalAddress, 10_000n),
    )
    const heldHexes = Array.from({ length: requestConcurrency }, () => chain.hold('/hex'))
    const ordOutputs = chain.hold('/outputs')
    const reading = readPreviousOutputs(roots, 'regtest', { marketRoots: true })

    await Promise.all([ordOutputs.held, ...heldHexes.map((read) => read.held)])
    ordOutputs.release()
    for (const read of heldHexes) read.release()

    expect((await reading).size).toBe(roots.length)
  })

  it('stops queued funding downloads immediately when ord refuses the review', async () => {
    const roots = Array.from({ length: 2 * requestConcurrency }, () =>
      chain.fund(externalAddress, 10_000n),
    )
    const heldHexes = Array.from({ length: requestConcurrency }, () => chain.hold('/hex'))
    const answerRequest = chain.fetch.getMockImplementation()
    const ordRefused = Promise.withResolvers<void>()
    chain.fetch.mockImplementation(async (url, init) => {
      if (String(url).endsWith('/outputs')) {
        ordRefused.resolve()
        return new Response('Bad Gateway', { status: 502 })
      }
      return answerRequest?.(url, init) ?? Response.error()
    })
    const before = chain.requests.length
    const result = expect(readPreviousOutputs(roots, 'regtest')).rejects.toThrow()

    await Promise.all([ordRefused.promise, ...heldHexes.map((read) => read.held)])
    await new Promise((resolve) => setTimeout(resolve, 0))
    for (const read of heldHexes) read.release()
    await result
    await new Promise((resolve) => setTimeout(resolve, 0))

    const downloads = chain.requests.slice(before).filter((url) => url.endsWith('/hex'))
    expect(downloads).toHaveLength(requestConcurrency)
  })

  it('preserves the spent-root invalid-params refusal when ord reports a confirmed spend before outspends', async () => {
    const spent = chain.fund(externalAddress, 12_000n)
    chain.spend(spent)
    const roots = [
      spent,
      ...Array.from({ length: 2 * requestConcurrency - 1 }, () =>
        chain.fund(externalAddress, 10_000n),
      ),
    ]
    const txids = roots.map((root) => root.split(':')[0])
    const spenders = chain.hold(`txs/outspends?txids=${txids.join(',')}`)
    const heldHexes = Array.from({ length: requestConcurrency }, () => chain.hold('/hex'))
    const ordOutputs = chain.hold('/outputs')
    const before = chain.requests.length
    const reading = readPreviousOutputs(roots, 'regtest', { marketRoots: true }).catch(
      (error: unknown) => error,
    )

    await Promise.all([spenders.held, ordOutputs.held, ...heldHexes.map((read) => read.held)])
    ordOutputs.release()
    await new Promise((resolve) => setTimeout(resolve, 0))
    // Releasing an active hex while outspends is still in flight must not start queued downloads.
    heldHexes.pop()?.release()
    await new Promise((resolve) => setTimeout(resolve, 0))
    spenders.release()
    for (const read of heldHexes) read.release()

    expect(siteProblemOf(await reading)).toMatchObject({
      code: providerErrorCodes.invalidParams,
      message: 'A market package root is already spent.',
    })
    const downloads = chain.requests.slice(before).filter((url) => url.endsWith('/hex'))
    expect(downloads).toHaveLength(requestConcurrency)
  })

  it('preserves the missing-output invalid-params refusal when ord returns 404 before Esplora hex finishes', async () => {
    const confirmed = chain.fund(externalAddress, 10_000n)
    const [txid = ''] = confirmed.split(':')
    const missing = `${txid}:9`
    const heldHex = chain.hold(`tx/${txid}/hex`)
    const ordMissing = Promise.withResolvers<void>()
    const answerRequest = chain.fetch.getMockImplementation()
    chain.fetch.mockImplementation(async (url, init) => {
      if (String(url).endsWith('/outputs')) {
        ordMissing.resolve()
        return new Response(`output ${missing} not found`, { status: 404 })
      }
      return answerRequest?.(url, init) ?? Response.error()
    })

    const reading = readPreviousOutputs([missing], 'regtest').catch((error: unknown) => error)

    await Promise.all([ordMissing.promise, heldHex.held])
    await new Promise((resolve) => setTimeout(resolve, 0))
    heldHex.release()

    expect(siteProblemOf(await reading)).toMatchObject({
      code: providerErrorCodes.invalidParams,
      message: `${missing} doesn't exist`,
    })

    // When every output actually exists on chain, an ord 404 still surfaces as a chain failure (-1003).
    const valid = await readPreviousOutputs([confirmed], 'regtest').catch((error: unknown) => error)
    expect(siteProblemOf(valid)).toMatchObject({ code: chainFailure.code })
  })

  it('releases status workers for cached unconfirmed parents before downloading their hex', async () => {
    const cached = Array.from({ length: statsConcurrency }, () =>
      chain.fund(externalAddress, 10_000n, { confirmed: false }),
    )
    await readPreviousOutputs(cached, 'regtest')
    const freshConfirmed = chain.fund(externalAddress, 11_000n)
    const before = chain.requests.length
    const heldHexes = Array.from({ length: requestConcurrency }, () => chain.hold('/hex'))
    const ordOutputs = chain.hold('/outputs')
    const reading = readPreviousOutputs([...cached, freshConfirmed], 'regtest')

    // All cached unconfirmed parents release their status workers immediately so the 19th
    // confirmed parent's status check and the ord read start while all hex slots are still held.
    await Promise.all([ordOutputs.held, ...heldHexes.map((read) => read.held)])
    const inFlight = chain.requests.slice(before)
    ordOutputs.release()
    for (const read of heldHexes) read.release()

    expect((await reading).size).toBe(cached.length + 1)
    expect(inFlight).toContain(`${esploraUrl}tx/${freshConfirmed.split(':')[0]}/status`)
    expect(inFlight.filter((url) => url.endsWith('/hex'))).toHaveLength(requestConcurrency)
  })

  it('stops queued funding downloads when the outspend check finds a spent market root', async () => {
    const spent = chain.fund(externalAddress, 12_000n)
    chain.spend(spent)
    const roots = [
      spent,
      ...Array.from({ length: 2 * requestConcurrency - 1 }, () =>
        chain.fund(externalAddress, 10_000n),
      ),
    ]
    const txids = roots.map((root) => root.split(':')[0])
    const spenders = chain.hold(`txs/outspends?txids=${txids.join(',')}`)
    const held = Array.from({ length: requestConcurrency }, () => chain.hold('/hex'))
    const before = chain.requests.length
    const result = expect(
      readPreviousOutputs(roots, 'regtest', { marketRoots: true }),
    ).rejects.toThrow('A market package root is already spent.')

    await Promise.all([spenders.held, ...held.map((read) => read.held)])
    spenders.release()
    await new Promise((resolve) => setTimeout(resolve, 0))
    for (const read of held) read.release()
    await result

    const downloads = chain.requests.slice(before).filter((url) => url.endsWith('/hex'))
    expect(downloads).toHaveLength(requestConcurrency)
  })

  it("stops a listing's queued funding reads when its tip read fails", async () => {
    const inputs = Array.from({ length: 2 * requestConcurrency }, () =>
      chain.fund(externalAddress, 10_000n),
    )
    const fundings = inputs.map((input) => `${esploraUrl}tx/${input.split(':')[0]}`)
    const held = fundings.slice(0, requestConcurrency).map((url) => chain.hold(url))
    const answerRequest = chain.fetch.getMockImplementation()
    chain.fetch.mockImplementation(async (url, init) =>
      String(url).endsWith('/blocks')
        ? new Response('Forbidden', { status: 403 })
        : (answerRequest?.(url, init) ?? Response.error()),
    )
    const before = chain.requests.length
    const result = expect(
      readListingCoins(await requireActiveWallet(), 'regtest', inputs),
    ).rejects.toThrow()

    await Promise.all(held.map((read) => read.held))
    await new Promise((resolve) => setTimeout(resolve, 0))
    for (const read of held) read.release()
    await result
    await new Promise((resolve) => setTimeout(resolve, 0))

    const started = chain.requests.slice(before).filter((url) => fundings.includes(url))
    expect(started).toHaveLength(requestConcurrency)
  })

  it("stops a listing's queued funding reads when its session snapshot read fails", async () => {
    const wallet = await requireActiveWallet()
    const snapshotKey = sessionKeys.snapshot(wallet.id, 'regtest')
    const inputs = Array.from({ length: 2 * requestConcurrency }, () =>
      chain.fund(externalAddress, 10_000n),
    )
    const fundings = inputs.map((input) => `${esploraUrl}tx/${input.split(':')[0]}`)
    const held = fundings.slice(0, requestConcurrency).map((url) => chain.hold(url))
    const failSnapshot = Promise.withResolvers<never>()
    const originalGet = fakeBrowser.storage.session.get.bind(fakeBrowser.storage.session)
    const getSpy = vi.spyOn(fakeBrowser.storage.session, 'get').mockImplementation((keys) => {
      if (keys === snapshotKey) return failSnapshot.promise
      return originalGet(keys as never)
    })

    try {
      const before = chain.requests.length
      const reading = readListingCoins(wallet, 'regtest', inputs).catch((error: unknown) => error)

      await Promise.all(held.map((read) => read.held))
      failSnapshot.reject(new Error('Session storage unavailable'))
      await new Promise((resolve) => setTimeout(resolve, 0))
      for (const read of held) read.release()

      expect(await reading).toEqual(new Error('Session storage unavailable'))
      const started = chain.requests.slice(before).filter((url) => fundings.includes(url))
      expect(started).toHaveLength(requestConcurrency)
    } finally {
      getSpy.mockRestore()
    }
  })

  it('cancels market reads on a snapshot failure while account setup is still pending', async () => {
    const wallet = await requireActiveWallet()
    const snapshotKey = sessionKeys.snapshot(wallet.id, 'regtest')
    const failure = new Error('Session storage unavailable')
    const resumeAccount = Promise.withResolvers<void>()
    const tipSettled = Promise.withResolvers<void>()
    const session = fakeBrowser.storage.session
    const get = session.get.bind(session)
    const getSpy = vi.spyOn(session, 'get').mockImplementation(async (keys) => {
      if (keys === snapshotKey) throw failure
      const values = await get(keys as never)
      if (keys === sessionKeys.dataKey) await resumeAccount.promise
      return values
    })

    const before = chain.requests.length
    const reading = withFundingReads((trackRead) => {
      // A root read already in flight finishes when the shared tracker cancels it.
      const roots = trackRead(
        (signal) =>
          new Promise<Map<string, never>>((resolve) => {
            signal?.addEventListener('abort', () => resolve(new Map<string, never>()), {
              once: true,
            })
          }),
      )
      return readMarketListingCoins(wallet, 'regtest', roots, (read, kind) =>
        trackRead(read, kind).finally(tipSettled.resolve),
      )
    }).catch((error: unknown) => error)

    try {
      const early = await Promise.race([
        reading,
        new Promise<void>((resolve) => setTimeout(resolve, 0)),
      ])
      expect(early).toBe(failure)
    } finally {
      resumeAccount.resolve()
      await Promise.all([reading, tipSettled.promise])
      getSpy.mockRestore()
    }
    expect(chain.requests.slice(before)).not.toContain(`${esploraUrl}blocks`)
  })

  it('shares the hex download limit between cached mempool parents and uncached parents', async () => {
    const cached = Array.from({ length: 19 }, () =>
      chain.fund(externalAddress, 10_000n, { confirmed: false }),
    )
    await readPreviousOutputs(cached, 'regtest')
    const fresh = chain.fund(externalAddress, 11_000n, { confirmed: false })
    const before = chain.requests.length
    const held = Array.from({ length: requestConcurrency }, () => chain.hold('/hex'))
    const reading = readPreviousOutputs([...cached, fresh], 'regtest')

    await Promise.all(held.map((read) => read.held))
    await new Promise((resolve) => setTimeout(resolve, 0))
    const inFlight = chain.requests.slice(before)
    for (const read of held) read.release()

    expect((await reading).size).toBe(cached.length + 1)
    expect(inFlight.filter((url) => url.endsWith('/status')).length).toBeGreaterThan(
      requestConcurrency,
    )
    expect(inFlight.filter((url) => url.endsWith('/hex'))).toHaveLength(requestConcurrency)
  })

  it('checks tx status + hex without full tx JSON, reuses confirmed outputs until lock, and still checks mempool existence', async () => {
    const confirmed = chain.fund(externalAddress, 15_000n)
    const [confirmedTxid = ''] = confirmed.split(':')
    const first = await readPreviousOutputs([confirmed], 'regtest')

    expect(first.get(confirmed)?.value).toBe(15_000n)
    expect(chain.requests).toContain(`${esploraUrl}tx/${confirmedTxid}/status`)
    expect(chain.requests).toContain(`${esploraUrl}tx/${confirmedTxid}/hex`)
    expect(chain.requests).not.toContain(`${esploraUrl}tx/${confirmedTxid}`)

    // A second confirmed read rechecks /status without re-downloading /hex.
    const beforeRepeat = chain.requests.length
    const second = await readPreviousOutputs([confirmed], 'regtest')
    const repeatRequests = chain.requests.slice(beforeRepeat)

    expect(second.get(confirmed)?.value).toBe(15_000n)
    expect(repeatRequests).toContain(`${esploraUrl}tx/${confirmedTxid}/status`)
    expect(repeatRequests).not.toContain(`${esploraUrl}tx/${confirmedTxid}/hex`)

    // Locking clears verified outputs so the next session downloads /hex again.
    await lock()
    await unlock(vaultPassword)
    const beforeAfterUnlock = chain.requests.length
    await readPreviousOutputs([confirmed], 'regtest')
    expect(chain.requests.slice(beforeAfterUnlock)).toContain(
      `${esploraUrl}tx/${confirmedTxid}/hex`,
    )

    // Unconfirmed transactions still fetch /hex on repeat reads because /status answers
    // { confirmed: false } even after eviction.
    const unconfirmed = chain.fund(externalAddress, 12_000n, { confirmed: false })
    const [unconfirmedTxid = ''] = unconfirmed.split(':')

    await readPreviousOutputs([unconfirmed], 'regtest')
    const beforeMempoolRepeat = chain.requests.length
    await readPreviousOutputs([unconfirmed], 'regtest')
    expect(chain.requests.slice(beforeMempoolRepeat)).toContain(
      `${esploraUrl}tx/${unconfirmedTxid}/hex`,
    )

    // Confirmed status with a 404 hex fails as a chain read error.
    const missing = chain.fund(externalAddress, 9_000n)
    const [missingTxid = ''] = missing.split(':')
    const answerRequest = chain.fetch.getMockImplementation()
    if (!answerRequest) throw new Error('The fake chain answers every request')
    chain.fetch.mockImplementation(async (url, init) =>
      String(url) === `${esploraUrl}tx/${missingTxid}/hex`
        ? new Response('Not found', { status: 404 })
        : answerRequest(url, init),
    )
    await expect(readPreviousOutputs([missing], 'regtest')).rejects.toThrow(
      'returned no transaction hex',
    )
  })

  it('deduplicates funding and other-input reads across PSBTs while enforcing per-PSBT supplied parents', async () => {
    const firstOwn = await coin(chain.fund(await paymentAddress('receive', 0), 40_000n))
    const secondOwn = await coin(chain.fund(await paymentAddress('receive', 1), 40_000n))
    const foreign = chain.fund(externalAddress, 25_000n)
    const [foreignTxid = '', foreignVout = '0'] = foreign.split(':')
    const foreignInput = inputOf({
      txid: foreignTxid,
      vout: Number(foreignVout),
      value: 25_000n,
      scriptPubKey: hex.encode(parseAddress(externalAddress, network).scriptPubKey),
    })

    const firstPsbt = psbtHex((transaction) => {
      transaction.addInput(inputOf(firstOwn))
      transaction.addInput(foreignInput)
      pay(transaction, externalAddress, 64_000n)
    })
    const secondPsbt = psbtHex((transaction) => {
      transaction.addInput(inputOf(secondOwn))
      transaction.addInput(foreignInput)
      pay(transaction, externalAddress, 64_000n)
    })

    const before = chain.requests.length
    const batch = await approved('signPsbts', { psbts: [firstPsbt, secondPsbt] })
    const batchRequests = chain.requests.slice(before)

    expect(batch.view.kind).toBe('sign-psbt')
    expect(
      batchRequests.filter((url) => url === `${esploraUrl}tx/${foreignTxid}/hex`),
    ).toHaveLength(1)
    expect(
      batchRequests.filter((url) => url === `${esploraUrl}tx/${foreignTxid}/status`),
    ).toHaveLength(1)

    // An unpublished parent supplied only in PSBT 1 must still refuse PSBT 2.
    const unpublishedParent = new Transaction()
    unpublishedParent.addInput({ txid: '11'.repeat(32), index: 0 })
    pay(unpublishedParent, externalAddress, 15_000n)
    const parentBytes = unpublishedParent.unsignedTx
    const parentTxid = unpublishedParent.id
    const suppliedPsbt = psbtHex((transaction) => {
      transaction.addInput(inputOf(firstOwn))
      transaction.addInput({ txid: parentTxid, index: 0, nonWitnessUtxo: parentBytes })
      pay(transaction, externalAddress, 54_000n)
    })
    const unsuppliedPsbt = psbtHex((transaction) => {
      transaction.addInput(inputOf(secondOwn))
      transaction.addInput({
        txid: parentTxid,
        index: 0,
        witnessUtxo: {
          script: parseAddress(externalAddress, network).scriptPubKey,
          amount: 15_000n,
        },
      })
      pay(transaction, externalAddress, 54_000n)
    })

    const refused = await refusal('signPsbts', { psbts: [suppliedPsbt, unsuppliedPsbt] })
    expect(refused.view).toMatchObject({
      kind: 'refused',
      problem: expect.stringContaining("isn't on the network yet"),
    })
  })

  it('skips loading miniscript addresses when checking p2wpkh payouts', async () => {
    const state = await loadWalletState()
    const [seed] = state.wallets
    if (!seed) throw new Error('Expected a seed wallet')

    const withMiniscript = {
      ...state,
      wallets: [
        ...state.wallets,
        {
          id: 'vault',
          name: 'Vault',
          kind: 'miniscript' as const,
          parentWalletId: seed.id,
          network: 'regtest' as const,
          descriptor: 'wsh(pk(key))',
          localKeys: [0],
          createdAt: 0,
          createdAtHeight: 0,
          backupOfferedAt: null,
          backupExportedAt: null,
        },
      ],
    }
    const deriveSpy = vi.spyOn(miniscriptAddressService, 'miniscriptAddresses')
    const payout = await paymentAddress('receive', 0)

    try {
      const matches = await localPayouts(
        withMiniscript,
        'regtest',
        [{ address: payout }],
        'market-payout',
      )

      expect(matches).toEqual([{ id: seed.id, name: seed.name, indexes: [0] }])
      expect(deriveSpy).not.toHaveBeenCalled()
    } finally {
      deriveSpy.mockRestore()
    }
  })

  it('rechecks unconfirmed funding parents before showing Sign again while still caching confirmed ones', async () => {
    const pending = await coin(
      chain.fund(await paymentAddress('receive', 0), 20_000n, { confirmed: false }),
    )
    const pendingPsbt = psbtHex((transaction) => {
      transaction.addInput(inputOf(pending))
      pay(transaction, externalAddress, 19_000n)
    })

    const firstPending = failureOf(call('signPsbt', { psbt: pendingPsbt }))
    const firstPendingId = await waitingRequest(page.requests.length + 1)
    expect((await approvalView(firstPendingId)).kind).toBe('sign-psbt')
    await rejectApproval(firstPendingId)
    await firstPending

    // Replacing the unconfirmed parent within the 15-second sync window must refuse before Sign.
    chain.drop(pending.txid)
    const secondPending = failureOf(call('signPsbt', { psbt: pendingPsbt }))
    const secondPendingId = await waitingRequest(page.requests.length + 1)
    const secondPendingView = await approvalView(secondPendingId)
    await rejectApproval(secondPendingId)
    await secondPending
    expect(secondPendingView.kind).toBe('refused')

    // Confirmed coins still reuse verified outputs without re-downloading /hex.
    const confirmed = await coin(chain.fund(await paymentAddress('receive', 1), 20_000n))
    const confirmedPsbt = psbtHex((transaction) => {
      transaction.addInput(inputOf(confirmed))
      pay(transaction, externalAddress, 19_000n)
    })

    const firstConfirmed = failureOf(call('signPsbt', { psbt: confirmedPsbt }))
    const firstConfirmedId = await waitingRequest(page.requests.length + 1)
    expect((await approvalView(firstConfirmedId)).kind).toBe('sign-psbt')
    await rejectApproval(firstConfirmedId)
    await firstConfirmed

    const beforeRepeat = chain.requests.length
    const secondConfirmed = failureOf(call('signPsbt', { psbt: confirmedPsbt }))
    const secondConfirmedId = await waitingRequest(page.requests.length + 1)
    expect((await approvalView(secondConfirmedId)).kind).toBe('sign-psbt')
    await rejectApproval(secondConfirmedId)
    await secondConfirmed
    expect(chain.requests.slice(beforeRepeat)).not.toContain(
      `${esploraUrl}tx/${confirmed.txid}/hex`,
    )
  })

  it('scans standard wallets directly without parsing payout addresses and classifies lazily for miniscript wallets', async () => {
    const state = await loadWalletState()
    const [seed] = state.wallets
    if (!seed) throw new Error('Expected a seed wallet')

    const payout = await paymentAddress('receive', 0)
    const taproot = [await ordinalsAddress(0), await ordinalsAddress(1), await ordinalsAddress(2)]
    const parseSpy = vi.spyOn(core, 'parseAddress')
    const deriveSpy = vi.spyOn(miniscriptAddressService, 'miniscriptAddresses')

    try {
      const standardMatches = await localPayouts(
        state,
        'regtest',
        [{ address: taproot[0] ?? null }, { address: taproot[1] ?? null }, { address: payout }],
        'market-payout',
      )
      expect(standardMatches).toEqual([{ id: seed.id, name: seed.name, indexes: [0] }])
      expect(parseSpy).not.toHaveBeenCalled()

      const privateKey = await addPrivateKeyWallet({
        name: 'Single',
        privateKey: '1'.padStart(64, '0'),
        scriptType: 'p2wpkh',
      })
      const withPrivateKey = await loadWalletState()
      const privateKeyRecord = withPrivateKey.wallets.find((wallet) => wallet.id === privateKey.id)
      if (!privateKeyRecord) throw new Error('Expected private-key wallet')
      const privateKeyOnly = { ...withPrivateKey, wallets: [privateKeyRecord] }
      parseSpy.mockClear()
      expect(
        await localPayouts(
          privateKeyOnly,
          'regtest',
          [{ address: taproot[0] ?? null }, { address: payout }],
          'market-payout',
        ),
      ).toEqual([])
      expect(parseSpy).not.toHaveBeenCalled()

      const miniscriptWallet = {
        id: 'vault',
        name: 'Vault',
        kind: 'miniscript' as const,
        parentWalletId: seed.id,
        network: 'regtest' as const,
        descriptor: 'wsh(pk(key))',
        localKeys: [0],
        createdAt: 0,
        createdAtHeight: 0,
        backupOfferedAt: null,
        backupExportedAt: null,
      }
      const withMiniscript = { ...state, wallets: [...state.wallets, miniscriptWallet] }
      parseSpy.mockClear()
      expect(
        await localPayouts(
          withMiniscript,
          'regtest',
          [{ address: taproot[0] ?? null }, { address: taproot[1] ?? null }],
          'past-restore-window',
        ),
      ).toEqual([])
      expect(parseSpy).not.toHaveBeenCalled()
      expect(deriveSpy).not.toHaveBeenCalled()

      deriveSpy.mockResolvedValueOnce({
        layout: 'lanes',
        ordinalsChain: false,
        ordinals: () => {
          throw new Error('unexpected ordinals lookup')
        },
        payment: (_chain, index) => ({
          address: index === 0 ? (taproot[2] ?? externalAddress) : externalAddress,
          role: 'receive',
          spend: {
            kind: 'script',
            outputType: 'p2tr',
            walletId: miniscriptWallet.id,
            chain: 'receive',
            index,
            path: null,
          },
        }),
      })
      parseSpy.mockClear()
      const miniscriptMatches = await localPayouts(
        withMiniscript,
        'regtest',
        [
          { address: taproot[0] ?? null },
          { address: taproot[1] ?? null },
          { address: taproot[2] ?? null },
        ],
        'market-payout',
      )
      expect(miniscriptMatches).toEqual([{ id: 'vault', name: 'Vault', indexes: [0] }])
      expect(parseSpy).toHaveBeenCalledTimes(1)
      expect(deriveSpy).toHaveBeenCalledTimes(1)
    } finally {
      deriveSpy.mockRestore()
      parseSpy.mockRestore()
    }
  })

  it('refuses a locked input before fetching funding transactions for the rest of a batch', async () => {
    const locked = await coin(chain.fund(await paymentAddress('receive', 0), 40_000n))
    const other = await coin(chain.fund(await paymentAddress('receive', 1), 40_000n))
    const foreign = chain.fund(externalAddress, 25_000n)
    const [foreignTxid = '', foreignVout = '0'] = foreign.split(':')

    await setOutpointLocked(outpointOf(locked), true)
    await syncActiveWallet()

    const firstPsbt = psbtHex((transaction) => {
      transaction.addInput(inputOf(locked))
      pay(transaction, externalAddress, 39_000n)
    })
    const secondPsbt = psbtHex((transaction) => {
      transaction.addInput(inputOf(other))
      transaction.addInput(
        inputOf({
          txid: foreignTxid,
          vout: Number(foreignVout),
          value: 25_000n,
          scriptPubKey: hex.encode(parseAddress(externalAddress, network).scriptPubKey),
        }),
      )
      pay(transaction, externalAddress, 64_000n)
    })

    const before = chain.requests.length
    const refused = await refusal('signPsbts', { psbts: [firstPsbt, secondPsbt] })

    expect(refused.view).toMatchObject({
      kind: 'refused',
      problem: expect.stringContaining('Input 0 is locked'),
    })
    expect(chain.requests.slice(before)).toEqual([])
  })

  it('shares a funding transaction download between a wallet input and an external input', async () => {
    const sharedTxid = chain.payIn(
      [
        { address: await paymentAddress('receive', 0), value: 40_000n },
        { address: externalAddress, value: 25_000n },
      ],
      true,
    )
    const own = await coin(`${sharedTxid}:0`)
    const psbt = psbtHex((transaction) => {
      transaction.addInput(inputOf(own))
      transaction.addInput(
        inputOf({
          txid: sharedTxid,
          vout: 1,
          value: 25_000n,
          scriptPubKey: hex.encode(parseAddress(externalAddress, network).scriptPubKey),
        }),
      )
      pay(transaction, externalAddress, 64_000n)
    })

    const before = chain.requests.length
    const result = await approved('signPsbt', { psbt })

    expect(result.view.kind).toBe('sign-psbt')
    expect(
      chain.requests.slice(before).filter((url) => url === `${esploraUrl}tx/${sharedTxid}/hex`),
    ).toHaveLength(1)
  })

  it('releases completed shared parent reads immediately instead of waiting for a second reader', async () => {
    const txid = 'ab'.repeat(32)
    const gate = Promise.withResolvers<void>()
    let calls = 0
    const decoded = new Transaction()
    const base = {
      decodedTransaction: vi.fn(async () => {
        calls += 1
        if (calls === 1) await gate.promise
        return decoded
      }),
    } as unknown as Parameters<typeof readingSharedParentsOnce>[0]
    const shared = readingSharedParentsOnce(base, new Set([txid]), new Set())

    // Two concurrent readers share the single in-flight read.
    const first = shared.decodedTransaction(txid)
    const second = shared.decodedTransaction(txid)
    expect(calls).toBe(1)
    gate.resolve()
    expect(await Promise.all([first, second])).toEqual([decoded, decoded])

    // Once settled, nothing stays retained in the map even if only one reader ran.
    await shared.decodedTransaction(txid)
    await shared.decodedTransaction(txid)
    expect(calls).toBe(3)
  })
})

describe('a listing reviewed against its own coins', () => {
  function listingOf(listed: WalletUtxo, payout: string) {
    return psbtHex((transaction) => {
      transaction.addInput(inputOf(listed, { sighashType: listingSighash }))
      pay(transaction, payout, 50_000n)
    })
  }

  it("reads the coin it lists and none of the wallet's addresses", async () => {
    chain.fund(await paymentAddress('receive', 0), 40_000n)
    const outpoint = chain.fund(await ordinalsAddress(0), 2_000n)
    const other = chain.fund(await ordinalsAddress(0), 2_000n)
    chain.inscribe(outpoint, fakeInscriptionId('listed alone'))
    chain.inscribe(other, fakeInscriptionId('not listed'))
    const listed = await coin(outpoint)
    const payout = await paymentAddress('receive', 1)

    invalidateSync()
    const before = chain.requests.length
    const { view, answer } = await approved('signPsbt', { psbt: listingOf(listed, payout) })
    const requests = chain.requests.slice(before)

    expect(view).toMatchObject({
      kind: 'sign-psbt',
      psbts: [{ listings: [{ outpoint, payment: { address: payout, own: 'receive' } }] }],
    })
    expect(typeof answer).toBe('string')
    expect(requests.filter((url) => url.includes('/address'))).toEqual([])
    expect(requests).toContain(`${esploraUrl}tx/${listed.txid}`)
  })

  it('is reviewed against a sync under fifteen seconds old, reading nothing more', async () => {
    const outpoint = chain.fund(await ordinalsAddress(0), 2_000n)
    chain.inscribe(outpoint, fakeInscriptionId('listed after a sync'))
    const listed = await coin(outpoint)
    const before = chain.requests.length

    const { view } = await approved('signPsbt', {
      psbt: listingOf(listed, await paymentAddress('receive', 1)),
    })

    expect(view).toMatchObject({ kind: 'sign-psbt', psbts: [{ listings: [{ outpoint }] }] })
    expect(chain.requests.slice(before)).toEqual([])
  })

  it('opens the single or batch listing shell for the number of PSBTs in signPsbts', async () => {
    const address = await ordinalsAddress()
    const payout = await paymentAddress('receive', 1)
    const first = listingOf(await coin(chain.fund(address, 2_000n)), payout)
    const second = listingOf(await coin(chain.fund(address, 3_000n)), payout)
    const create = vi.mocked(fakeBrowser.windows.create)
    const before = create.mock.calls.length

    for (const psbts of [[first], [first, second]]) {
      const { view } = await approved('signPsbts', { psbts })
      expect(view.kind).toBe('sign-psbt')
    }

    const hints = create.mock.calls
      .slice(before)
      .map(([data]) => new URL(String(data?.url)).searchParams.get('hint'))
    expect(hints).toEqual(['listing', 'listing-batch'])
  })

  it('reuses the listing outpoints scanned for the popup hint when the sync is stale', async () => {
    const outpoint = chain.fund(await ordinalsAddress(0), 2_000n)
    chain.inscribe(outpoint, fakeInscriptionId('reused listing hint'))
    const listed = await coin(outpoint)
    const psbt = listingOf(listed, await paymentAddress('receive', 1))

    const getInput = vi.spyOn(Transaction.prototype, 'getInput')
    try {
      await approved('signPsbt', { psbt })
      const freshCalls = getInput.mock.calls.length

      getInput.mockClear()
      invalidateSync()
      await approved('signPsbt', { psbt })
      expect(getInput.mock.calls.length).toBe(freshCalls)
    } finally {
      getInput.mockRestore()
    }
  })

  it('short-circuits listingOutpoints before cloning remaining inputs and avoids re-cloning asked inputs', () => {
    const build = (count: number, firstSighash?: number) => {
      const transaction = new Transaction()
      for (let index = 0; index < count; index += 1) {
        transaction.addInput({
          txid: `${index.toString(16).padStart(2, '0')}${'ab'.repeat(31)}`,
          index: 0,
          ...(index === 0 && firstSighash !== undefined ? { sighashType: firstSighash } : {}),
        })
      }
      return { psbt: new Uint8Array(), transaction, toSign: null, finalize: false }
    }

    const firstListing = build(5, listingSighash)
    const secondNonListing = build(5, SigHash.ALL)
    const firstSpy = vi.spyOn(firstListing.transaction, 'getInput')
    const secondSpy = vi.spyOn(secondNonListing.transaction, 'getInput')

    expect(
      psbtSigning.listingOutpoints([
        { ...firstListing, toSign: [{ index: 0 }] },
        { ...secondNonListing, toSign: [{ index: 0 }] },
      ]),
    ).toBeNull()
    expect(firstSpy).toHaveBeenCalledTimes(1)
    expect(secondSpy).toHaveBeenCalledTimes(1)

    const allInputsNonListing = build(5, SigHash.ALL)
    const allSpy = vi.spyOn(allInputsNonListing.transaction, 'getInput')
    expect(psbtSigning.listingOutpoints([allInputsNonListing])).toBeNull()
    expect(allSpy).toHaveBeenCalledTimes(1)

    const valid = build(3, listingSighash)
    const validSpy = vi.spyOn(valid.transaction, 'getInput')
    const outpoints = psbtSigning.listingOutpoints([
      { ...valid, toSign: [{ index: 0 }, { index: 0 }] },
    ])
    expect(outpoints).toHaveLength(3)
    expect(validSpy).toHaveBeenCalledTimes(3)
  })

  it('refuses a coin something spent since the last sync', async () => {
    const outpoint = chain.fund(await ordinalsAddress(0), 2_000n)
    chain.inscribe(outpoint, fakeInscriptionId('sold elsewhere'))
    const listed = await coin(outpoint)

    chain.spend(outpoint)
    invalidateSync()

    const { view } = await approved('signPsbt', {
      psbt: listingOf(listed, await paymentAddress('receive', 1)),
      options: { toSignInputs: [{ index: 0 }] },
    })

    expect(view).toMatchObject({
      kind: 'refused',
      problem: `Input 0 (${outpoint}) isn't a coin of this wallet`,
    })
  })

  it('is reviewed against a sync until one has scanned the account for the addresses it used', async () => {
    // A payment at index 10 brings the listed coin at 25 inside the gap a scan reaches.
    chain.fund(await paymentAddress('receive', 10), 1_000n)
    const outpoint = chain.fund(await paymentAddress('receive', 25), 2_000n)
    const listed = await coin(outpoint)
    const wallet = await requireActiveWallet()

    await updateAccountState(wallet.id, 'regtest', (account) => ({
      ...account,
      scanned: false,
      usedReceiveIndexes: [],
    }))
    invalidateSync()

    const { view } = await approved('signPsbt', {
      psbt: listingOf(listed, externalAddress),
      options: { toSignInputs: [{ index: 0 }] },
    })

    expect(view).toMatchObject({ kind: 'sign-psbt', psbts: [{ listings: [{ outpoint }] }] })
  })

  it("tells the wallet's coin apart among the inputs it leaves unsigned", async () => {
    const outpoint = chain.fund(await ordinalsAddress(0), 546n)
    chain.inscribe(outpoint, fakeInscriptionId('listed beside another'))
    const listed = await coin(outpoint)
    // Paid after the last sync, at an address no sync has found used.
    const unsynced = await paymentAddress('receive', 5)
    const carrier = chain.fund(unsynced, 600n)
    chain.inscribe(carrier, fakeInscriptionId('carried along'))
    const [txid = '', vout = '0'] = carrier.split(':')
    const listing = psbtHex((transaction) => {
      transaction.addInput(inputOf(listed, { sighashType: listingSighash }))
      transaction.addInput({
        txid,
        index: Number(vout),
        witnessUtxo: { script: parseAddress(unsynced, network).scriptPubKey, amount: 600n },
      })
      pay(transaction, externalAddress, 50_000n)
    })

    invalidateSync()

    const { view } = await approved('signPsbt', {
      psbt: listing,
      options: { toSignInputs: [{ index: 0 }] },
    })

    expect(view).toMatchObject({
      kind: 'sign-psbt',
      psbts: [
        {
          atRiskInscriptions: [{ input: 1, inscriptions: [{ number: expect.any(Number) }] }],
          ownNotices: expect.arrayContaining([
            expect.stringContaining('The payment for input 0 goes to someone else'),
            expect.stringContaining(
              "Input 1 spends a coin of this wallet that Saffron isn't signing",
            ),
          ]),
        },
      ],
    })
    // The read found the address paid, so Receive no longer offers it.
    expect((await activeAccountState()).usedReceiveIndexes).toContain(5)
  })
})
