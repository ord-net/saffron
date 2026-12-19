import { hex } from '@scure/base'
import { p2ms, p2sh, p2wpkh, p2wsh, Script, Transaction } from '@scure/btc-signer'
import { describe, expect, it } from 'vitest'
import {
  parseAddress,
  psbtParent,
  psbtParentProblem,
  type SitePsbtReview,
  untraceableChainedOutputs,
  type WalletUtxo,
} from '../src'
import { external, fakeTxid, inscriptionId, keys, network, walletUtxo } from './wallet-fixtures'

type ReviewedInput = SitePsbtReview['inputs'][number]
type PsbtInput = Parameters<Transaction['addInput']>[0]

const unverifiedMessage = "Can't verify the final transaction ID of the parent at input 0."
const nestedRedeem = p2wpkh(hex.decode(keys.nested.publicKey), network.addressFormat)
const otherRedeem = p2wpkh(hex.decode(keys.receive.publicKey), network.addressFormat)
const multisig = p2ms(1, [hex.decode(keys.receive.publicKey)])
const nestedMultisig = p2wsh(multisig, network.addressFormat)

function noCoin(): WalletUtxo | undefined {
  return undefined
}

function unsigned(inputs: PsbtInput[]): Transaction {
  const transaction = new Transaction()

  // First, since btc-signer adds no output once an input is final.
  transaction.addOutput({
    script: parseAddress(external.segwit, network).scriptPubKey,
    amount: 9_000n,
  })

  for (const input of inputs) transaction.addInput(input)

  return transaction
}

function reviewOf(inputs: Partial<ReviewedInput>[], outputValues: bigint[] = []): SitePsbtReview {
  return {
    txid: fakeTxid(0),
    commitment: 'whole',
    inputs: inputs.map((input, index) => ({
      index,
      outpoint: `${fakeTxid(index + 1)}:0`,
      value: 10_000n,
      address: keys.receive.address,
      own: false,
      signs: false,
      inscriptions: [],
      inscriptionCount: input.inscriptions?.length ?? 0,
      ...input,
    })),
    outputs: outputValues.map((value, index) => ({
      index,
      address: external.segwit,
      script: null,
      value,
      own: null,
      inscriptions: [],
      inscriptionCount: 0,
    })),
    listings: [],
    fee: 0n,
    feeRate: null,
    leaving: null,
    atRiskInscriptions: [],
    leavingInscriptions: [],
    possibleParents: [],
    unprotectedInscriptions: [],
    ownNotices: [],
    dangerNotices: [],
    otherNotices: [],
  }
}

describe('the final transaction ID of a parent PSBT', () => {
  it('is the unsigned one when every input is native SegWit', () => {
    const transaction = unsigned([
      { txid: fakeTxid(1), index: 0 },
      { txid: fakeTxid(2), index: 0 },
    ])
    const parent = psbtParent(transaction, noCoin, network)
    const review = reviewOf([{ address: keys.receive.address }, { address: keys.ordinals.address }])

    expect(parent.txid).toBe(transaction.id)
    expect(psbtParentProblem(parent, review, network)).toBeNull()
  })

  it('includes the redeem script of the wallet’s nested SegWit coin', () => {
    const coin = walletUtxo(1, keys.nested, 10_000n)
    const outpoint = { txid: coin.txid, index: coin.vout }
    const parent = psbtParent(unsigned([outpoint]), () => coin, network)
    const signed = unsigned([
      {
        ...outpoint,
        witnessUtxo: { script: hex.decode(coin.scriptPubKey), amount: coin.value },
        redeemScript: nestedRedeem.script,
      },
    ])

    signed.signIdx(keys.nested.privateKey, 0)
    signed.finalize()

    expect(parent.txid).toBe(Transaction.fromRaw(signed.extract()).id)
    expect(psbtParentProblem(parent, reviewOf([{ address: coin.address }]), network)).toBeNull()
  })

  it('includes the redeem script a co-signer’s nested multisig coin supplies', () => {
    const transaction = unsigned([
      { txid: fakeTxid(1), index: 0, redeemScript: nestedMultisig.script },
    ])
    const parent = psbtParent(transaction, noCoin, network)
    const address = p2sh(nestedMultisig, network.addressFormat).address

    expect(parent.txid).not.toBe(transaction.id)
    expect(psbtParentProblem(parent, reviewOf([{ address }]), network)).toBeNull()
  })

  it.each([
    {
      name: 'a redeem script that another P2SH coin hashes to',
      input: { redeemScript: otherRedeem.script },
      address: keys.nested.address,
    },
    {
      name: 'a legacy multisig redeem script, whose signatures the script signature still takes',
      input: { redeemScript: multisig.script },
      address: p2sh(multisig, network.addressFormat).address,
    },
    {
      name: 'a nested SegWit coin with no redeem script yet',
      input: {},
      address: keys.nested.address,
    },
    {
      name: 'a script signature on a native SegWit coin',
      input: { finalScriptSig: Script.encode([nestedRedeem.script]) },
      address: keys.receive.address,
    },
    {
      name: 'a Legacy coin, whose signature the script signature takes',
      input: {},
      address: keys.legacy.address,
    },
    { name: 'a coin with no address', input: {}, address: null },
  ])('is unverified with $name', ({ input, address }) => {
    const transaction = unsigned([{ txid: fakeTxid(1), index: 0, ...input }])
    const parent = psbtParent(transaction, noCoin, network)

    expect(psbtParentProblem(parent, reviewOf([{ address }]), network)).toBe(unverifiedMessage)
  })
})

describe('the outputs of a parent PSBT whose inscriptions can’t be traced', () => {
  const carried = [inscriptionId(1)]
  const everyInput = () => true

  it('are none when each carrier lands whole in one output', () => {
    const review = reviewOf([{ inscriptions: carried }, { value: 5_000n }], [10_000n, 4_000n])

    expect(untraceableChainedOutputs(review, everyInput)).toEqual(new Set())
  })

  it('are the ones a carrier splits across', () => {
    const review = reviewOf([{ inscriptions: carried }], [6_000n, 3_000n, 500n])

    expect(untraceableChainedOutputs(review, everyInput)).toEqual(new Set([0, 1, 2]))
  })

  it('are the ones an input with unknown inscriptions pays', () => {
    const review = reviewOf([{}, { value: 5_000n }], [10_000n, 4_000n])
    const untraceable = untraceableChainedOutputs(review, ({ index }) => index !== 1)

    expect(untraceable).toEqual(new Set([1]))
  })

  it('are not worked out while an input’s value is unknown', () => {
    const review = reviewOf([{ value: null }], [9_000n])

    expect(() => untraceableChainedOutputs(review, everyInput)).toThrow(
      'The parent has an input with an unknown value.',
    )
  })
})
