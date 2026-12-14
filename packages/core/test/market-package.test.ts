import { schnorr } from '@noble/curves/secp256k1.js'
import { base64, hex } from '@scure/base'
import { p2pk, p2tr, p2tr_ms, p2wsh, Script, SigHash, Transaction } from '@scure/btc-signer'
import { RawPSBTV0, RawPSBTV2 } from '@scure/btc-signer/psbt.js'
import { describe, expect, it } from 'vitest'
import {
  type MarketPackage,
  type MarketPackageContext,
  outpointOf,
  type PreviousOutput,
  parseAddress,
  prepareMarketPackage,
  reviewMarketPackage,
  signMarketPackage,
  type WalletUtxo,
} from '../src'
import { maximumStandardVirtualSize } from '../src/transactions/size'
import {
  external,
  fakeTxid,
  inscriptionId,
  keys,
  network,
  privateKeys,
  walletUtxo,
} from './wallet-fixtures'

const seller = keys.ordinals
const internal = hex.decode(seller.publicKey).subarray(1)
const sellerOutput = p2tr(internal).tweakedPubkey
const leaf = p2tr_ms(2, [sellerOutput, schnorr.getPublicKey(keys.change.privateKey)]).script
const passthrough = p2tr(sellerOutput, { script: leaf }, network.addressFormat, true)
const anchorScript = parseAddress(external.segwit, network).scriptPubKey
const ordinalScript = hex.decode(seller.scriptPubKey)
const sequence = 0xfffffffd
const encode = (transaction: Transaction) => base64.encode(transaction.toPSBT(0))
const prevout = (id: number, script: Uint8Array, value: bigint) => ({
  txid: hex.decode(fakeTxid(id)),
  index: 0,
  sequence,
  witnessUtxo: { script, amount: value },
})
const output = (transaction: Transaction, address: string, value: bigint) =>
  transaction.addOutput({ script: parseAddress(address, network).scriptPubKey, amount: value })

function listing(sizes: number[], dustOutputs = false, outsideScript = anchorScript) {
  const previousOutputs = new Map<string, PreviousOutput>()
  const coins: WalletUtxo[] = []
  const transfers: Transaction[] = []
  const sale = new Transaction()
  const recovery = new Transaction()
  const payouts: string[] = []
  let serial = 0
  for (const [order, size] of sizes.entries()) {
    const transaction = new Transaction()
    const group: WalletUtxo[] = []
    for (let position = 0; position < size; position += 1) {
      serial += 1
      const value = dustOutputs ? 1n : BigInt(500 + serial * 79)
      const coin = walletUtxo(serial, seller, value, {
        inscriptions: [inscriptionId(serial), inscriptionId(serial + 100)],
      })
      coins.push(coin)
      group.push(coin)
      previousOutputs.set(outpointOf(coin), {
        value,
        scriptPubKey: coin.scriptPubKey,
        inscriptions: coin.inscriptions,
        hasRunes: false,
      })
      transaction.addInput({ ...prevout(serial, ordinalScript, value), tapInternalKey: internal })
    }
    for (const coin of group) {
      const anchorId = Number.parseInt(coin.txid, 16) + 500
      previousOutputs.set(`${fakeTxid(anchorId)}:0`, {
        value: 330n,
        scriptPubKey: hex.encode(outsideScript),
        inscriptions: [],
        hasRunes: false,
      })
      transaction.addInput(prevout(anchorId, outsideScript, 330n))
    }
    const amount = group.reduce((sum, coin) => sum + coin.value, 0n)
    transaction.addOutput({ script: passthrough.script, amount })
    for (let position = 0; position < group.length; position += 1)
      transaction.addOutput({ script: outsideScript, amount: dustOutputs ? 1n : 310n })
    const source = {
      txid: transaction.id,
      index: 0,
      sequence,
      witnessUtxo: { amount, script: passthrough.script },
    }
    sale.addInput({
      ...source,
      tapLeafScript: passthrough.tapLeafScript ?? [],
      sighashType: SigHash.SINGLE_ANYONECANPAY,
    })
    const secret = new Uint8Array(32).fill(0)
    secret[31] = order + 11
    const address = p2tr(schnorr.getPublicKey(secret), undefined, network.addressFormat).address
    payouts.push(address)
    output(sale, address, amount + 10_000n)
    recovery.addInput({
      ...source,
      tapInternalKey: sellerOutput,
      tapMerkleRoot: passthrough.tapMerkleRoot,
      sighashType: SigHash.ALL_ANYONECANPAY,
    })
    for (const coin of group) output(recovery, seller.address, coin.value)
    transfers.push(transaction)
  }
  const request: MarketPackage = {
    version: 1,
    kind: 'listing',
    psbts: [...transfers, sale, recovery].map(encode),
    parents: [],
  }
  const context: MarketPackageContext = {
    network,
    coins,
    previousOutputs,
    ordinalsAddress: seller.address,
    paymentAddresses: payouts,
    lockedOutpoints: new Set(),
    tipHeight: 1000,
    tipMedianTime: 1700000000,
    ownAddress: (address) =>
      address === seller.address
        ? { role: 'ordinals', index: 0, used: true }
        : payouts.includes(address)
          ? { role: 'receive', index: payouts.indexOf(address), used: false }
          : null,
  }
  return { request, context, transfers, sale, recovery }
}

function purchase(
  sizes: number[],
  { changeValue = 1_000_000n, dustOutputs = false, fee = 1_000n } = {},
) {
  const { transfers, sale, context: sellerContext } = listing(sizes, dustOutputs)
  const roots = new Map(sellerContext.previousOutputs)
  const buyer = keys.secondReceive
  const change = keys.receive.address
  const destination = external.taproot
  const transaction = new Transaction()
  let leading = 330n
  for (const parent of transfers) {
    for (let position = 1; position < parent.outputsLength; position += 1) {
      const previous = parent.getOutput(position)
      leading += previous.amount ?? 0n
      transaction.addInput({
        txid: parent.id,
        index: position,
        sequence,
        witnessUtxo: { amount: previous.amount as bigint, script: anchorScript },
      })
    }
  }
  roots.set(`${fakeTxid(700)}:0`, {
    value: 330n,
    scriptPubKey: hex.encode(anchorScript),
    inscriptions: [],
    hasRunes: false,
  })
  transaction.addInput(prevout(700, anchorScript, 330n))
  for (let position = 0; position < transfers.length; position += 1)
    transaction.addInput(sale.getInput(position))
  const coin = walletUtxo(
    900,
    buyer,
    changeValue +
      BigInt(sizes.length * 10_000) +
      fee +
      sellerContext.coins.reduce((sum, coin) => sum + coin.value, 0n),
  )
  roots.set(outpointOf(coin), {
    value: coin.value,
    inscriptions: [],
    hasRunes: false,
    scriptPubKey: coin.scriptPubKey,
  })
  transaction.addInput(prevout(900, hex.decode(coin.scriptPubKey), coin.value))
  output(transaction, external.segwit, leading)
  for (const asset of sellerContext.coins) output(transaction, destination, asset.value)
  for (let position = 0; position < sale.outputsLength; position += 1)
    transaction.addOutput(sale.getOutput(position))
  if (changeValue > 0n) output(transaction, change, changeValue)
  const request: MarketPackage = {
    version: 1,
    kind: 'purchase',
    expectedSpendSats: Number(coin.value - changeValue),
    parents: transfers.map((transfer) => hex.encode(transfer.unsignedTx)),
    psbts: [encode(transaction)],
  }
  const context: MarketPackageContext = {
    ...sellerContext,
    coins: [coin],
    previousOutputs: roots,
    ordinalsAddress: destination,
    paymentAddresses: [change],
    ownAddress: (address) =>
      address === destination
        ? { role: 'ordinals', used: true, index: 0 }
        : address === change || address === buyer.address
          ? { role: 'receive', used: address !== change, index: 0 }
          : null,
  }
  return { request, transaction, context, transfers }
}

describe('market packages', () => {
  const packageShapes = [
    { name: 'single inscription', sizes: [1] },
    { name: '20 independent listings', sizes: Array<number>(20).fill(1) },
    { name: '20-inscription lot', sizes: [20] },
  ]

  it.each([0, 2])('preserves unknown and proprietary records when signing PSBTv%i', (version) => {
    const { request, context, transaction } = purchase([1])
    const format = version === 0 ? RawPSBTV0 : RawPSBTV2
    const document = format.decode(transaction.toPSBT(version))
    const maps = [document.global, ...document.inputs, ...document.outputs]
    for (const [index, map] of maps.entries()) {
      map.unknown = [[{ type: 0xf0, key: Uint8Array.of(1) }, Uint8Array.of(index)]]
      map.proprietary = [[Uint8Array.of(1, 0x6d, 0), Uint8Array.of(index, 2)]]
    }

    const review = reviewMarketPackage(
      { ...request, psbts: [base64.encode(format.encode(document))] },
      context,
    )
    const [signed] = signMarketPackage(review, privateKeys)
    const result = format.decode(base64.decode(signed as string))
    expect([result.global, ...result.inputs, ...result.outputs]).toMatchObject(
      maps.map(({ unknown, proprietary }) => ({ unknown, proprietary })),
    )
  })

  it.each(packageShapes)(
    'signs each listing transfer, paired sale and unilateral recovery ($name)',
    { timeout: 15_000 },
    ({ sizes }) => {
      const { request, context, transfers, sale, recovery } = listing(sizes)
      const review = reviewMarketPackage(request, context)
      const prepared = prepareMarketPackage(request)
      expect(prepared.rootOutpoints).toHaveLength(context.coins.length * 2)
      expect(prepared.destinationCount).toBe(transfers.length)
      expect(review.assets.map((asset) => asset.value)).toEqual(
        context.coins.map((coin) => coin.value),
      )
      expect(review.paymentDestinations).toEqual(context.paymentAddresses)
      const signed = signMarketPackage(review, privateKeys).map((psbt) =>
        Transaction.fromPSBT(base64.decode(psbt)),
      )
      expect(signed.map(({ id }) => id)).toEqual([...transfers, sale, recovery].map(({ id }) => id))
      for (const [order, transaction] of signed.entries()) {
        const scripts = Array.from(
          { length: transaction.inputsLength },
          (_, position) => transaction.getInput(position).witnessUtxo?.script as Uint8Array,
        )
        const amounts = Array.from(
          { length: transaction.inputsLength },
          (_, position) => transaction.getInput(position).witnessUtxo?.amount as bigint,
        )
        for (let position = 0; position < transaction.inputsLength; position += 1) {
          const entry = transaction.getInput(position)
          if (order < transfers.length && position >= transaction.inputsLength / 2) {
            expect(entry.tapKeySig).toBeUndefined()
            continue
          }
          expect(entry.finalScriptWitness).toBeUndefined()
          const isSale = order === transfers.length
          const hashType = isSale
            ? SigHash.SINGLE_ANYONECANPAY
            : order > transfers.length
              ? SigHash.ALL_ANYONECANPAY
              : SigHash.DEFAULT
          const sig = isSale ? entry.tapScriptSig?.[0]?.[1] : entry.tapKeySig
          expect(sig?.length).toBe(hashType === 0 ? 64 : 65)
          if (hashType !== 0) expect(sig?.at(-1)).toBe(hashType)
          const preimage = transaction.preimageWitnessV1(
            position,
            scripts,
            hashType,
            amounts,
            undefined,
            isSale ? leaf : undefined,
          )
          expect(
            schnorr.verify(
              sig?.subarray(0, 64) as Uint8Array,
              preimage,
              order > transfers.length ? passthrough.tweakedPubkey : sellerOutput,
            ),
          ).toBe(true)
        }
      }
    },
  )
  it.each(packageShapes)(
    'traces purchase roots into each whole receipt, signs only payment inputs ($name)',
    ({ sizes }) => {
      const { request, context, transaction } = purchase(sizes)
      expect(prepareMarketPackage(request).destinationCount).toBe(1)
      const review = reviewMarketPackage(request, context)
      expect(review.assets.map((asset) => asset.value)).toEqual(
        Array.from(
          { length: sizes.reduce((sum, size) => sum + size) },
          (_, position) => transaction.getOutput(position + 1).amount,
        ),
      )
      expect(review.paymentDestinations).toEqual(context.paymentAddresses)
      const [signed] = signMarketPackage(review, privateKeys)
      const result = Transaction.fromPSBT(base64.decode(signed as string))
      expect(result.id).toBe(transaction.id)
      expect(result.getInput(result.inputsLength - 1).partialSig).toHaveLength(1)
      for (let position = 0; position < result.inputsLength - 1; position += 1)
        expect(result.getInput(position).partialSig).toBeUndefined()
    },
  )
  it('signs distinct native SegWit funding keys including a zero-value dust input', () => {
    const { request, context, transaction } = purchase([1, 1])
    const other = walletUtxo(901, keys.change, 0n)
    transaction.addInput(prevout(901, hex.decode(other.scriptPubKey), other.value))
    const roots = new Map(context.previousOutputs).set(outpointOf(other), {
      scriptPubKey: other.scriptPubKey,
      value: other.value,
      inscriptions: [],
      hasRunes: false,
    })
    const review = reviewMarketPackage(
      { ...request, psbts: [encode(transaction)] },
      { ...context, coins: [...context.coins, other], previousOutputs: roots },
    )
    const signed = signMarketPackage(review, privateKeys)
    const result = Transaction.fromPSBT(base64.decode(signed[0] as string))
    const pubkeys = review.signingCoins.map((_, position) =>
      hex.encode(
        result.getInput(transaction.inputsLength - 2 + position).partialSig?.[0]?.[0] as Uint8Array,
      ),
    )
    expect(pubkeys).toEqual([keys.secondReceive.publicKey, keys.change.publicKey])
  })
  it('signs a zero-fee purchase with dust postage, anchor return and change', () => {
    const { request, context, transaction, transfers } = purchase([1], {
      changeValue: 1n,
      dustOutputs: true,
      fee: 0n,
    })
    expect(transaction.fee).toBe(0n)
    const review = reviewMarketPackage(request, context)
    expect(transfers[0]?.getOutput(1).amount).toBe(1n)
    expect(review.assets[0]?.value).toBe(1n)
    expect(review.outputs.at(-1)?.value).toBe(1n)
    const [signed] = signMarketPackage(review, privateKeys)
    const result = Transaction.fromPSBT(base64.decode(signed as string))
    expect(result.id).toBe(transaction.id)
    expect(result.getInput(result.inputsLength - 1).partialSig).toHaveLength(1)

    const payout = transaction.getOutput(2).amount as bigint
    transaction.updateOutput(2, { amount: payout + 1n }, true)
    expect(() =>
      reviewMarketPackage({ ...request, psbts: [encode(transaction)] }, context),
    ).toThrow(/invalid fee/)
  })
  it('signs a quoted purchase with a high settlement fee and shows its own fee rate', () => {
    const { request, context, transaction } = purchase([1])
    const original = context.coins[0] as WalletUtxo
    const large = { ...original, value: 1_000_000_000n }
    const roots = new Map(context.previousOutputs).set(outpointOf(large), {
      value: large.value,
      scriptPubKey: large.scriptPubKey,
      inscriptions: [],
      hasRunes: false,
    })
    transaction.updateInput(
      transaction.inputsLength - 1,
      { witnessUtxo: { script: hex.decode(large.scriptPubKey), amount: large.value } },
      true,
    )
    const lastChange = transaction.getOutput(transaction.outputsLength - 1).amount as bigint
    const review = reviewMarketPackage(
      {
        ...request,
        expectedSpendSats: Number(large.value - lastChange),
        psbts: [encode(transaction)],
      },
      { ...context, coins: [large], previousOutputs: roots },
    )
    expect(review.warnings).toEqual([expect.stringMatching(/settlement.*fee rate/i)])
    expect(signMarketPackage(review, privateKeys)).toHaveLength(1)
  })
  it('preserves a finalized outside anchor and signs a timelocked settlement', () => {
    const { request, transaction, context } = purchase([1])
    const raw = RawPSBTV0.decode(transaction.toPSBT(0))
    if (!raw.global.unsignedTx) throw new Error('Missing fixture transaction')
    raw.global.unsignedTx.version = 3
    raw.global.unsignedTx.lockTime = 1300
    const settlement = Transaction.fromPSBT(RawPSBTV0.encode(raw))
    const anchorKey = keys.change.privateKey
    const internalKey = schnorr.getPublicKey(anchorKey)
    const anchor = p2tr(internalKey)
    const roots = new Map(context.previousOutputs).set(`${fakeTxid(700)}:0`, {
      value: 330n,
      scriptPubKey: hex.encode(anchor.script),
      inscriptions: [],
      hasRunes: false,
    })
    settlement.updateInput(1, {
      witnessUtxo: { amount: 330n, script: anchor.script },
      tapInternalKey: internalKey,
      sequence: 42,
    })
    settlement.signIdx(anchorKey, 1)
    settlement.finalizeIdx(1)
    const review = reviewMarketPackage(
      { ...request, psbts: [encode(settlement)] },
      { ...context, previousOutputs: roots },
    )
    expect(review.warnings).toEqual([
      expect.stringMatching(/version 3/),
      expect.stringMatching(/42 blocks/),
      expect.stringMatching(/block 1300/),
    ])
    const [encoded] = signMarketPackage(review, privateKeys)
    const signed = Transaction.fromPSBT(base64.decode(encoded as string))
    expect(signed.unsignedTx).toEqual(settlement.unsignedTx)
    expect(signed.getInput(1).finalScriptWitness).toEqual(settlement.getInput(1).finalScriptWitness)
    expect(signed.getInput(3).partialSig).toHaveLength(1)
  })
  it('signs a zero-payout listing alongside an existing marketplace signature', () => {
    const anchor = p2wsh(p2pk(hex.decode(keys.change.publicKey)))
    const { request, sale, context } = listing([1], false, anchor.script)
    sale.updateOutput(0, { amount: 0n })
    sale.signIdx(keys.change.privateKey, 0, [SigHash.SINGLE_ANYONECANPAY])
    const review = reviewMarketPackage(
      { ...request, psbts: [request.psbts[0] as string, encode(sale), request.psbts[2] as string] },
      context,
    )
    expect(review.warnings).toEqual([expect.stringMatching(/Listing 1 is priced at 0 SATS/)])
    const signed = signMarketPackage(review, privateKeys)
    const signatures = Transaction.fromPSBT(base64.decode(signed[1] as string)).getInput(
      0,
    ).tapScriptSig
    expect(signatures).toHaveLength(2)
    expect(signatures).toContainEqual(sale.getInput(0).tapScriptSig?.[0])
  })
  it('rejects a recovery paying a different address and a sale naming a different parent', () => {
    const { request, context, recovery, sale } = listing([1])
    recovery.updateOutput(0, { script: anchorScript }, true)
    expect(() =>
      reviewMarketPackage(
        { ...request, psbts: [request.psbts[0] as string, encode(sale), encode(recovery)] },
        context,
      ),
    ).toThrow(/Recovery/)
    sale.updateInput(0, { index: 1 }, true)
    expect(() =>
      reviewMarketPackage(
        {
          ...request,
          psbts: [request.psbts[0] as string, encode(sale), request.psbts[2] as string],
        },
        context,
      ),
    ).toThrow(/parent/)
  })
  it('rejects missing roots, root reuse, a shifted lot output and a spend of the buyer’s protected coins', () => {
    const { request, context, transaction } = purchase([3])
    const carrier = `${fakeTxid(1)}:0`
    const unknown = new Map(context.previousOutputs)
    unknown.set(carrier, {
      ...(unknown.get(carrier) as PreviousOutput),
      unconfirmed: true,
      inscriptions: null,
    })
    expect(() => reviewMarketPackage(request, { ...context, previousOutputs: unknown })).toThrow(
      /confirmed inscription coins/,
    )
    expect(() => reviewMarketPackage(request, { ...context, previousOutputs: new Map() })).toThrow(
      /indexed/,
    )
    expect(() =>
      reviewMarketPackage(
        { ...request, parents: [...request.parents, ...request.parents] },
        context,
      ),
    ).toThrow(/listing|Repeated/)
    expect(() =>
      reviewMarketPackage(request, {
        ...context,
        ownAddress: () => ({ role: 'ordinals', used: true, index: 0 }),
      }),
    ).toThrow(/belongs/)
    transaction.updateOutput(1, { amount: (transaction.getOutput(1).amount as bigint) + 1n }, true)
    transaction.updateOutput(2, { amount: (transaction.getOutput(2).amount as bigint) - 1n }, true)
    expect(() =>
      reviewMarketPackage({ ...request, psbts: [encode(transaction)] }, context),
    ).toThrow(/full inscription carrier/)
  })
  it('counts a royalty to the buyer’s receive address in the quoted spend', () => {
    const { request, context, transaction } = purchase([1], { changeValue: 0n, fee: 5_000n })
    const royalty = 2_000n
    const change = 1_000n
    output(transaction, keys.secondReceive.address, royalty)
    output(transaction, keys.receive.address, change)

    const expectedSpendSats = request.expectedSpendSats - Number(change)
    const checkout = { ...request, expectedSpendSats, psbts: [encode(transaction)] }
    const review = reviewMarketPackage(checkout, context)
    expect(review.leaving).toBe(BigInt(expectedSpendSats))
    expect(review.paymentDestinations).toEqual(context.paymentAddresses)
    expect(() =>
      reviewMarketPackage(
        { ...checkout, expectedSpendSats: expectedSpendSats - Number(royalty) },
        context,
      ),
    ).toThrow(/purchase quote/)
  })
  it('checks the quoted spend with foreign outputs, unquoted receive addresses and exact funding', () => {
    const { request, context, transaction } = purchase([1])
    transaction.updateOutput(transaction.outputsLength - 1, { script: anchorScript }, true)
    expect(() =>
      reviewMarketPackage({ ...request, psbts: [encode(transaction)] }, context),
    ).toThrow(/purchase quote/)
    const unquoted = reviewMarketPackage(
      { ...request, expectedSpendSats: Number(context.coins[0]?.value) },
      {
        ...context,
        paymentAddresses: [keys.change.address, ...context.paymentAddresses],
        ownAddress: (address) =>
          address === keys.change.address
            ? { role: 'receive', index: 0, used: false }
            : context.ownAddress(address),
      },
    )
    expect(unquoted.changeOutputIndex).toBeNull()
    const exact = purchase([1], { changeValue: 0n, fee: 5_000n })
    output(exact.transaction, keys.receive.address, 2_000n)
    const review = reviewMarketPackage(
      { ...exact.request, psbts: [encode(exact.transaction)] },
      exact.context,
    )
    expect(review.changeOutputIndex).toBeNull()
    expect(review.paymentDestinations).toEqual([])
    expect(review.leaving).toBe(exact.context.coins[0]?.value)
    expect(() =>
      reviewMarketPackage({ ...exact.request, expectedSpendSats: -1 }, exact.context),
    ).toThrow(/exact positive expected spend/)
  })
  it('rejects altered witness amounts, locked inputs and reused payouts', () => {
    const { request, context, transaction } = purchase([1])
    const coin = context.coins[0] as WalletUtxo
    const position = transaction.inputsLength - 1
    transaction.updateInput(
      position,
      { witnessUtxo: { script: hex.decode(coin.scriptPubKey), amount: coin.value + 1n } },
      true,
    )
    expect(() =>
      reviewMarketPackage({ ...request, psbts: [encode(transaction)] }, context),
    ).toThrow(/differs/)
    expect(() =>
      reviewMarketPackage(request, { ...context, lockedOutpoints: new Set([outpointOf(coin)]) }),
    ).toThrow(/funding/)
    const group = listing([1, 1])
    group.sale.updateOutput(1, { script: group.sale.getOutput(0).script as Uint8Array }, true)
    expect(() =>
      reviewMarketPackage(
        {
          ...group.request,
          psbts: [...group.request.psbts.slice(0, -2), encode(group.sale), encode(group.recovery)],
        },
        group.context,
      ),
    ).toThrow(/its own fresh/)
  })
  it('signs a purchase whose unsigned settlement already exceeds the standard relay size', () => {
    const { request, context, transaction } = purchase([1], { changeValue: 0n })
    const settlement = Transaction.fromPSBT(transaction.toPSBT(), { allowUnknownOutputs: true })
    settlement.addOutput({
      script: Script.encode(['RETURN', new Uint8Array(maximumStandardVirtualSize)]),
      amount: 0n,
    })
    expect(settlement.unsignedTx.length).toBeGreaterThan(maximumStandardVirtualSize)
    const review = reviewMarketPackage({ ...request, psbts: [encode(settlement)] }, context)
    const [signed] = signMarketPackage(review, privateKeys)
    const result = Transaction.fromPSBT(base64.decode(signed as string))
    expect(result.id).toBe(settlement.id)
    expect(result.getInput(result.inputsLength - 1).partialSig).toHaveLength(1)
  })
})
