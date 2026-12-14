import { describe, expect, it, vi } from 'vitest'
import {
  buildCancel,
  buildChild,
  buildConsolidation,
  buildSpeedUp,
  cancelDustMessage,
  changeNotLastMessage,
  childRateMessage,
  consolidationCoinMessage,
  consolidationDustMessage,
  consolidationSizeMessage,
  feeTookAssetSats,
  outbids,
  outpointOf,
  paidBy,
  type ReplacedSend,
  speedUpMovesMessage,
  type TransactionPlan,
  type WalletUtxo,
} from '../src'
import { external, inscriptionId, keys, network, walletUtxo } from './wallet-fixtures'

const context = { lockedOutpoints: new Set<string>() }
const payment = walletUtxo(1, keys.receive, 50_000n)
const inscribed = walletUtxo(2, keys.ordinals, 10_000n, { inscriptions: [inscriptionId(2)] })
const plainCoin = walletUtxo(3, keys.secondReceive, 40_000n)
const notPlain = [
  walletUtxo(4, keys.receive, 90_000n, { inscriptions: [inscriptionId(4)] }),
  walletUtxo(6, keys.receive, 90_000n, { confirmations: 0 }),
  walletUtxo(7, keys.receive, 90_000n, { indexed: false }),
  walletUtxo(8, keys.ordinals, 90_000n),
]

function bitcoinSend(change: bigint): ReplacedSend {
  return {
    inputs: [payment],
    outputs: [
      { address: external.segwit, value: 30_000n },
      { address: keys.change.address, value: change },
    ],
    virtualSize: 141,
    parent: null,
    change: 1,
  }
}

function options(replaced: ReplacedSend, feeRate: number, candidates: WalletUtxo[] = []) {
  return {
    replaced,
    candidates,
    feeRate,
    changeAddress: keys.change.address,
    context,
    network,
  }
}

function paid(plan: TransactionPlan) {
  return { fee: plan.fee, virtualSize: plan.virtualSize }
}

describe('buildSpeedUp', () => {
  it('keeps every coin and output, and takes the higher fee from change', () => {
    const replaced = bitcoinSend(19_718n) // 2 sat/vB
    const plan = buildSpeedUp(options(replaced, 10, [plainCoin]))

    expect(plan.inputs.map(outpointOf)).toEqual([outpointOf(payment)])
    expect(plan.outputs).toEqual([
      { address: external.segwit, value: 30_000n, kind: 'recipient' },
      { address: keys.change.address, value: 50_000n - 30_000n - plan.fee, kind: 'change' },
    ])
    expect(plan.fee).toBe(1_410n)
    expect(outbids(paid(plan), paidBy(replaced))).toBe(true)
  })

  it('adds plain coins only when change falls short', () => {
    const replaced = bitcoinSend(19_718n)
    const plan = buildSpeedUp(options(replaced, 300, [...notPlain, plainCoin]))

    expect(plan.inputs.map(outpointOf)).toEqual([outpointOf(payment), outpointOf(plainCoin)])
    expect(plan.outputs[0]).toEqual({ address: external.segwit, value: 30_000n, kind: 'recipient' })
    expect(outbids(paid(plan), paidBy(replaced))).toBe(true)
    expect(() => buildSpeedUp(options(replaced, 300, notPlain))).toThrow(
      'Not enough plain bitcoin to pay this fee',
    )
  })

  it('adds change to a send of everything, and never takes from the recipient', () => {
    const replaced: ReplacedSend = {
      inputs: [payment],
      outputs: [{ address: external.segwit, value: 49_780n }],
      virtualSize: 110,
      parent: null,
      change: null,
    }
    const plan = buildSpeedUp(options(replaced, 5, [plainCoin]))

    expect(plan.inputs.map(outpointOf)).toEqual([outpointOf(payment), outpointOf(plainCoin)])
    expect(plan.outputs.map(({ value, kind }) => [value, kind])).toEqual([
      [49_780n, 'recipient'],
      [40_000n + 220n - plan.fee, 'change'],
    ])
  })

  it('keeps an inscription on its output, at its offset', () => {
    const replaced: ReplacedSend = {
      inputs: [inscribed, payment],
      outputs: [
        { address: external.taproot, value: 10_000n },
        { address: keys.change.address, value: 49_600n },
      ],
      virtualSize: 200,
      parent: null,
      change: 1,
    }
    const plan = buildSpeedUp(options(replaced, 8))

    expect(plan.outputs[0]).toEqual({
      address: external.taproot,
      value: 10_000n,
      kind: 'inscription',
    })
    expect(plan.placements).toEqual([
      {
        outpoint: outpointOf(inscribed),
        sats: [{ outputIndex: 0, offset: 0n, start: 0n, length: 10_000n }],
      },
    ])
  })

  it('refuses a send whose change is not its last output', () => {
    const replaced = bitcoinSend(19_718n)
    const swapped = { ...replaced, outputs: [...replaced.outputs].reverse(), change: 0 }

    expect(() => buildSpeedUp(options(swapped, 10))).toThrow(changeNotLastMessage)
  })

  it('keeps paying for the parent of a child it replaces', () => {
    const replaced = { ...bitcoinSend(19_718n), parent: { fee: 200n, virtualSize: 200 } }
    const plan = buildSpeedUp(options(replaced, 10))

    expect(plan.fee).toBe(10n * BigInt(200 + plan.virtualSize) - 200n)
  })

  it('adds a plain coin rather than shrink change holding SATS of a protected coin', () => {
    const locked = walletUtxo(16, keys.receive, 50_000n)
    const small = walletUtxo(17, keys.secondReceive, 2_000n)
    const replaced: ReplacedSend = {
      inputs: [locked, small],
      outputs: [
        { address: external.segwit, value: 45_000n },
        { address: keys.change.address, value: 6_580n },
      ],
      virtualSize: 209,
      parent: null,
      change: 1,
    }
    const large = walletUtxo(18, keys.secondReceive, 100_000n)
    const lockedContext = { lockedOutpoints: new Set([outpointOf(locked)]) }

    for (const feeRate of [5, 10, 15, 40]) {
      const plan = buildSpeedUp({ ...options(replaced, feeRate, [large]), context: lockedContext })

      expect(plan.outputs[0]?.value).toBe(45_000n)
      expect(plan.placements[0]?.sats).toEqual([
        { outputIndex: 0, offset: 0n, start: 0n, length: 45_000n },
        { outputIndex: 1, offset: 0n, start: 45_000n, length: 5_000n },
      ])
    }
  })

  it('adds a plain coin rather than shrink change holding an inscription on the ordinals address', () => {
    const replaced: ReplacedSend = {
      inputs: [
        walletUtxo(20, keys.receive, 30_000n),
        inscribed,
        walletUtxo(21, keys.receive, 5_000n),
      ],
      outputs: [
        { address: external.segwit, value: 30_000n },
        { address: keys.change.address, value: 14_700n },
      ],
      virtualSize: 250,
      parent: null,
      change: 1,
    }
    const large = walletUtxo(22, keys.secondReceive, 100_000n)
    const plan = buildSpeedUp(options(replaced, 25, [large]))

    expect(plan.inputs.map(outpointOf)).toEqual([...replaced.inputs, large].map(outpointOf))
    expect(plan.placements).toEqual([
      {
        outpoint: outpointOf(inscribed),
        sats: [{ outputIndex: 1, offset: 0n, start: 0n, length: 10_000n }],
      },
    ])
  })

  it('adds plain coins until change keeps those SATS, when one falls short', () => {
    const replaced: ReplacedSend = {
      inputs: [
        walletUtxo(23, keys.receive, 30_000n),
        inscribed,
        walletUtxo(24, keys.receive, 5_000n),
      ],
      outputs: [
        { address: external.segwit, value: 30_000n },
        { address: keys.change.address, value: 14_700n },
      ],
      virtualSize: 250,
      parent: null,
      change: 1,
    }
    const small = [25, 26, 27].map((index) => walletUtxo(index, keys.secondReceive, 9_000n))
    const plan = buildSpeedUp(options(replaced, 60, small))

    expect(plan.inputs).toHaveLength(6)
    expect(plan.placements[0]?.sats).toEqual([
      { outputIndex: 1, offset: 0n, start: 0n, length: 10_000n },
    ])
  })

  it('checks the funding pool once and keeps protected SATS at their offset in change', () => {
    const locked = walletUtxo(16, keys.receive, 1_000n)
    const replaced: ReplacedSend = {
      inputs: [payment, locked, walletUtxo(17, keys.receive, 1_000n)],
      outputs: [
        { address: external.segwit, value: 45_000n },
        { address: keys.change.address, value: 6_580n },
      ],
      virtualSize: 277,
      parent: null,
      change: 1,
    }
    const lockedOutpoints = new Set([outpointOf(locked)])
    const checked = vi.spyOn(lockedOutpoints, 'has')
    const small = Array.from({ length: 12 }, (_, index) =>
      walletUtxo(20 + index, keys.secondReceive, 857n),
    )
    const plan = buildSpeedUp({ ...options(replaced, 10, small), context: { lockedOutpoints } })

    expect(plan.inputs).toEqual([...replaced.inputs, ...small.slice(0, 10)])
    expect(plan.outputs[1]?.value).toBe(6_000n)
    expect(plan.placements[0]?.sats).toEqual([
      { outputIndex: 1, offset: 5_000n, length: 1_000n, start: 0n },
    ])
    expect(checked).toHaveBeenCalledTimes(replaced.inputs.length + small.length)
    expect(() =>
      buildSpeedUp({ ...options(replaced, 10, small.slice(0, 9)), context: { lockedOutpoints } }),
    ).toThrow(speedUpMovesMessage)
  })

  it('adds another coin when the change that would keep protected SATS is dust', () => {
    const locked = walletUtxo(16, keys.receive, 45_100n)
    const replaced: ReplacedSend = {
      inputs: [locked, walletUtxo(17, keys.receive, 1_100n)],
      outputs: [
        { address: external.segwit, value: 45_000n },
        { address: keys.change.address, value: 780n },
      ],
      virtualSize: 209,
      parent: null,
      change: 1,
    }
    const extra = walletUtxo(18, keys.secondReceive, 600n)
    const plan = buildSpeedUp({
      ...options(replaced, 5, [extra]),
      context: { lockedOutpoints: new Set([outpointOf(locked)]) },
    })
    expect(plan.inputs).toEqual([...replaced.inputs, extra])
    expect(plan.outputs[1]?.value).toBe(415n)
  })

  it('keeps the coin of a child it replaces where the child put it', () => {
    const incoming = walletUtxo(19, keys.ordinals, 10_000n, { confirmations: 0, indexed: false })
    const replaced: ReplacedSend = {
      inputs: [incoming, plainCoin],
      outputs: [
        { address: keys.ordinals.address, value: 10_000n },
        { address: keys.change.address, value: 39_000n },
      ],
      virtualSize: 180,
      parent: { fee: 300n, virtualSize: 300 },
      change: 1,
    }
    const plan = buildSpeedUp(options(replaced, 20, [payment]))

    expect(plan.outputs[0]).toEqual({
      address: keys.ordinals.address,
      value: 10_000n,
      kind: 'recipient',
    })
    expect(plan.placements).toEqual([
      {
        outpoint: outpointOf(incoming),
        sats: [{ outputIndex: 0, offset: 0n, start: 0n, length: 10_000n }],
      },
    ])
  })

  it('refuses to move SATS of a protected coin that paid the fee, which a cancel returns whole', () => {
    const locked = walletUtxo(14, keys.receive, 50_000n)
    const replaced = { ...bitcoinSend(19_718n), inputs: [locked] }
    const lockedContext = { lockedOutpoints: new Set([outpointOf(locked)]) }
    const bump = { ...options(replaced, 10, [plainCoin]), context: lockedContext }

    expect(() => buildSpeedUp(bump)).toThrow(speedUpMovesMessage)
    expect(buildCancel({ ...bump, ordinalsAddress: keys.ordinals.address }).outputs[0]).toEqual({
      address: keys.ordinals.address,
      value: 50_000n,
      kind: 'recipient',
    })
    // What tells a send only a cancel can replace from one a faster fee can.
    expect(feeTookAssetSats(replaced, lockedContext)).toBe(true)
    expect(feeTookAssetSats(replaced, context)).toBe(false)
  })
})

describe('buildCancel', () => {
  it('returns each coin that may carry assets whole to the ordinals address, in the order spent', () => {
    const unindexed = walletUtxo(9, keys.receive, 546n, { indexed: false })
    const replaced: ReplacedSend = {
      inputs: [inscribed, payment, unindexed],
      outputs: [
        { address: external.taproot, value: 10_000n },
        { address: external.segwit, value: 546n },
        { address: keys.change.address, value: 49_400n },
      ],
      virtualSize: 300,
      parent: null,
      change: 2,
    }
    const plan = buildCancel({ ...options(replaced, 6), ordinalsAddress: keys.ordinals.address })

    expect(plan.inputs.map(outpointOf)).toEqual([inscribed, unindexed, payment].map(outpointOf))
    expect(plan.outputs).toEqual([
      { address: keys.ordinals.address, value: 10_000n, kind: 'inscription' },
      { address: keys.ordinals.address, value: 546n, kind: 'recipient' },
      { address: keys.change.address, value: 50_000n - plan.fee, kind: 'change' },
    ])
    expect(plan.placements.map(({ sats }) => sats[0]?.outputIndex)).toEqual([0, 1])
    expect(outbids(paid(plan), paidBy(replaced))).toBe(true)
  })

  it('refuses a coin too small to go back to the ordinals address alone', () => {
    const small = walletUtxo(15, keys.receive, 300n, { indexed: false })
    const replaced = { ...bitcoinSend(19_718n), inputs: [small, payment] }

    expect(() =>
      buildCancel({ ...options(replaced, 4), ordinalsAddress: keys.ordinals.address }),
    ).toThrow(cancelDustMessage)
  })

  it('pays plain bitcoin back to fresh change', () => {
    const replaced = bitcoinSend(19_718n)
    const plan = buildCancel({ ...options(replaced, 4), ordinalsAddress: keys.ordinals.address })

    expect(plan.outputs).toEqual([
      { address: keys.change.address, value: 50_000n - plan.fee, kind: 'change' },
    ])
  })
})

describe('buildChild', () => {
  const parent = { fee: 300n, virtualSize: 300 } // 1 sat/vB
  const incoming = walletUtxo(10, keys.ordinals, 10_000n, { confirmations: 0, indexed: false })

  function child(coin: WalletUtxo, feeRate = 10, returnAddress = coin.address) {
    return buildChild({
      coin,
      parent,
      returnAddress,
      candidates: [...notPlain, plainCoin],
      feeRate,
      changeAddress: keys.secondChange.address,
      context,
      network,
    })
  }

  it('returns the coin whole, with plain coins paying for both', () => {
    const plan = child(incoming)

    expect(plan.inputs.map(outpointOf)).toEqual([outpointOf(incoming), outpointOf(plainCoin)])
    expect(plan.outputs).toEqual([
      { address: keys.ordinals.address, value: 10_000n, kind: 'recipient' },
      { address: keys.secondChange.address, value: 40_000n - plan.fee, kind: 'change' },
    ])
    expect(plan.fee).toBe(10n * BigInt(parent.virtualSize + plan.virtualSize) - parent.fee)
  })

  it('never merges a payment coin with other bitcoin, and pays it to the address given', () => {
    const received = walletUtxo(11, keys.receive, 20_000n, { confirmations: 0, indexed: false })
    const plan = child(received, 10, keys.change.address)

    expect(plan.outputs).toEqual([
      { address: keys.change.address, value: 20_000n, kind: 'recipient' },
      { address: keys.secondChange.address, value: 40_000n - plan.fee, kind: 'change' },
    ])
    expect(plan.placements[0]?.sats).toEqual([
      { outputIndex: 0, offset: 0n, start: 0n, length: 20_000n },
    ])
  })

  it('refuses a rate the stuck transaction already pays, compared in SATS', () => {
    const atItsRate = {
      coin: incoming,
      parent: { fee: 110n, virtualSize: 100 },
      returnAddress: incoming.address,
      candidates: [plainCoin],
      feeRate: 1.1,
      changeAddress: keys.change.address,
      context,
      network,
    }

    expect(() => buildChild(atItsRate)).toThrow(childRateMessage)
  })

  it('refuses a rate the stuck transaction already pays', () => {
    expect(() => child(incoming, 1)).toThrow(childRateMessage)
  })
})

describe('buildConsolidation', () => {
  function consolidate(coins: WalletUtxo[], feeRate = 2) {
    return buildConsolidation({
      coins,
      feeRate,
      changeAddress: keys.change.address,
      context,
      network,
    })
  }

  it('combines plain coins into one at fresh change', () => {
    const plan = consolidate([payment, plainCoin])

    expect(plan.outputs).toEqual([
      { address: keys.change.address, value: 90_000n - plan.fee, kind: 'change' },
    ])
  })

  it('refuses fewer than two coins, coins that are not plain, and dust', () => {
    expect(() => consolidate([payment])).toThrow(consolidationSizeMessage)

    for (const coin of notPlain) {
      expect(() => consolidate([payment, coin])).toThrow(consolidationCoinMessage)
    }

    const small = [walletUtxo(12, keys.receive, 400n), walletUtxo(13, keys.receive, 400n)]

    expect(() => consolidate(small, 5)).toThrow(consolidationDustMessage)
  })
})
