import { parseAddress } from '../addresses/parse'
import type { BitcoinNetwork } from '../networks'
import {
  carriesInscriptions,
  isPlainCoin,
  mayCarryAssets,
  type ProtectionContext,
} from '../utxos/protection'
import { outpointOf, type WalletUtxo } from '../utxos/types'
import { dustLimitFor, sumValues } from './amounts'
import {
  type CoinSelection,
  type CoinSelectionOptions,
  InsufficientFundsError,
  selectCoins,
} from './coin-selection'
import { MisplacedSatsError, type Placement, placementsOf, wholePlacement } from './placements'
import { changeOutputs, createPlan, type PlannedOutput, type TransactionPlan } from './plan'
import { childFee, type PaidFee, replacementFee } from './replacement'
import { feeForVirtualSize } from './size'

// A send of the wallet's own in the mempool: its coins in order, its outputs, its size, and the
// unconfirmed parent it spends, if any, which its replacement must keep paying for.
export type ReplacedSend = {
  inputs: WalletUtxo[]
  outputs: { address: string; value: bigint }[]
  virtualSize: number
  parent: PaidFee | null
  change: number | null // the output that pays the wallet's change, which a bump may shrink
}

type BumpOptions = {
  candidates: WalletUtxo[] // coins that may pay the extra fee; only plain ones do
  feeRate: number
  changeAddress: string
  context: ProtectionContext
  network: BitcoinNetwork
}

export type ReplacementOptions = BumpOptions & { replaced: ReplacedSend }

export type CancelOptions = ReplacementOptions & { ordinalsAddress: string }

export type ChildOptions = BumpOptions & {
  coin: WalletUtxo // the wallet's output of the stuck transaction
  parent: PaidFee
  returnAddress: string // where the coin goes back whole
}

export type ConsolidationOptions = Omit<BumpOptions, 'candidates'> & { coins: WalletUtxo[] }

export const changeNotLastMessage =
  "This send's change isn't its last output, so Saffron can't bump it."
export const bumpWarningMessage = 'This bump would put an inscription at risk.'
export const nothingBackMessage = 'This bump would spend everything the send holds on fees.'
export const cancelDustMessage =
  'A coin this send spends is too small to go back to the protected address on its own.'
export const speedUpMovesMessage =
  'Speeding this up would move SATS of a coin it spends that is protected, or that may carry inscriptions. Cancel it instead, which returns that coin whole and pays its fee from other plain bitcoin.'
export const childRateMessage = 'Pick a fee rate above what the stuck transaction pays.'
export const childChangeMessage =
  "This transaction pays this wallet only at a change address, which only the wallet's own sends should pay. Bump it where it was built."
export const consolidationSizeMessage =
  'Combining needs at least two plain coins that can be spent at this fee rate.'
export const consolidationCoinMessage = 'Only plain bitcoin can be combined.'
export const consolidationDustMessage =
  'Once the fee is paid, these coins would leave too little to keep. Pick a lower fee rate.'

// What a send of the wallet's own paid, from the values of its coins, which its signatures commit
// to, rather than from a server's figure.
export function paidBy(send: Pick<ReplacedSend, 'inputs' | 'outputs' | 'virtualSize'>): PaidFee {
  return { fee: sumValues(send.inputs) - sumValues(send.outputs), virtualSize: send.virtualSize }
}

// The same send at a higher fee: the same coins in the same order and the same outputs, but for
// change, which pays the extra first, then plain coins added after the others.
export function buildSpeedUp(options: ReplacementOptions): TransactionPlan {
  const { replaced } = options

  if (replaced.change !== null && replaced.change !== replaced.outputs.length - 1) {
    throw new Error(changeNotLastMessage)
  }

  const kept = labelled(
    replaced.inputs,
    replaced.outputs.filter((_, position) => position !== replaced.change),
  )

  try {
    const placements = assetPlacements(replaced, options.context)
    return replacementPlan(options, replaced.inputs, kept, placements)
  } catch (error) {
    if (error instanceof MisplacedSatsError) throw new Error(speedUpMovesMessage)

    throw error
  }
}

// Whether a send's fee took SATS of a coin that may carry assets. No faster fee keeps them where
// they are, so only a cancel, which returns that coin whole, replaces such a send.
export function feeTookAssetSats(
  send: Pick<ReplacedSend, 'inputs' | 'outputs'>,
  context: ProtectionContext,
): boolean {
  try {
    assetPlacements(send, context)
  } catch (error) {
    if (error instanceof MisplacedSatsError) return true

    throw error
  }

  return false
}

function assetPlacements(
  send: Pick<ReplacedSend, 'inputs' | 'outputs'>,
  context: ProtectionContext,
): Placement[] {
  return placementsOf(
    flowInputs(send.inputs),
    send.outputs,
    new Set(assetCoins(send.inputs, context).map(outpointOf)),
  )
}

// A replacement that pays the wallet back: each coin that may carry assets whole to the ordinals
// address, and the rest, less the fee, to fresh change.
export function buildCancel(options: CancelOptions): TransactionPlan {
  const assets = assetCoins(options.replaced.inputs, options.context)
  const returned = new Set(assets.map(outpointOf))
  const plain = options.replaced.inputs.filter((coin) => !returned.has(outpointOf(coin)))
  const dust = dustLimitFor(parseAddress(options.ordinalsAddress, options.network).outputType)

  if (assets.some((coin) => coin.value < dust)) throw new Error(cancelDustMessage)

  const outputs = assets.map((coin) => ({ address: options.ordinalsAddress, value: coin.value }))
  const placements = assets.map((coin, position) => wholePlacement(flowInput(coin), position))

  return replacementPlan(options, [...assets, ...plain], labelled(assets, outputs), placements)
}

// A child spending the wallet's output of a stuck transaction, so the two pay the rate together.
// Nobody knows an unconfirmed coin's assets yet, so it goes back whole as the first output, and
// plain coins pay the fee.
export function buildChild(options: ChildOptions): TransactionPlan {
  const { coin, parent, feeRate } = options

  if (!canPayForParent(coin)) throw new Error(childChangeMessage)
  if (feeForVirtualSize(parent.virtualSize, feeRate) <= parent.fee)
    throw new Error(childRateMessage)

  const selection = fundedSelection(options, {
    requiredInputs: [coin],
    outputs: [{ address: options.returnAddress, value: coin.value }],
    feeFor: (virtualSize) => childFee(parent, feeRate, virtualSize),
  })

  return checkedPlan({
    inputs: selection.inputs,
    outputs: [
      { address: options.returnAddress, value: coin.value, kind: kindFor(coin) },
      ...changeOutputs(selection.change, options.changeAddress, options.network),
    ],
    feeRate,
    virtualSize: selection.virtualSize,
    network: options.network,
    placements: [wholePlacement(flowInput(coin), 0)],
  })
}

// Only a send of the wallet's own pays its change, so a transaction that does is bumped where it
// was built.
export function canPayForParent(coin: Pick<WalletUtxo, 'role'>): boolean {
  return coin.role !== 'change'
}

// Plain coins combined into one at fresh change.
export function buildConsolidation(options: ConsolidationOptions): TransactionPlan {
  if (options.coins.length < 2) throw new Error(consolidationSizeMessage)
  if (!options.coins.every((coin) => isPlainCoin(coin, options.context))) {
    throw new Error(consolidationCoinMessage)
  }

  const selection = consolidationSelection(options)

  if (selection.change === 0n) throw new Error(consolidationDustMessage)

  return checkedPlan({
    inputs: selection.inputs,
    outputs: changeOutputs(selection.change, options.changeAddress, options.network),
    feeRate: options.feeRate,
    virtualSize: selection.virtualSize,
    network: options.network,
    placements: [],
  })
}

// The preceding outputs keep their sizes and new inputs join at the end. Change must
// reach the end of the last stretch of protected SATS that landed there.
function protectedChange(placements: Placement[], changeIndex: number): bigint {
  let minimumChange = 0n
  for (const { sats } of placements) {
    for (const { outputIndex, offset, length } of sats) {
      if (outputIndex === changeIndex && offset + length > minimumChange) {
        minimumChange = offset + length
      }
    }
  }

  return minimumChange
}

function replacementPlan(
  options: ReplacementOptions,
  inputs: WalletUtxo[],
  outputs: PlannedOutput[],
  placements: Placement[],
): TransactionPlan {
  const { replaced, feeRate } = options
  const paid = paidBy(replaced)
  const minimumChange = protectedChange(placements, outputs.length)
  const selection = fundedSelection(options, {
    requiredInputs: inputs,
    outputs,
    feeFor: (virtualSize) => replacementFee(paid, feeRate, virtualSize, replaced.parent),
    changeProblem(change) {
      if (outputs.length === 0 && change === 0n) throw new Error(nothingBackMessage)
      return change < minimumChange ? speedUpMovesMessage : null
    },
  })
  const planned = [
    ...outputs,
    ...changeOutputs(selection.change, options.changeAddress, options.network),
  ]

  return checkedPlan({
    inputs: selection.inputs,
    outputs: planned,
    feeRate,
    virtualSize: selection.virtualSize,
    network: options.network,
    placements,
  })
}

function fundedSelection(
  options: BumpOptions,
  target: Pick<CoinSelectionOptions, 'requiredInputs' | 'outputs' | 'feeFor' | 'changeProblem'>,
): CoinSelection {
  try {
    return selectCoins({
      ...target,
      candidates: options.candidates.filter((coin) => isPlainCoin(coin, options.context)),
      feeRate: options.feeRate,
      changeAddress: options.changeAddress,
      network: options.network,
    })
  } catch (error) {
    if (!(error instanceof InsufficientFundsError)) throw error

    throw new Error(
      `Not enough plain bitcoin to pay this fee: ${error.required - error.available} SATS more needed.`,
    )
  }
}

function consolidationSelection(options: ConsolidationOptions): CoinSelection {
  try {
    return selectCoins({
      requiredInputs: options.coins,
      candidates: [],
      outputs: [],
      feeRate: options.feeRate,
      changeAddress: options.changeAddress,
      network: options.network,
    })
  } catch (error) {
    if (error instanceof InsufficientFundsError) throw new Error(consolidationDustMessage)

    throw error
  }
}

function checkedPlan(draft: Parameters<typeof createPlan>[0]): TransactionPlan {
  const plan = createPlan(draft)

  if (plan.warnings.length > 0) throw new Error(bumpWarningMessage)

  return plan
}

function assetCoins(coins: readonly WalletUtxo[], context: ProtectionContext): WalletUtxo[] {
  return coins.filter((coin) => mayCarryAssets(coin, context))
}

// An output that takes a coin carrying inscriptions whole, at the coin's own position, is that
// inscription's.
function labelled(
  inputs: readonly WalletUtxo[],
  outputs: readonly { address: string; value: bigint }[],
): PlannedOutput[] {
  return outputs.map((output, position) => {
    const coin = inputs[position]
    const carried =
      coin !== undefined &&
      coin.value === output.value &&
      sumValues(inputs.slice(0, position)) === sumValues(outputs.slice(0, position))

    return { ...output, kind: carried ? kindFor(coin) : 'recipient' }
  })
}

function kindFor(coin: WalletUtxo): PlannedOutput['kind'] {
  return carriesInscriptions(coin) ? 'inscription' : 'recipient'
}

function flowInputs(coins: readonly WalletUtxo[]): { outpoint: string; value: bigint }[] {
  return coins.map(flowInput)
}

function flowInput(coin: WalletUtxo): { outpoint: string; value: bigint } {
  return { outpoint: outpointOf(coin), value: coin.value }
}
