import { parseAddress } from '../addresses/parse'
import type { BitcoinNetwork } from '../networks'
import { outpointOf, uniqueByOutpoint, type WalletUtxo } from '../utxos/types'
import { dustLimitFor, sumValues } from './amounts'
import {
  feeForVirtualSize,
  inputWeight,
  isWitnessless,
  outputWeights,
  virtualSizeOf,
  weightFromTotals,
} from './size'

export class InsufficientFundsError extends Error {
  override name = 'InsufficientFundsError'
  readonly required: bigint
  readonly available: bigint

  constructor(required: bigint, available: bigint) {
    super(`Insufficient funds: ${required} SATS required, ${available} SATS available`)
    this.required = required
    this.available = available
  }
}

export type CoinSelectionOptions = {
  requiredInputs: WalletUtxo[]
  candidates: WalletUtxo[]
  outputs: { address: string; value: bigint }[]
  feeRate: number
  // The fee for a transaction of this size, when a rate alone doesn't say it, as for a replacement.
  feeFor?: (virtualSize: number) => bigint
  // When change must keep particular SATS, add the next coin or refuse if none is left.
  changeProblem?: (change: bigint) => string | null
  changeAddress: string
  network: BitcoinNetwork
}

export type CoinSelection = {
  inputs: WalletUtxo[]
  fee: bigint
  change: bigint
  virtualSize: number
}

type SelectionTarget = {
  amount: bigint
  outputCount: number
  outputsWeight: number
  changeWeight: number
  changeDust: bigint
  feeFor: (virtualSize: number) => bigint
}

export function selectCoins(options: CoinSelectionOptions): CoinSelection {
  let outputsWeight = 0

  for (const output of options.outputs) {
    outputsWeight += outputWeights[parseAddress(output.address, options.network).outputType]
  }

  const changeType = parseAddress(options.changeAddress, options.network).outputType
  const target: SelectionTarget = {
    amount: sumValues(options.outputs),
    outputCount: options.outputs.length,
    outputsWeight,
    changeWeight: outputWeights[changeType],
    changeDust: dustLimitFor(changeType),
    feeFor: options.feeFor ?? ((virtualSize) => feeForVirtualSize(virtualSize, options.feeRate)),
  }
  const pool = fundingPool(options.requiredInputs, options.candidates)
  let total = 0n
  let inputCount = 0
  let witnesslessCount = 0
  let inputsWeight = 0

  const add = (utxo: WalletUtxo) => {
    total += utxo.value
    inputCount += 1
    if (isWitnessless(utxo.spend)) witnesslessCount += 1
    inputsWeight += inputWeight(utxo.spend)
  }

  for (const utxo of options.requiredInputs) add(utxo)

  let lastFee = 0n

  for (let candidateCount = 0; candidateCount <= pool.length; candidateCount += 1) {
    if (candidateCount > 0) add(pool[candidateCount - 1] as WalletUtxo)

    const withoutChangeSize = virtualSizeOf(
      weightFromTotals(
        inputCount,
        witnesslessCount,
        inputsWeight,
        target.outputCount,
        target.outputsWeight,
      ),
    )

    lastFee = target.feeFor(withoutChangeSize)

    if (total < target.amount + lastFee) continue

    const withChangeSize = virtualSizeOf(
      weightFromTotals(
        inputCount,
        witnesslessCount,
        inputsWeight,
        target.outputCount + 1,
        target.outputsWeight + target.changeWeight,
      ),
    )
    const remaining = total - target.amount - target.feeFor(withChangeSize)
    const change = remaining >= target.changeDust ? remaining : 0n
    const problem = options.changeProblem?.(change)

    if (problem) {
      if (candidateCount === pool.length) throw new Error(problem)
      continue
    }

    return {
      inputs: [...options.requiredInputs, ...pool.slice(0, candidateCount)],
      fee: total - target.amount - change,
      change,
      virtualSize: change > 0n ? withChangeSize : withoutChangeSize,
    }
  }

  throw new InsufficientFundsError(target.amount + lastFee, total)
}

function fundingPool(requiredInputs: WalletUtxo[], candidates: WalletUtxo[]): WalletUtxo[] {
  const required = new Set(requiredInputs.map(outpointOf))
  const eligible = candidates.filter((utxo) => !required.has(outpointOf(utxo)))

  return uniqueByOutpoint(eligible.sort(largestFirst))
}

function largestFirst(first: WalletUtxo, second: WalletUtxo): number {
  if (first.value !== second.value) return first.value > second.value ? -1 : 1

  const firstOutpoint = outpointOf(first)
  const secondOutpoint = outpointOf(second)

  if (firstOutpoint === secondOutpoint) return 0

  return firstOutpoint < secondOutpoint ? -1 : 1
}
