import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js'
import { hex } from '@scure/base'
import { Script, SigHash, Transaction } from '@scure/btc-signer'
import { RawPSBTV2 } from '@scure/btc-signer/psbt.js'
import { describe, expect, it } from 'vitest'
import {
  AssetAtRiskError,
  addressForScriptType,
  committedSiteOutputs,
  maximumInscriptionsPerCoin,
  type OwnAddress,
  outpointOf,
  type PreviousOutput,
  parseAddress,
  readPsbt,
  readSitePsbt,
  reviewSitePsbt,
  type SitePsbtCheck,
  signSitePsbt,
  type ToSignInput,
  type WalletUtxo,
} from '../src'
import { maximumStandardVirtualSize } from '../src/transactions/size'
import {
  external,
  type FixtureKey,
  fakeTxid,
  inscriptionId,
  keys,
  network,
  privateKeys,
  signableUtxo,
  walletUtxo,
} from './wallet-fixtures'

const listingSighash = SigHash.SINGLE_ANYONECANPAY
const inscription = inscriptionId(7)
const inscribed = walletUtxo(1, keys.ordinals, 10_000n, { inscriptions: [inscription] })
const bumps = [
  signableUtxo(2, keys.receive, 600n),
  signableUtxo(3, keys.receive, 600n, { vout: 1 }),
]
const funding = signableUtxo(4, keys.secondReceive, 100_000n)
const roles = new Map<string, OwnAddress>([
  [keys.ordinals.address, { role: 'ordinals', index: 0, used: true }],
  [keys.receive.address, { role: 'receive', index: 0, used: true }],
  [keys.secondReceive.address, { role: 'receive', index: 1, used: true }],
  [keys.change.address, { role: 'change', index: 0, used: false }],
])

// Another wallet's key, a private key of its own, at none of this wallet's addresses.
function otherWalletKey(): FixtureKey {
  const privateKey = new Uint8Array(32).fill(7)
  const publicKey = secp256k1.getPublicKey(privateKey, true)
  const address = addressForScriptType(publicKey, 'p2tr', network)

  return {
    scriptType: 'p2tr',
    role: 'ordinals',
    publicKey: hex.encode(publicKey),
    path: 'm',
    privateKey,
    address,
    scriptPubKey: hex.encode(parseAddress(address, network).scriptPubKey),
  }
}

const seller = otherWalletKey()
const sellerCoin = walletUtxo(50, seller, 10_000n, { inscriptions: [inscription] })
const sellerRead = new Map<string, PreviousOutput>([
  [
    outpointOf(sellerCoin),
    { value: 10_000n, scriptPubKey: sellerCoin.scriptPubKey, inscriptions: [inscription] },
  ],
])

function check(
  previousOutputs = new Map<string, PreviousOutput>(),
  otherWallets = new Map<string, string>(),
): SitePsbtCheck {
  return {
    previousOutputs,
    context: { lockedOutpoints: new Set(), tipHeight: 200, tipMedianTime: 0 },
    network,
    ownAddress: (address) => roles.get(address) ?? null,
    otherWalletName: (address) => otherWallets.get(address) ?? null,
  }
}

function input(coin: WalletUtxo, fields: Record<string, unknown> = {}) {
  return {
    txid: coin.txid,
    index: coin.vout,
    witnessUtxo: { script: hex.decode(coin.scriptPubKey), amount: coin.value },
    ...fields,
  }
}

function psbtOf(build: (transaction: Transaction) => void): Uint8Array {
  const transaction = new Transaction({ allowUnknownOutputs: true })

  build(transaction)

  return transaction.toPSBT()
}

function addOutput(transaction: Transaction, address: string, value: bigint): void {
  transaction.addOutput({ script: parseAddress(address, network).scriptPubKey, amount: value })
}

// A site writes its PSBT with any tool, so one that checks no output script.
function uncheckedPsbtOf(build: (transaction: Transaction) => void): Uint8Array {
  const transaction = new Transaction({ allowUnknownOutputs: true, disableScriptCheck: true })

  build(transaction)

  return transaction.toPSBT()
}

// The address's program pushed with OP_PUSHDATA1, which btc-signer decodes to the same address. By
// consensus it is no witness program, so anyone can spend it.
function pushedAnotherWay(address: string): Uint8Array {
  const [version = 0, ...program] = parseAddress(address, network).scriptPubKey

  return Uint8Array.from([version, 0x4c, ...program])
}

const opReturn = Script.encode(['RETURN', new Uint8Array([1, 2, 3])])
const anyoneCanSpend = Script.encode(['OP_1'])

// The extension's sync carries no previous transaction on its coins.
function synced(coin: WalletUtxo): WalletUtxo {
  const { previousTransactionHex: _previousTransactionHex, ...rest } = coin

  return rest
}

function review(
  psbt: Uint8Array,
  coins: WalletUtxo[],
  toSign: ToSignInput[] | null = null,
  previous?: Map<string, PreviousOutput>,
) {
  const site = readSitePsbt({ psbt, toSign, coins })

  return { site, review: reviewSitePsbt(site, check(previous)) }
}

// The seller's listing: its inscription for 50,000 SATS to its payment address.
function listed(): Uint8Array {
  const listing = psbtOf((transaction) => {
    transaction.addInput(input(inscribed, { sighashType: listingSighash }))
    addOutput(transaction, keys.receive.address, 50_000n)
  })
  const { site } = review(listing, [inscribed])

  return signSitePsbt(site, new Map(), privateKeys, true, network)
}

describe('a listing', () => {
  it('is reviewed alone: the coin, for the output at its index', () => {
    const listing = psbtOf((transaction) => {
      transaction.addInput(input(inscribed, { sighashType: listingSighash }))
      addOutput(transaction, keys.receive.address, 50_000n)
    })
    const { review: reviewed } = review(listing, [inscribed])

    expect(reviewed.commitment).toBe('listing')
    expect(reviewed.listings).toEqual([
      {
        input: 0,
        outpoint: outpointOf(inscribed),
        value: 10_000n,
        inscriptions: [inscription],
        inscriptionCount: 1,
        payment: { output: 0, address: keys.receive.address, value: 50_000n, own: 'receive' },
      },
    ])
    expect(reviewed.fee).toBeNull()
  })

  it('names the coin’s value, every inscription it carries, and who the payment pays', () => {
    const large = synced(signableUtxo(16, keys.receive, 100_000_000n))
    const many = walletUtxo(17, keys.ordinals, 10_000n, {
      inscriptions: [inscription],
      inscriptionCount: 25,
    })
    const listing = psbtOf((transaction) => {
      transaction.addInput(input(large, { sighashType: listingSighash }))
      transaction.addInput(input(many, { sighashType: listingSighash }))
      addOutput(transaction, external.taproot, 546n)
      addOutput(transaction, keys.ordinals.address, 50_000n)
    })
    const { review: reviewed } = review(listing, [large, many])

    expect(reviewed.listings).toMatchObject([
      { value: 100_000_000n, payment: { value: 546n, own: null } },
      { inscriptionCount: 25, payment: { own: 'ordinals' } },
    ])
    expect(reviewed.ownNotices).toEqual([
      'The payment for input 0 goes to someone else',
      'The payment for input 0 is less than its coin holds; whoever buys it gets the rest',
    ])
  })

  it('warns of nothing when it pays this wallet more than the coin holds', () => {
    const listing = psbtOf((transaction) => {
      transaction.addInput(input(inscribed, { sighashType: listingSighash }))
      addOutput(transaction, keys.receive.address, 50_000n)
    })

    expect(review(listing, [inscribed]).review.ownNotices).toEqual([])
  })

  it('warns that an OP_RETURN listing payout pays the seller zero and shows its script', () => {
    const listing = psbtOf((transaction) => {
      transaction.addInput(input(inscribed, { sighashType: listingSighash }))
      transaction.addOutput({ script: opReturn, amount: 50_000n })
    })

    const { review: reviewed } = review(listing, [inscribed])
    expect(reviewed.ownNotices).toContainEqual(expect.stringContaining('You receive 0 SATS'))
    expect(reviewed.ownNotices).toContainEqual(expect.stringContaining(hex.encode(opReturn)))
    expect(reviewed.listings[0]?.payment.address).toBeNull()
  })

  it('needs, for a Taproot signature, every other input’s coin, which btc-signer reads', () => {
    const other = { txid: hex.decode(walletUtxo(99, keys.change, 1_000n).txid), index: 0 }
    const listing = (fields = {}) =>
      psbtOf((transaction) => {
        transaction.addInput({ ...other, ...fields })
        transaction.addInput(input(inscribed, { sighashType: listingSighash }))
        addOutput(transaction, external.segwit, 1_000n)
        addOutput(transaction, keys.receive.address, 50_000n)
      })

    expect(() => review(listing(), [inscribed])).toThrow(/doesn't carry the coin it spends/)

    const carried = listing({
      witnessUtxo: { script: hex.decode(keys.change.scriptPubKey), amount: 1_000n },
    })
    const { site } = review(carried, [inscribed])

    const signed = signSitePsbt(site, new Map(), privateKeys, true, network)
    expect(readPsbt(signed).isFinal).toBe(false)
  })

  it('holds in a buyer’s transaction that pays its output', () => {
    const signed = Transaction.fromPSBT(listed())
    const sellerInput = signed.getInput(0)
    const buy = new Transaction()

    addOutput(buy, external.segwit, 1_200n)
    addOutput(buy, external.taproot, 10_000n)
    buy.addOutput(signed.getOutput(0))
    buy.addInput(input(bumps[0] as WalletUtxo))
    buy.addInput(input(bumps[1] as WalletUtxo))
    buy.addInput(sellerInput)

    const scripts = [0, 1, 2].map((index) => buy.getInput(index).witnessUtxo?.script as Uint8Array)
    const amounts = [0, 1, 2].map((index) => buy.getInput(index).witnessUtxo?.amount as bigint)
    const witness = buy.getInput(2).finalScriptWitness?.[0] as Uint8Array
    const sighash = buy.preimageWitnessV1(2, scripts, listingSighash, amounts)

    expect(witness.at(-1)).toBe(listingSighash)
    expect(
      schnorr.verify(
        witness.subarray(0, 64),
        sighash,
        hex.decode(inscribed.scriptPubKey).subarray(2),
      ),
    ).toBe(true)
  })

  it('needs an output at its index', () => {
    const listing = psbtOf((transaction) => {
      transaction.addInput(input(walletUtxo(5, keys.receive, 600n)))
      transaction.addInput(input(inscribed, { sighashType: listingSighash }))
      addOutput(transaction, keys.receive.address, 50_000n)
    })

    expect(() => review(listing, [inscribed], [{ index: 1 }])).toThrow(/no output 1/)
  })
})

// Another wallet's listing: its inscription for 50,000 SATS to its own address.
function sellerListing(): Uint8Array {
  const listing = psbtOf((transaction) => {
    transaction.addInput(input(sellerCoin, { sighashType: listingSighash }))
    addOutput(transaction, seller.address, 50_000n)
  })
  const site = readSitePsbt({ psbt: listing, toSign: null, coins: [sellerCoin] })
  const sellerKeys = new Map([[seller.publicKey, seller.privateKey]])

  return signSitePsbt(site, new Map(), sellerKeys, true, network)
}

describe('a buy', () => {
  // btc-signer adds no input after a signed one, so the seller's signature goes in last.
  function buyPsbt(): Uint8Array {
    const listing = Transaction.fromPSBT(sellerListing())
    const { finalScriptWitness, ...unsigned } = listing.getInput(0)

    return psbtOf((transaction) => {
      transaction.addInput(input(bumps[0] as WalletUtxo))
      transaction.addInput(input(bumps[1] as WalletUtxo))
      transaction.addInput(unsigned)
      transaction.addInput(input(funding))
      addOutput(transaction, keys.receive.address, 1_200n)
      addOutput(transaction, keys.ordinals.address, 10_000n)
      transaction.addOutput(listing.getOutput(0))
      addOutput(transaction, keys.change.address, 49_000n)
      if (finalScriptWitness) transaction.updateInput(2, { finalScriptWitness }, true)
    })
  }

  const buyerCoins = [...bumps, funding]

  it('shows the fee, what leaves and the inscription landing at the ordinals address', () => {
    const { review: reviewed } = review(buyPsbt(), buyerCoins, null, sellerRead)

    expect(reviewed.commitment).toBe('whole')
    expect(reviewed.inputs.map(({ own, signs }) => [own, signs])).toEqual([
      [true, true],
      [true, true],
      [false, false],
      [true, true],
    ])
    expect(reviewed.fee).toBe(1_200n + 10_000n + 100_000n - 110_200n)
    expect(reviewed.feeRate).toBeGreaterThan(1)
    expect(reviewed.outputs[1]).toMatchObject({
      own: 'ordinals',
      inscriptions: [inscription],
      inscriptionCount: 1,
    })
    expect(reviewed.outputs[2]).toMatchObject({ address: seller.address, own: null })
    expect(reviewed.leaving).toBe(101_200n - 60_200n)
  })

  // Another's coin may hold any number, and a window that listed them all could be made as long
  // as a site liked.
  it("lists a coin's first inscriptions on the output it lands on, and counts them all", () => {
    const many = Array.from(
      { length: maximumInscriptionsPerCoin + 5 },
      (_, index) => `${inscription}${index}`,
    )
    const crowded = new Map<string, PreviousOutput>([
      [
        outpointOf(sellerCoin),
        { value: 10_000n, scriptPubKey: sellerCoin.scriptPubKey, inscriptions: many },
      ],
    ])
    const { review: reviewed } = review(buyPsbt(), buyerCoins, null, crowded)

    expect(reviewed.outputs[1]).toMatchObject({
      inscriptions: many.slice(0, maximumInscriptionsPerCoin),
      inscriptionCount: many.length,
    })
  })

  it('signs and finalizes a complete transaction with Saffron’s own fields', () => {
    const page = Transaction.fromPSBT(buyPsbt())

    page.updateInput(
      3,
      { bip32Derivation: [[hex.decode(keys.receive.publicKey), { fingerprint: 1, path: [0] }]] },
      true,
    )

    const { site } = review(page.toPSBT(), buyerCoins, null, sellerRead)
    const signed = signSitePsbt(site, sellerRead, privateKeys, true, network)
    const transaction = Transaction.fromPSBT(signed)

    expect(transaction.isFinal).toBe(true)
    expect(transaction.getInput(3).bip32Derivation).toBeUndefined()
  })

  it('writes every own input before a Taproot signature reads their coins', () => {
    const payment = synced(signableUtxo(19, keys.receive, 50_000n))
    const psbt = psbtOf((transaction) => {
      transaction.addInput(input(inscribed))
      transaction.addInput({ txid: payment.txid, index: payment.vout })
      addOutput(transaction, external.taproot, 10_000n)
      addOutput(transaction, external.segwit, 49_000n)
    })
    const { site } = review(psbt, [inscribed, payment])

    const signed = signSitePsbt(site, new Map(), privateKeys, true, network)
    expect(readPsbt(signed).isFinal).toBe(true)
  })

  it('finalizes a nested SegWit input whose script changes the txid', () => {
    const nested = synced(signableUtxo(13, keys.nested, 50_000n))
    const psbt = psbtOf((transaction) => {
      transaction.addInput(input(nested))
      addOutput(transaction, external.segwit, 49_000n)
    })
    const { site } = review(psbt, [nested])
    const signed = signSitePsbt(site, new Map(), privateKeys, true, network)
    const extracted = Transaction.fromRaw(readPsbt(signed).extract())

    expect(extracted.id).not.toBe(site.txid)
  })

  it('keeps the page’s PSBTv2 lock time on its own input', () => {
    const plain = synced(signableUtxo(14, keys.receive, 50_000n))
    const transaction = new Transaction({ PSBTVersion: 2 })

    transaction.addInput({ ...input(plain), requiredHeightLocktime: 900_000 })
    addOutput(transaction, external.segwit, 49_000n)

    const { site } = review(transaction.toPSBT(2), [plain])
    const psbt = signSitePsbt(site, new Map(), privateKeys, true, network)

    const signed = readPsbt(psbt)
    expect(signed.lockTime).toBe(900_000)
    expect(signed.id).toBe(site.txid)
  })

  it('refuses another input’s coin it can’t read, or one the PSBT misstates', () => {
    expect(() => review(buyPsbt(), buyerCoins)).toThrow(/couldn't read the coin of input 2/)

    const lying = new Map(sellerRead)

    lying.set(outpointOf(sellerCoin), {
      ...(sellerRead.get(outpointOf(sellerCoin)) as PreviousOutput),
      value: 9_000n,
    })
    expect(() => review(buyPsbt(), buyerCoins, null, lying)).toThrow(/claims a coin other/)
  })
})

describe('whole PSBT relay policy', () => {
  it('signs a dust input, warns when pending and respects a wallet lock', () => {
    const dust = signableUtxo(9, keys.receive, 100n)
    const psbt = psbtOf((transaction) => {
      transaction.addInput(input(dust))
      addOutput(transaction, external.segwit, 99n)
    })
    const { site } = review(psbt, [dust])
    const signed = signSitePsbt(site, new Map(), privateKeys, true, network)
    expect(readPsbt(signed).isFinal).toBe(true)
    expect(review(psbt, [{ ...dust, confirmations: 0 }]).review.ownNotices).toContainEqual(
      expect.stringMatching(/pending/),
    )
    expect(review(psbt, [{ ...dust, indexed: false }]).review.ownNotices).toContainEqual(
      expect.stringMatching(/pending/),
    )
    const locked = check()
    locked.context.lockedOutpoints = new Set([outpointOf(dust)])
    expect(() => reviewSitePsbt(site, locked)).toThrow(/locked/)
  })

  it('signs a whole PSBT with a nonstandard transaction version and size', () => {
    const transaction = new Transaction({
      version: 4,
      allowUnknownVersion: true,
      allowUnknownOutputs: true,
    })
    transaction.addInput(input(funding))
    addOutput(transaction, external.segwit, funding.value - 1_000n)
    transaction.addOutput({
      script: Script.encode(['RETURN', new Uint8Array(maximumStandardVirtualSize)]),
      amount: 0n,
    })
    const { site } = review(transaction.toPSBT(), [funding])
    const psbt = signSitePsbt(site, new Map(), privateKeys, true, network)
    const signed = readPsbt(psbt)
    expect(signed.version).toBe(4)
    expect(signed.vsize).toBeGreaterThan(maximumStandardVirtualSize)
  })

  it('signs a zero-fee whole PSBT and refuses outputs above its input value', () => {
    const paying = (value: bigint) =>
      psbtOf((transaction) => {
        transaction.addInput(input(funding))
        addOutput(transaction, external.segwit, value)
      })
    const { site, review: reviewed } = review(paying(funding.value), [funding])
    expect(reviewed.fee).toBe(0n)
    expect(reviewed.feeRate).toBe(0)
    const signed = signSitePsbt(site, new Map(), privateKeys, true, network)
    expect(readPsbt(signed).isFinal).toBe(true)
    expect(() => review(paying(funding.value + 1n), [funding])).toThrow(/more than the inputs hold/)
  })
})

describe('refusing', () => {
  const plain = signableUtxo(9, keys.receive, 50_000n)

  function spendPlain(sighashType?: number, extra: (transaction: Transaction) => void = () => {}) {
    return psbtOf((transaction) => {
      transaction.addInput(input(plain, sighashType === undefined ? {} : { sighashType }))
      addOutput(transaction, external.segwit, 49_000n)
      extra(transaction)
    })
  }

  it.each([
    [SigHash.NONE, 2],
    [SigHash.NONE_ANYONECANPAY, 3],
    [SigHash.SINGLE, 4],
    [SigHash.ALL_ANYONECANPAY, 1],
  ] as const)(
    'signs with sighash %i, warns about the commitment and preserves its PSBTv2 permissions',
    (sighash, expectedFlags) => {
      const original = RawPSBTV2.decode(Transaction.fromPSBT(spendPlain(sighash)).toPSBT(2))
      original.global.txModifiable = 3
      const [funding] = original.inputs
      if (!funding) throw new Error('The PSBT needs its funding input')
      funding.proprietary = [[Uint8Array.of(1, 0x6d, 0), Uint8Array.of(17)]]
      const { site, review: checked } = review(RawPSBTV2.encode(original), [plain])
      expect(checked.commitment).toBe('partial')
      expect(checked.ownNotices.join(' ')).toContain('Input 0')
      const paysOutput = sighash === SigHash.ALL_ANYONECANPAY || sighash === SigHash.SINGLE
      expect(committedSiteOutputs(site, checked)).toHaveLength(paysOutput ? 1 : 0)
      const psbt = signSitePsbt(site, new Map(), privateKeys, false, network)
      const result = RawPSBTV2.decode(psbt)
      expect(result.inputs[0]?.partialSig?.[0]?.[1].at(-1)).toBe(sighash)
      expect(result.inputs[0]?.proprietary).toEqual(funding.proprietary)
      expect(result.global.txModifiable).toBe(expectedFlags)
      expect(readPsbt(psbt).isFinal).toBe(false)
    },
  )

  it('signs mixed sighashes and preserves the listing that can be used separately', () => {
    const mixed = spendPlain(undefined, (transaction) => {
      transaction.addInput(input(inscribed, { sighashType: listingSighash }))
      addOutput(transaction, keys.receive.address, 5_000n)
    })
    const { site, review: checked } = review(mixed, [plain, inscribed])
    expect(checked.commitment).toBe('partial')
    expect(checked.listings.map(({ input }) => input)).toEqual([1])
    expect(checked.ownNotices.join(' ')).toContain('SINGLE|ANYONECANPAY')
    expect(committedSiteOutputs(site, checked)).toEqual(checked.outputs)
    const psbt = signSitePsbt(site, new Map(), privateKeys, true, network)
    const signed = Transaction.fromPSBT(psbt)
    expect(signed.getInput(0).finalScriptWitness?.[0]?.at(-1)).toBe(SigHash.ALL)
    expect(signed.getInput(1).finalScriptWitness?.[0]?.at(-1)).toBe(listingSighash)
    expect(signed.isFinal).toBe(true)
  })

  it('checks whether each SINGLE signature can pay its own output', () => {
    const fixedInputs = plain.value + inscribed.value
    const pair = (sighashType: number, payout: bigint) =>
      spendPlain(SigHash.SINGLE, (transaction) => {
        transaction.addInput(input(inscribed, { sighashType }))
        addOutput(transaction, keys.receive.address, payout)
      })

    const { site, review: checked } = review(pair(listingSighash, fixedInputs + 1n), [
      plain,
      inscribed,
    ])
    expect(checked.ownNotices).toContainEqual(expect.stringMatching(/outputs spend more/))
    const signed = signSitePsbt(site, new Map(), privateKeys, true, network)
    expect(Transaction.fromPSBT(signed).isFinal).toBe(true)
    expect(() => review(pair(SigHash.SINGLE, fixedInputs), [plain, inscribed])).not.toThrow()
    expect(() => review(pair(SigHash.SINGLE, fixedInputs + 1n), [plain, inscribed])).toThrow(
      /more than the inputs hold/,
    )
  })

  it('refuses inputs toSignInputs names wrongly', () => {
    const psbt = spendPlain()

    expect(() => review(psbt, [])).toThrow(/Nothing in this PSBT/)
    expect(() => review(psbt, [], [{ index: 0 }])).toThrow(/isn't a coin of this wallet/)
    expect(() => review(psbt, [plain], [{ index: 1 }])).toThrow(/lacks/)
    expect(() => review(psbt, [plain], [{ index: 0, address: external.segwit }])).toThrow(
      /isn't at/,
    )
    expect(() => review(psbt, [plain], [{ index: 0, publicKey: keys.change.publicKey }])).toThrow(
      /isn't signed by/,
    )
    expect(() => review(psbt, [plain], [{ index: 0, sighashTypes: [listingSighash] }])).toThrow(
      /doesn't allow/,
    )
    expect(
      review(psbt, [plain], [{ index: 0, publicKey: keys.receive.publicKey }]).review.fee,
    ).toBe(1_000n)
  })

  it('requires an unlock for a locked coin and warns for a protected coin', () => {
    const stray = walletUtxo(10, keys.ordinals, 20_000n)
    const locked = {
      ...check(),
      context: { ...check().context, lockedOutpoints: new Set([outpointOf(inscribed)]) },
    }
    const listing = psbtOf((transaction) => {
      transaction.addInput(input(inscribed, { sighashType: listingSighash }))
      addOutput(transaction, keys.receive.address, 50_000n)
    })
    const strayPsbt = psbtOf((transaction) => {
      transaction.addInput(input(stray))
      addOutput(transaction, external.segwit, 19_000n)
    })

    expect(() =>
      reviewSitePsbt(readSitePsbt({ psbt: listing, toSign: null, coins: [inscribed] }), locked),
    ).toThrow(/locked/i)
    const { site, review: reviewed } = review(strayPsbt, [stray])
    expect(reviewed.ownNotices).toContainEqual(expect.stringMatching(/protected/))
    expect(() => reviewSitePsbt(site, { ...check(), forBroadcast: true })).toThrow(/protected/)
    expect(review(strayPsbt, [{ ...stray, indexed: false }]).review.ownNotices).toEqual([
      expect.stringContaining('protected address'),
      expect.stringMatching(/inscriptions may not be shown/),
    ])
  })

  it('warns before signing and blocks broadcasting when a wallet inscription goes to the fee or splits', () => {
    const toFee = psbtOf((transaction) => {
      transaction.addInput(input(plain))
      transaction.addInput(input(inscribed))
      addOutput(transaction, external.segwit, 50_000n)
    })
    const split = psbtOf((transaction) => {
      transaction.addInput(input(inscribed))
      transaction.addInput(input(plain))
      addOutput(transaction, external.taproot, 5_000n)
      addOutput(transaction, external.segwit, 54_000n)
    })

    for (const [psbt, risk] of [
      [toFee, /lost to the fee/],
      [split, /split across outputs/],
    ] as const) {
      const { site, review: reviewed } = review(psbt, [plain, inscribed])
      expect(reviewed.ownNotices).toContainEqual(expect.stringMatching(risk))
      const signed = signSitePsbt(site, new Map(), privateKeys, true, network)
      expect(readPsbt(signed).isFinal).toBe(true)
      expect(() => reviewSitePsbt(site, { ...check(), forBroadcast: true })).toThrow(
        AssetAtRiskError,
      )
    }
  })

  it('warns about an inscription of Saffron’s landing whole in an output with no address', () => {
    for (const script of [opReturn, anyoneCanSpend]) {
      const unaddressed = psbtOf((transaction) => {
        transaction.addInput(input(inscribed))
        transaction.addInput(input(plain))
        transaction.addOutput({ script, amount: 10_000n })
        addOutput(transaction, keys.change.address, 49_000n)
      })

      expect(review(unaddressed, [inscribed, plain]).review.ownNotices).toContainEqual(
        expect.stringMatching(/land in an output with no address/),
      )
    }
  })

  it('warns when another’s inscription lands in an output with no address', () => {
    const unaddressed = psbtOf((transaction) => {
      transaction.addInput(input(sellerCoin))
      transaction.addInput(input(plain))
      transaction.addOutput({ script: opReturn, amount: 10_000n })
      addOutput(transaction, keys.change.address, 49_000n)
    })
    const { review: reviewed } = review(unaddressed, [plain], null, sellerRead)

    expect(reviewed.otherNotices).toEqual([
      "Input 0's inscription would land in an output with no address",
    ])
  })

  // A site can spend any number of coins ord hasn't indexed, so they share one notice.
  it('notes the coins ord hasn’t indexed in one notice, however many there are', () => {
    const others = [52, 53, 54].map(fakeTxid)
    const otherScript = hex.encode(parseAddress(external.taproot, network).scriptPubKey)
    const unindexed = new Map(
      others.map((txid): [string, PreviousOutput] => [
        `${txid}:0`,
        { value: 1_000n, scriptPubKey: otherScript, inscriptions: null },
      ]),
    )
    const psbt = (count: number) =>
      psbtOf((transaction) => {
        transaction.addInput(input(plain))
        for (const txid of others.slice(0, count)) transaction.addInput({ txid, index: 0 })
        addOutput(transaction, external.segwit, 49_000n)
      })

    expect(review(psbt(1), [plain], null, unindexed).review.otherNotices).toEqual([
      "ord hasn't indexed input 1's coin yet, so its inscriptions aren't shown",
    ])
    expect(review(psbt(3), [plain], null, unindexed).review.otherNotices).toEqual([
      "ord hasn't indexed the coins of 3 inputs yet, so their inscriptions aren't shown",
    ])
  })

  // Others' coins at the given address, each holding the given number of inscriptions, as Saffron
  // reads them from the chain.
  function othersCoins(count: number, inscriptionsEach: number) {
    const otherScript = hex.encode(parseAddress(external.taproot, network).scriptPubKey)
    const coins = Array.from({ length: count }, (_, position) => ({
      txid: fakeTxid(200 + position),
      inscriptions: Array.from({ length: inscriptionsEach }, (_, index) =>
        inscriptionId(1_000 * (position + 1) + index),
      ),
    }))
    const read = new Map(
      coins.map(({ txid, inscriptions }): [string, PreviousOutput] => [
        `${txid}:0`,
        { value: 1_000n, scriptPubKey: otherScript, inscriptions },
      ]),
    )

    return { coins, read }
  }

  // A site can spend any number of others' coins, so their risks share a notice for each outcome.
  it('notes the risks to others’ inscriptions in one notice for each outcome', () => {
    const { coins, read } = othersCoins(31, 1)
    const unaddressed = coins.slice(0, 30)
    const [toFee] = coins.slice(30)
    const psbt = psbtOf((transaction) => {
      for (const { txid } of unaddressed) transaction.addInput({ txid, index: 0 })
      transaction.addInput(input(plain))
      if (toFee) transaction.addInput({ txid: toFee.txid, index: 0 })
      for (const _ of unaddressed) transaction.addOutput({ script: opReturn, amount: 1_000n })
      addOutput(transaction, keys.change.address, 48_000n)
    })

    expect(review(psbt, [plain], null, read).review.otherNotices).toEqual([
      'The inscriptions of 30 inputs would land in an output with no address',
      "Input 31's inscription would be lost to the fee",
    ])
  })

  // A coin keeps only its first inscriptions, and so does the coin an output makes, however many
  // coins land on it.
  it('lists only a coin’s worth of inscriptions on an output, and counts them all', () => {
    const { coins, read } = othersCoins(3, maximumInscriptionsPerCoin)
    const psbt = psbtOf((transaction) => {
      for (const { txid } of coins) transaction.addInput({ txid, index: 0 })
      transaction.addInput(input(plain))
      addOutput(transaction, external.taproot, 3_000n)
      addOutput(transaction, keys.change.address, 48_000n)
    })
    const [landing] = review(psbt, [plain], null, read).review.outputs

    expect(landing?.inscriptions).toEqual(
      coins.flatMap(({ inscriptions }) => inscriptions).slice(0, maximumInscriptionsPerCoin),
    )
    expect(landing?.inscriptionCount).toBe(3 * maximumInscriptionsPerCoin)
  })

  // A site orders the inputs, so another's coin ahead of the wallet's fills the output's list.
  it("names the wallet's own inscription that leaves, though others' fill its output's list", () => {
    const { coins, read } = othersCoins(1, maximumInscriptionsPerCoin)
    const psbt = psbtOf((transaction) => {
      for (const { txid } of coins) transaction.addInput({ txid, index: 0 })
      transaction.addInput(input(inscribed))
      transaction.addInput(input(plain))
      addOutput(transaction, external.taproot, 1_000n + inscribed.value)
      addOutput(transaction, keys.change.address, 48_000n)
    })
    const reviewed = review(psbt, [inscribed, plain], null, read).review

    expect(reviewed.outputs[0]?.inscriptions).not.toContain(inscription)
    expect(reviewed.leavingInscriptions).toEqual([
      { input: 1, inscriptions: [inscription], inscriptionCount: 1 },
    ])
    expect(reviewed.ownNotices).toEqual(['Your inscription on input 1 goes to someone else'])
  })

  it('shows the minimum fee for each ALL|ANYONECANPAY signature when another input is unknown', () => {
    const large = signableUtxo(11, keys.receive, 1_000_000n)
    const psbt = psbtOf((transaction) => {
      transaction.addInput(input(large, { sighashType: SigHash.ALL_ANYONECANPAY }))
      transaction.addInput(input(sellerCoin))
      transaction.addInput(input(funding, { sighashType: SigHash.ALL_ANYONECANPAY }))
      addOutput(transaction, external.segwit, 900n)
      addOutput(transaction, keys.change.address, 1_100n)
    })
    const { review: reviewed } = review(psbt, [large, funding])

    expect(reviewed.inputs[1]?.value).toBeNull()
    expect(reviewed.fee).toBeNull()
    expect(reviewed.feeRate).toBeNull()
    expect(reviewed.ownNotices.filter((notice) => notice.includes('pays at least'))).toEqual([
      'Any transaction using the signature for input 0 pays at least 998,000 SATS in fees.',
      'Any transaction using the signature for input 2 pays at least 98,000 SATS in fees.',
    ])
  })

  it('warns about a high fee and keeps the limit for broadcast', () => {
    const large = signableUtxo(11, keys.receive, 2_000_000n)
    const tiny = psbtOf((transaction) => {
      transaction.addInput(input(large))
      addOutput(transaction, external.segwit, 1_000n)
    })

    const { site, review: reviewed } = review(tiny, [large])
    expect(reviewed.ownNotices).toContainEqual(expect.stringMatching(/above Saffron’s limit/))
    expect(() => reviewSitePsbt(site, { ...check(), forBroadcast: true })).toThrow(
      /above Saffron’s limit/,
    )
  })

  it('warns for excessive fees whatever the other inputs and outputs are', () => {
    const large = signableUtxo(11, keys.receive, 2_000_000n)
    const vault = walletUtxo(20, keys.change, 10_000n)
    const vaultScript = hex.encode(Script.encode([0, new Uint8Array(32)]))
    const vaultCoin = new Map<string, PreviousOutput>([
      [outpointOf(vault), { value: 10_000n, scriptPubKey: vaultScript, inscriptions: [] }],
    ])
    const withReturn = psbtOf((transaction) => {
      transaction.addInput(input(large))
      addOutput(transaction, external.segwit, 1_000n)
      transaction.addOutput({ script: opReturn, amount: 0n })
    })
    const withVault = psbtOf((transaction) => {
      transaction.addInput(input(large))
      transaction.addInput({ txid: vault.txid, index: vault.vout })
      addOutput(transaction, external.segwit, 1_000n)
    })

    expect(review(withReturn, [large]).review.ownNotices).toContainEqual(
      expect.stringMatching(/above Saffron’s limit/),
    )
    expect(review(withVault, [large], null, vaultCoin).review.ownNotices).toContainEqual(
      expect.stringMatching(/above Saffron’s limit/),
    )
  })

  it('sizes an output with no address from its script', () => {
    const psbt = psbtOf((transaction) => {
      transaction.addInput(input(plain))
      addOutput(transaction, external.segwit, 48_000n)
      transaction.addOutput({ script: opReturn, amount: 0n })
    })

    expect(review(psbt, [plain]).review.feeRate).toBe(2_000 / Math.ceil(10.5 + 68 + 31 + 14))
  })

  // The signature covers the script's bytes and the chain keeps them, so the review carries them.
  it('gives the whole script of an output with no address, and says when it only writes data', () => {
    const psbt = psbtOf((transaction) => {
      transaction.addInput(input(plain))
      addOutput(transaction, external.segwit, 47_000n)
      transaction.addOutput({ script: opReturn, amount: 0n })
      transaction.addOutput({ script: anyoneCanSpend, amount: 1_000n })
    })
    const { outputs } = review(psbt, [plain]).review

    expect(outputs.map(({ address, script }) => ({ address, script }))).toEqual([
      { address: external.segwit, script: null },
      { address: null, script: { hex: '6a03010203', data: true } },
      { address: null, script: { hex: '51', data: false } },
    ])
  })

  it("sizes another's P2SH coin as a bare input, since its script could be anything", () => {
    const other = walletUtxo(21, keys.change, 10_000n)
    const p2shScript = hex.encode(Script.encode(['HASH160', new Uint8Array(20), 'EQUAL']))
    const otherCoin = new Map<string, PreviousOutput>([
      [outpointOf(other), { value: 10_000n, scriptPubKey: p2shScript, inscriptions: [] }],
    ])
    const psbt = psbtOf((transaction) => {
      transaction.addInput(input(plain))
      transaction.addInput({ txid: other.txid, index: other.vout })
      addOutput(transaction, external.segwit, 58_000n)
    })

    expect(review(psbt, [plain], null, otherCoin).review.feeRate).toBe(
      2_000 / Math.ceil(10.5 + 68 + 41 + 31),
    )
  })
})

describe("the wallet's own inscriptions leaving", () => {
  const plain = signableUtxo(31, keys.receive, 100_000n)

  function giveaway(coin: WalletUtxo): Uint8Array {
    return psbtOf((transaction) => {
      transaction.addInput(input(coin))
      transaction.addInput(input(plain))
      addOutput(transaction, external.taproot, coin.value)
      addOutput(transaction, external.segwit, 98_000n)
    })
  }

  it('warns when one goes to someone else', () => {
    expect(review(giveaway(inscribed), [inscribed, plain]).review.ownNotices).toEqual([
      'Your inscription on input 0 goes to someone else',
    ])
  })

  it('counts every inscription on the coin, not only those it names', () => {
    const ids = Array.from({ length: 20 }, (_, position) => inscriptionId(600 + position))
    const many = walletUtxo(34, keys.ordinals, 546n, { inscriptions: ids, inscriptionCount: 25 })

    expect(review(giveaway(many), [many, plain]).review.ownNotices).toEqual([
      'Your 25 inscriptions on input 0 go to someone else',
    ])
  })

  it("doesn't warn when it stays in the wallet", () => {
    const psbt = psbtOf((transaction) => {
      transaction.addInput(input(inscribed))
      transaction.addInput(input(plain))
      addOutput(transaction, keys.ordinals.address, inscribed.value)
      addOutput(transaction, external.segwit, 98_000n)
    })

    expect(review(psbt, [inscribed, plain]).review.ownNotices).toEqual([])
  })
})

// ord makes a new inscription the child of one its transaction spends, and reads it from the
// witness of an input, which Saffron never sees for one it doesn't sign. So a PSBT that only moves
// the wallet's inscription within the wallet, beside such an input, could give it children.
describe("the wallet's own inscriptions beside inputs Saffron doesn't sign", () => {
  const plain = signableUtxo(36, keys.receive, 100_000n)
  const other = { txid: fakeTxid(52), index: 0 }
  const read = new Map<string, PreviousOutput>([
    [
      `${other.txid}:0`,
      {
        value: 5_000n,
        scriptPubKey: hex.encode(parseAddress(external.taproot, network).scriptPubKey),
        inscriptions: [],
      },
    ],
  ])

  function besideAnother(coin: WalletUtxo, recipient: string): Uint8Array {
    return psbtOf((transaction) => {
      transaction.addInput(input(coin))
      transaction.addInput(other)
      addOutput(transaction, recipient, coin.value)
    })
  }

  it('warns of one that stays in the wallet, and names it', () => {
    const psbt = besideAnother(inscribed, keys.ordinals.address)
    const reviewed = review(psbt, [inscribed], null, read).review

    expect(reviewed.possibleParents).toEqual([
      { input: 0, inscriptions: [inscription], inscriptionCount: 1 },
    ])
    expect(reviewed.ownNotices).toEqual([
      "Your inscription on input 0 can get child inscriptions from the inputs you don't sign",
    ])
    expect(reviewed.leavingInscriptions).toEqual([])
  })

  it('counts every inscription on the coin, not only those it names', () => {
    const ids = Array.from({ length: 20 }, (_, position) => inscriptionId(700 + position))
    const many = walletUtxo(37, keys.ordinals, 546n, { inscriptions: ids, inscriptionCount: 25 })
    const reviewed = review(besideAnother(many, keys.ordinals.address), [many], null, read).review

    expect(reviewed.possibleParents).toEqual([
      { input: 0, inscriptions: ids, inscriptionCount: 25 },
    ])
    expect(reviewed.ownNotices).toEqual([
      "Your 25 inscriptions on input 0 can get child inscriptions from the inputs you don't sign",
    ])
  })

  it('says only that one goes to someone else when it does', () => {
    const psbt = besideAnother(inscribed, external.taproot)
    const reviewed = review(psbt, [inscribed], null, read).review

    expect(reviewed.possibleParents).toEqual([])
    expect(reviewed.ownNotices).toEqual(['Your inscription on input 0 goes to someone else'])
  })

  it('says nothing when Saffron signs every input', () => {
    const psbt = psbtOf((transaction) => {
      transaction.addInput(input(inscribed))
      transaction.addInput(input(plain))
      addOutput(transaction, keys.ordinals.address, inscribed.value)
      addOutput(transaction, external.segwit, 98_000n)
    })
    const reviewed = review(psbt, [inscribed, plain]).review

    expect(reviewed.possibleParents).toEqual([])
    expect(reviewed.ownNotices).toEqual([])
  })

  it('says nothing of a coin that carries no inscription', () => {
    const psbt = besideAnother(plain, keys.change.address)
    const reviewed = review(psbt, [plain], null, read).review

    expect(reviewed.possibleParents).toEqual([])
    expect(reviewed.ownNotices).toEqual([])
  })
})

// A wallet with lanes protects a coin by its address alone, so an inscription at a payment address
// can go out with a later payment. Send has the user check that address before it moves one there,
// and a site's PSBT that does the same showed only its fee leaving.
describe("the wallet's own inscriptions going to its payment addresses", () => {
  const plain = signableUtxo(38, keys.receive, 100_000n)
  const warning =
    'Your inscription on input 0 goes to one of your payment addresses, where it can go out with a payment'

  function movedTo(recipient: string, coin = inscribed): Uint8Array {
    return psbtOf((transaction) => {
      transaction.addInput(input(coin))
      transaction.addInput(input(plain))
      addOutput(transaction, recipient, coin.value + 99_500n)
    })
  }

  it('warns of one that goes to a payment address, and names it', () => {
    const reviewed = review(movedTo(keys.receive.address), [inscribed, plain]).review

    expect(reviewed.unprotectedInscriptions).toEqual([
      { input: 0, inscriptions: [inscription], inscriptionCount: 1 },
    ])
    expect(reviewed.ownNotices).toEqual([warning])
    expect(reviewed.leavingInscriptions).toEqual([])
    expect(reviewed.leaving).toBe(500n)
  })

  it('warns of one that goes to a change address', () => {
    const reviewed = review(movedTo(keys.change.address), [inscribed, plain]).review

    expect(reviewed.unprotectedInscriptions).toHaveLength(1)
    expect(reviewed.ownNotices).toEqual([warning])
  })

  it('counts every inscription on the coin, not only those it names', () => {
    const ids = Array.from({ length: 20 }, (_, position) => inscriptionId(800 + position))
    const many = walletUtxo(39, keys.ordinals, 546n, { inscriptions: ids, inscriptionCount: 25 })
    const reviewed = review(movedTo(keys.receive.address, many), [many, plain]).review

    expect(reviewed.unprotectedInscriptions).toEqual([
      { input: 0, inscriptions: ids, inscriptionCount: 25 },
    ])
    expect(reviewed.ownNotices).toEqual([
      'Your 25 inscriptions on input 0 go to one of your payment addresses, where they can go out with a payment',
    ])
  })

  it('warns of one already at a payment address that moves to another', () => {
    const carried = walletUtxo(40, keys.secondReceive, 10_000n, { inscriptions: [inscription] })
    const reviewed = review(movedTo(keys.receive.address, carried), [carried, plain]).review

    expect(reviewed.ownNotices).toEqual([warning])
  })

  it('warns that it can get children too, beside an input Saffron doesn’t sign', () => {
    const other = { txid: fakeTxid(53), index: 0 }
    const read = new Map<string, PreviousOutput>([
      [
        `${other.txid}:0`,
        {
          value: 5_000n,
          scriptPubKey: hex.encode(parseAddress(external.taproot, network).scriptPubKey),
          inscriptions: [],
        },
      ],
    ])
    const psbt = psbtOf((transaction) => {
      transaction.addInput(input(inscribed))
      transaction.addInput(other)
      addOutput(transaction, keys.receive.address, inscribed.value)
    })
    const reviewed = review(psbt, [inscribed], null, read).review

    expect(reviewed.ownNotices).toEqual([
      warning,
      "Your inscription on input 0 can get child inscriptions from the inputs you don't sign",
    ])
  })

  it('says nothing of one that goes to the ordinals address', () => {
    const reviewed = review(movedTo(keys.ordinals.address), [inscribed, plain]).review

    expect(reviewed.unprotectedInscriptions).toEqual([])
    expect(reviewed.ownNotices).toEqual([])
  })

  it('says only that one goes to someone else when it does', () => {
    const reviewed = review(movedTo(external.taproot), [inscribed, plain]).review

    expect(reviewed.unprotectedInscriptions).toEqual([])
    expect(reviewed.ownNotices).toEqual(['Your inscription on input 0 goes to someone else'])
  })

  it('says nothing of a coin that carries no inscription', () => {
    const psbt = psbtOf((transaction) => {
      transaction.addInput(input(plain))
      addOutput(transaction, keys.change.address, 99_500n)
    })
    const reviewed = review(psbt, [plain]).review

    expect(reviewed.unprotectedInscriptions).toEqual([])
    expect(reviewed.ownNotices).toEqual([])
  })
})

// A listing commits only to its coin and the output at its index, so it holds in any transaction
// that keeps both. A whole signature over one that counted the coin as someone else's would have
// the wallet pay its own listing's price while the coin went elsewhere.
describe('a coin of this wallet that Saffron isn’t signing', () => {
  const otherScript = parseAddress(external.taproot, network).scriptPubKey
  const otherCoin = { txid: fakeTxid(51), vout: 0, value: 5_000n }
  // The chain, from which Saffron reads every input it doesn't sign.
  const chain = new Map<string, PreviousOutput>([
    [
      outpointOf(inscribed),
      { value: 10_000n, scriptPubKey: inscribed.scriptPubKey, inscriptions: [inscription] },
    ],
    [
      `${otherCoin.txid}:${otherCoin.vout}`,
      { value: otherCoin.value, scriptPubKey: hex.encode(otherScript), inscriptions: [] },
    ],
  ])
  const unsignedCoin = /Input 1 spends a coin of this wallet that Saffron isn't signing/

  // The wallet's listing beside its payment coin, which pays the listing's price back to the
  // wallet, while the listed coin goes to someone else.
  function reusing(): Uint8Array {
    const listing = Transaction.fromPSBT(listed())
    const { finalScriptWitness, ...unsigned } = listing.getInput(0)

    return psbtOf((transaction) => {
      transaction.addInput(input(funding))
      transaction.addInput(unsigned)
      transaction.addInput({
        txid: otherCoin.txid,
        index: otherCoin.vout,
        witnessUtxo: { script: otherScript, amount: otherCoin.value },
      })
      addOutput(transaction, keys.change.address, 49_500n)
      transaction.addOutput(listing.getOutput(0))
      addOutput(transaction, external.taproot, 11_000n)
      if (finalScriptWitness) transaction.updateInput(1, { finalScriptWitness }, true)
    })
  }

  it('warns about a wallet coin that toSignInputs leaves out and counts its value', () => {
    const site = readSitePsbt({
      psbt: reusing(),
      toSign: [{ index: 0 }],
      coins: [funding, inscribed],
    })

    const reviewed = reviewSitePsbt(site, check(chain))
    expect(reviewed.ownNotices).toContainEqual(expect.stringMatching(unsignedCoin))
    expect(reviewed.inputs[1]).toMatchObject({ own: true, signs: false })
    expect(reviewed.leaving).toBe(10_500n)
    expect(() => reviewSitePsbt(site, { ...check(chain), forBroadcast: true })).toThrow(
      unsignedCoin,
    )
    const locked = check(chain)
    locked.context.lockedOutpoints = new Set([outpointOf(inscribed)])
    expect(() => reviewSitePsbt(site, locked)).toThrow(/Input 1 is locked/)
  })

  it('warns for a coin a mempool spend took out of the read, where its listing holds', () => {
    const psbt = reusing()
    const transaction = Transaction.fromPSBT(psbt)
    const coins = [0, 1, 2].map(
      (index) => transaction.getInput(index).witnessUtxo as { script: Uint8Array; amount: bigint },
    )
    const sighash = transaction.preimageWitnessV1(
      1,
      coins.map(({ script }) => script),
      listingSighash,
      coins.map(({ amount }) => amount),
    )
    const witness = transaction.getInput(1).finalScriptWitness?.[0] as Uint8Array
    const listedKey = hex.decode(inscribed.scriptPubKey).subarray(2)

    expect(schnorr.verify(witness.subarray(0, 64), sighash, listedKey)).toBe(true)
    expect(review(psbt, [funding], null, chain).review.ownNotices).toContainEqual(
      expect.stringMatching(unsignedCoin),
    )
  })

  it('traces known carriers up to an input with an unknown value and names the rest', () => {
    const laterId = inscriptionId(8)
    const later = walletUtxo(52, keys.ordinals, 10_000n, { inscriptions: [laterId] })
    const psbt = psbtOf((transaction) => {
      transaction.addInput(input(inscribed))
      transaction.addInput({ txid: otherCoin.txid, index: otherCoin.vout })
      transaction.addInput(input(later))
      transaction.addInput(input(funding, { sighashType: SigHash.ALL_ANYONECANPAY }))
      addOutput(transaction, external.taproot, inscribed.value)
      addOutput(transaction, keys.change.address, funding.value)
    })
    const { review: reviewed } = review(psbt, [inscribed, later, funding], [{ index: 3 }])

    expect(reviewed.fee).toBeNull()
    expect(reviewed.outputs.map(({ inscriptions }) => inscriptions)).toEqual([[inscription], []])
    expect(reviewed.atRiskInscriptions).toEqual([
      { input: 2, inscriptions: [laterId], inscriptionCount: 1 },
    ])
  })

  it('still lists a coin beside one, since a listing commits to nothing else', () => {
    const listing = psbtOf((transaction) => {
      transaction.addInput(input(funding))
      transaction.addInput(input(inscribed, { sighashType: listingSighash }))
      addOutput(transaction, external.segwit, 1_000n)
      addOutput(transaction, keys.receive.address, 50_000n)
    })
    const { review: reviewed } = review(listing, [funding, inscribed], [{ index: 1 }])

    expect(reviewed.listings).toMatchObject([{ input: 1, payment: { output: 1, own: 'receive' } }])
  })
})

// The same holds for a listing another of the user's wallets signed, but a refusal would tell the
// site which coins are the user's, so the window warns instead.
describe("a coin of another of the user's wallets", () => {
  const otherWallets = new Map([[seller.address, 'Savings']])

  // That wallet's listing completed with this wallet's coins: it gets its price, and the site the
  // coin.
  function completing(): Uint8Array {
    const listing = Transaction.fromPSBT(sellerListing())
    const { finalScriptWitness, ...unsigned } = listing.getInput(0)

    return psbtOf((transaction) => {
      transaction.addInput(input(bumps[0] as WalletUtxo))
      transaction.addInput(input(bumps[1] as WalletUtxo))
      transaction.addInput(unsigned)
      transaction.addInput(input(funding))
      addOutput(transaction, keys.receive.address, 1_200n)
      addOutput(transaction, external.taproot, 10_000n)
      transaction.addOutput(listing.getOutput(0))
      addOutput(transaction, keys.change.address, 49_000n)
      if (finalScriptWitness) transaction.updateInput(2, { finalScriptWitness }, true)
    })
  }

  function reviewed(psbt: Uint8Array, wallets: Map<string, string>, coins = [...bumps, funding]) {
    return reviewSitePsbt(readSitePsbt({ psbt, toSign: null, coins }), check(sellerRead, wallets))
  }

  it('warns of it by input and wallet, and still reviews a whole signature', () => {
    expect(reviewed(completing(), otherWallets)).toMatchObject({
      commitment: 'whole',
      fee: 1_000n,
      ownNotices: [
        'Input 2 is a coin of Savings, not signed here; this would complete any listing Savings signed for it',
      ],
    })
  })

  // A site chooses how many inputs there are, so the wallet is named once.
  it('warns once for a wallet, however many of its coins are spent', () => {
    const second = { ...sellerCoin, txid: '7c'.repeat(32) }
    const read = new Map([
      ...sellerRead,
      [outpointOf(second), { ...(sellerRead.get(outpointOf(sellerCoin)) as PreviousOutput) }],
    ])
    const psbt = psbtOf((transaction) => {
      transaction.addInput(input(funding))
      transaction.addInput(input(sellerCoin))
      transaction.addInput(input(second))
      addOutput(transaction, keys.change.address, 99_000n)
    })
    const site = readSitePsbt({ psbt, toSign: null, coins: [funding] })

    expect(reviewSitePsbt(site, check(read, otherWallets)).ownNotices).toEqual([
      '2 inputs are coins of Savings, not signed here; this would complete any listing Savings signed for them',
    ])
  })

  it("says nothing of a stranger's coin", () => {
    expect(reviewed(completing(), new Map([[external.segwit, 'Savings']])).ownNotices).toEqual([])
  })

  it('says nothing beside a listing, which commits to no other input', () => {
    const listing = psbtOf((transaction) => {
      transaction.addInput(input(inscribed, { sighashType: listingSighash }))
      transaction.addInput(input(sellerCoin))
      addOutput(transaction, keys.receive.address, 50_000n)
    })

    expect(reviewed(listing, otherWallets, [inscribed])).toMatchObject({
      commitment: 'listing',
      ownNotices: [],
    })
  })
})

describe('an output that only reads like one of the wallet’s addresses', () => {
  const plain = signableUtxo(41, keys.receive, 100_000n)

  it('is no address of the wallet, so what it takes leaves', () => {
    const psbt = uncheckedPsbtOf((transaction) => {
      transaction.addInput(input(plain))
      transaction.addOutput({ script: pushedAnotherWay(keys.receive.address), amount: 99_000n })
    })
    const { review: reviewed } = review(psbt, [plain])

    expect(reviewed.outputs[0]).toMatchObject({ address: null, own: null })
    expect(reviewed.leaving).toBe(100_000n)
  })

  it('warns about an inscription of Saffron’s landing there', () => {
    const psbt = uncheckedPsbtOf((transaction) => {
      transaction.addInput(input(inscribed))
      transaction.addInput(input(plain))
      transaction.addOutput({
        script: pushedAnotherWay(keys.ordinals.address),
        amount: inscribed.value,
      })
      addOutput(transaction, keys.change.address, 99_000n)
    })

    expect(review(psbt, [inscribed, plain]).review.ownNotices).toContainEqual(
      expect.stringMatching(/land in an output with no address/),
    )
  })

  it('warns about a listing it would pay', () => {
    const listing = uncheckedPsbtOf((transaction) => {
      transaction.addInput(input(inscribed, { sighashType: listingSighash }))
      transaction.addOutput({ script: pushedAnotherWay(keys.receive.address), amount: 50_000n })
    })

    expect(review(listing, [inscribed]).review.ownNotices).toContainEqual(
      expect.stringMatching(/output 0, which has no address/),
    )
  })
})

describe('danger notices, merged inscriptions, and timelocks', () => {
  const plain = signableUtxo(70, keys.receive, 50_000n)
  const secondInscribed = walletUtxo(71, keys.ordinals, 10_000n, {
    inscriptions: [inscriptionId(8)],
  })

  it('marks only high-severity PSBT risks in dangerNotices', () => {
    const safeListing = psbtOf((transaction) => {
      transaction.addInput(input(inscribed, { sighashType: listingSighash }))
      addOutput(transaction, keys.receive.address, 50_000n)
    })
    expect(review(safeListing, [inscribed]).review.dangerNotices).toEqual([])

    const nonePsbt = psbtOf((transaction) => {
      transaction.addInput(input(plain, { sighashType: SigHash.NONE_ANYONECANPAY }))
      addOutput(transaction, external.segwit, 49_000n)
    })
    const noneReviewed = review(nonePsbt, [plain]).review
    expect(noneReviewed.dangerNotices).toEqual([expect.stringContaining('NONE')])
    expect(noneReviewed.ownNotices).toEqual(expect.arrayContaining(noneReviewed.dangerNotices))

    const giveaway = psbtOf((transaction) => {
      transaction.addInput(input(inscribed, { sighashType: listingSighash }))
      addOutput(transaction, external.segwit, 5_000n)
    })
    expect(review(giveaway, [inscribed]).review.dangerNotices).toEqual([
      'The payment for input 0 goes to someone else',
      'The payment for input 0 is less than its coin holds; whoever buys it gets the rest',
    ])

    const burned = psbtOf((transaction) => {
      transaction.addInput(input(plain))
      transaction.addInput(input(inscribed))
      addOutput(transaction, external.segwit, 50_000n)
    })
    expect(review(burned, [plain, inscribed]).review.dangerNotices).toEqual([
      expect.stringMatching(/lost to the fee/),
    ])

    const large = signableUtxo(72, keys.receive, 2_000_000n)
    const highFee = psbtOf((transaction) => {
      transaction.addInput(input(large))
      addOutput(transaction, external.segwit, 1_000n)
    })
    expect(review(highFee, [large]).review.dangerNotices).toEqual([
      expect.stringMatching(/above Saffron’s limit/),
    ])
  })

  it('warns only when a wallet output combines inscriptions from two or more inputs', () => {
    const mergedOwn = psbtOf((transaction) => {
      transaction.addInput(input(inscribed))
      transaction.addInput(input(secondInscribed))
      transaction.addInput(input(plain))
      addOutput(transaction, keys.ordinals.address, inscribed.value + secondInscribed.value)
      addOutput(transaction, keys.change.address, 49_000n)
    })
    const reviewed = review(mergedOwn, [inscribed, secondInscribed, plain]).review
    expect(reviewed.ownNotices).toContain(
      'Output 0 combines inscriptions from 2 inputs into one coin.',
    )
    expect(reviewed.dangerNotices).toEqual([])

    const mergedExternal = psbtOf((transaction) => {
      transaction.addInput(input(inscribed))
      transaction.addInput(input(secondInscribed))
      transaction.addInput(input(plain))
      addOutput(transaction, external.taproot, inscribed.value + secondInscribed.value)
      addOutput(transaction, keys.change.address, 49_000n)
    })
    expect(
      review(mergedExternal, [inscribed, secondInscribed, plain]).review.ownNotices,
    ).not.toContainEqual(expect.stringContaining('combines inscriptions'))
  })

  it('warns on BIP68 locks and future lockTime, ignoring reached anti-fee-sniping lockTime', () => {
    const relativeBlock = psbtOf((transaction) => {
      transaction.addInput(input(plain, { sequence: 144 }))
      addOutput(transaction, external.segwit, 49_000n)
    })
    expect(review(relativeBlock, [plain]).review.ownNotices).toContain(
      'This transaction requires an input to age 144 blocks before confirmation.',
    )

    const futureLockTime = new Transaction({ lockTime: 201 })
    futureLockTime.addInput(input(plain, { sequence: 0xfffffffd }))
    addOutput(futureLockTime, external.segwit, 49_000n)
    expect(review(futureLockTime.toPSBT(), [plain]).review.ownNotices).toContain(
      'This transaction can confirm only after block 201.',
    )

    // tipHeight in check() is 200, so lockTime 200 (anti-fee-sniping) is already spendable.
    const antiFeeSniping = new Transaction({ lockTime: 200 })
    antiFeeSniping.addInput(input(plain, { sequence: 0xfffffffd }))
    addOutput(antiFeeSniping, external.segwit, 49_000n)
    expect(review(antiFeeSniping.toPSBT(), [plain]).review.ownNotices).toEqual([])
  })
})
