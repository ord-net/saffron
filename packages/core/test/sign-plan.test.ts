import { base64, hex } from '@scure/base'
import { Transaction } from '@scure/btc-signer'
import { RawTx } from '@scure/btc-signer/script.js'
import { describe, expect, it } from 'vitest'
import {
  AssetAtRiskError,
  attachPreviousTransactions,
  buildBitcoinSend,
  buildInscriptionSend,
  checkedFundingBase64,
  networks,
  outpointOf,
  signPlan,
  type TransactionPlan,
  transactionIdOf,
  type WalletUtxo,
} from '../src'
import {
  external,
  inscriptionId,
  keys,
  network,
  privateKeys,
  signableUtxo,
  walletUtxo,
} from './wallet-fixtures'

function sendAll(spendable: WalletUtxo[]): TransactionPlan {
  return buildBitcoinSend({
    spendable,
    recipient: external.segwit,
    amount: 'max',
    feeRate: 1,
    changeAddress: keys.change.address,
    network,
  })
}

const mixedInputs = [
  signableUtxo(1, keys.receive, 40_000n),
  walletUtxo(2, keys.ordinals, 30_000n, { vout: 1 }),
  signableUtxo(3, keys.nested, 20_000n, { vout: 3 }),
]

function withoutPreviousTransaction(utxo: WalletUtxo): WalletUtxo {
  const { previousTransactionHex: _, ...rest } = utxo

  return rest
}

describe('signPlan', () => {
  it('checks every SegWit v0 input against its saved funding transaction again at signing', () => {
    const second = signableUtxo(1, keys.receive, 40_000n, { vout: 1 })
    const first = { ...second, vout: 0, value: 1_000n }
    const nested = signableUtxo(2, keys.nested, 20_000n)
    const inputs = [second, first, nested]
    const bare = inputs.map(withoutPreviousTransaction)
    const fundingBase64 = checkedFundingBase64(
      bare,
      new Map([nested, second].map((coin) => [coin.txid, coin.previousTransactionHex ?? ''])),
    )
    const plan = { ...sendAll(bare), fundingBase64 }

    expect(signPlan(plan, privateKeys, network)).toEqual(
      signPlan(sendAll(inputs), privateKeys, network),
    )
    expect(() => signPlan({ ...plan, fundingBase64: [] }, privateKeys, network)).toThrow(
      'needs its previous transaction',
    )
    expect(() =>
      signPlan({ ...plan, fundingBase64: fundingBase64.toReversed() }, privateKeys, network),
    ).toThrow("The previous transaction of input 0 isn't")

    const overstated = bare.map((coin, index) =>
      index === 1 ? { ...coin, value: coin.value + 1n } : coin,
    )
    expect(() => signPlan({ ...sendAll(overstated), fundingBase64 }, privateKeys, network)).toThrow(
      "isn't what its previous transaction pays",
    )
  })

  it('signs p2wpkh, p2tr and p2sh-p2wpkh inputs into a final transaction', () => {
    const plan = sendAll(mixedInputs)
    const signed = signPlan(plan, privateKeys, network)
    const transaction = Transaction.fromRaw(hex.decode(signed.transactionHex))

    expect(transaction.id).toBe(signed.txid)
    expect(transaction.inputsLength).toBe(3)

    for (const [inputIndex, utxo] of mixedInputs.entries()) {
      const input = transaction.getInput(inputIndex)

      expect(input.txid && hex.encode(input.txid)).toBe(utxo.txid)
      expect(input.index).toBe(utxo.vout)
      expect(input.sequence).toBe(0xfffffffd)
      expect(input.finalScriptWitness?.length).toBeGreaterThan(0)
    }

    expect(transaction.getInput(1).finalScriptWitness).toHaveLength(1)
    expect(transaction.getInput(1).finalScriptWitness?.[0]).toHaveLength(64)
    expect(transaction.getInput(2).finalScriptSig).toHaveLength(23)
    expect(transaction.getOutput(0).amount).toBe(90_000n - plan.fee)
  })

  it('stays within the size estimate', () => {
    const plan = sendAll(mixedInputs)
    const transaction = Transaction.fromRaw(
      hex.decode(signPlan(plan, privateKeys, network).transactionHex),
    )

    expect(transaction.vsize).toBeLessThanOrEqual(plan.virtualSize)
    expect(transaction.vsize).toBeGreaterThanOrEqual(plan.virtualSize - 2)
  })

  it('signs p2pkh inputs from their previous transaction', () => {
    const plan = sendAll([signableUtxo(4, keys.legacy, 50_000n)])
    const transaction = Transaction.fromRaw(
      hex.decode(signPlan(plan, privateKeys, network).transactionHex),
    )

    expect(transaction.getInput(0).finalScriptSig?.length).toBeGreaterThan(100)
    expect(transaction.hasWitnesses).toBe(false)
  })

  it('signs an inscription send', () => {
    const plan = buildInscriptionSend({
      inscriptionUtxo: walletUtxo(5, keys.ordinals, 546n, { inscriptions: [inscriptionId(5)] }),
      spendable: [signableUtxo(6, keys.receive, 10_000n)],
      recipient: external.taproot,
      feeRate: 1,
      changeAddress: keys.change.address,
      network,
    })
    const transaction = Transaction.fromRaw(
      hex.decode(signPlan(plan, privateKeys, network).transactionHex),
    )

    expect(transaction.getOutput(0).amount).toBe(546n)
    expect(transaction.getInput(0).finalScriptWitness).toHaveLength(1)
  })

  it('throws when a key is missing', () => {
    const plan = sendAll(mixedInputs)
    const withoutTaproot = new Map(privateKeys)

    withoutTaproot.delete(keys.ordinals.publicKey)

    expect(() => signPlan(plan, withoutTaproot, network)).toThrow(
      `No private key for input 1 (${outpointOf(mixedInputs[1] as WalletUtxo)})`,
    )
  })

  it('throws when the key cannot sign the input', () => {
    const plan = sendAll([signableUtxo(1, keys.receive, 40_000n)])
    const wrongKey = new Map([[keys.receive.publicKey, keys.change.privateKey]])

    expect(() => signPlan(plan, wrongKey, network)).toThrow('Could not sign input 0')
  })

  it('rejects a plan for another network', () => {
    expect(() => signPlan(sendAll(mixedInputs), privateKeys, networks.testnet4)).toThrow(
      'Plan is for regtest',
    )
  })

  it('rejects a plan whose outputs were changed after building', () => {
    const plan = sendAll(mixedInputs)
    const recipient = plan.outputs[0]

    if (!recipient) throw new Error('Plan has no outputs')

    const tampered = { ...plan, outputs: [{ ...recipient, address: external.taproot }] }

    expect(() => signPlan(tampered, privateKeys, network)).toThrow('Output 0 does not match')
  })

  it('rejects a plan whose fee was changed', () => {
    const plan = sendAll(mixedInputs)

    expect(() => signPlan({ ...plan, fee: plan.fee - 1n }, privateKeys, network)).toThrow(
      'Plan fee does not match',
    )
  })

  it('rejects a PSBT swapped in from another plan', () => {
    const plan = sendAll(mixedInputs)
    const other = sendAll([walletUtxo(9, keys.receive, 40_000n)])

    expect(() => signPlan({ ...plan, psbtBase64: other.psbtBase64 }, privateKeys, network)).toThrow(
      'Input count does not match',
    )
  })

  it('rejects a PSBT whose input points at a different outpoint', () => {
    const plan = sendAll(mixedInputs)
    const other = sendAll([
      signableUtxo(1, keys.receive, 40_000n),
      walletUtxo(2, keys.ordinals, 30_000n, { vout: 2 }),
      signableUtxo(3, keys.nested, 20_000n, { vout: 3 }),
    ])

    expect(() => signPlan({ ...plan, psbtBase64: other.psbtBase64 }, privateKeys, network)).toThrow(
      'Input 1 does not match',
    )
  })

  it('re-checks the sat flow before signing', () => {
    const plan = sendAll(mixedInputs)
    const inputs = plan.inputs.map((utxo) =>
      utxo.address === keys.nested.address
        ? { ...utxo, inscriptions: [inscriptionId(3)], inscriptionCount: 1 }
        : utxo,
    )

    expect(() => signPlan({ ...plan, inputs }, privateKeys, network)).toThrow(AssetAtRiskError)
  })

  it('puts the previous transaction on p2wpkh and p2sh-p2wpkh inputs', () => {
    const transaction = Transaction.fromPSBT(base64.decode(sendAll(mixedInputs).psbtBase64))

    expect(transaction.getInput(0).nonWitnessUtxo).toBeDefined()
    expect(transaction.getInput(1).nonWitnessUtxo).toBeUndefined()
    expect(transaction.getInput(2).nonWitnessUtxo).toBeDefined()
  })

  it.each([
    ['p2wpkh', keys.receive],
    ['p2sh-p2wpkh', keys.nested],
  ])('refuses to sign a %s input without its previous transaction', (_type, key) => {
    const utxo = withoutPreviousTransaction(signableUtxo(1, key, 40_000n))
    const plan = sendAll([utxo])

    expect(() => signPlan(plan, privateKeys, network)).toThrow(
      `Input 0 (${outpointOf(utxo)}) needs its previous transaction`,
    )
  })

  it('keeps a previous transaction without its witnesses, which can be far larger', () => {
    const plain = signableUtxo(1, keys.receive, 40_000n)
    const witnessed = RawTx.encode({
      ...RawTx.decode(hex.decode(plain.previousTransactionHex ?? '')),
      segwitFlag: true,
      witnesses: [[new Uint8Array(10_000).fill(7)]],
    })
    const plan = sendAll([{ ...plain, previousTransactionHex: hex.encode(witnessed) }])

    expect(transactionIdOf(hex.encode(witnessed))).toBe(plain.txid)
    expect(base64.decode(plan.psbtBase64).length).toBeLessThan(1_000)
    expect(signPlan(plan, privateKeys, network).txid).toHaveLength(64)
  })

  it('signs once previous transactions are attached after coin selection', () => {
    const utxo = signableUtxo(1, keys.receive, 40_000n)
    const plan = attachPreviousTransactions(
      sendAll([withoutPreviousTransaction(utxo)]),
      new Map([[utxo.txid, utxo.previousTransactionHex ?? '']]),
    )

    expect(plan.inputs[0]?.previousTransactionHex).toBe(utxo.previousTransactionHex)
    expect(signPlan(plan, privateKeys, network).txid).toHaveLength(64)
  })

  it('rejects a reported amount that the previous transaction contradicts', () => {
    const real = signableUtxo(1, keys.receive, 20_000n)
    const inflated = { ...withoutPreviousTransaction(real), value: 40_000n }
    const plan = sendAll([inflated])

    expect(() =>
      attachPreviousTransactions(plan, new Map([[real.txid, real.previousTransactionHex ?? '']])),
    ).toThrow('witnessUtxo different from nonWitnessUtxo')
    expect(() => signPlan(plan, privateKeys, network)).toThrow('needs its previous transaction')
  })

  it('rejects a previous transaction with a different txid', () => {
    const utxo = signableUtxo(1, keys.receive, 40_000n)
    const other = signableUtxo(2, keys.receive, 40_000n)
    const plan = sendAll([withoutPreviousTransaction(utxo)])

    expect(() =>
      attachPreviousTransactions(plan, new Map([[utxo.txid, other.previousTransactionHex ?? '']])),
    ).toThrow('wrong txid')
  })
})

describe('transactionIdOf', () => {
  it('reads the txid of a signed segwit transaction without its witness', () => {
    const signed = signPlan(sendAll(mixedInputs), privateKeys, network)

    expect(transactionIdOf(signed.transactionHex)).toBe(signed.txid)
  })

  it('reads the txid of a legacy transaction', () => {
    const utxo = signableUtxo(1, keys.receive, 40_000n)

    expect(transactionIdOf(utxo.previousTransactionHex ?? '')).toBe(utxo.txid)
  })
})
