import type { Transaction } from '@scure/btc-signer'
import type { OutputType } from '../addresses/parse'
import { requiredScriptPath, type ScriptType, type Spend } from '../utxos/types'

export type SizeEstimate = {
  inputs: readonly Spend[]
  outputTypes: readonly OutputType[]
}

// A transaction someone else built: each output sized from its script, which is exact, and each
// input Saffron can't size (null) as the least any input takes.
export type LeastSizeEstimate = {
  inputs: readonly (Spend | null)[]
  outputScripts: readonly Uint8Array[]
}

// The least an input takes: its outpoint, an empty script and its sequence, with no witness.
const bareInputWeight = 164

const keyInputWeights: Record<ScriptType, number> = {
  p2tr: 230,
  p2wpkh: 272,
  'p2sh-p2wpkh': 364,
  p2pkh: 592,
}

export const outputWeights: Record<OutputType, number> = {
  p2tr: 172,
  p2wpkh: 124,
  p2wsh: 172,
  p2sh: 128,
  p2pkh: 136,
}

// Bitcoin Core relays no transaction over 400,000 weight units (MAX_STANDARD_TX_WEIGHT).
export const maximumStandardVirtualSize = 100_000

export function oversizedMessage(virtualSize: number): string {
  return `At about ${virtualSize.toLocaleString('en-US')} vB, this transaction is larger than nodes relay`
}

export const minimumFeeRate = 0.001
export const maximumFeeRate = 5_000
export const highFeeMultiplier = 10
export const minimumHighFeeRate = 50
export const lowFeeShare = 0.5

export type FeeRateNotice = {
  tone: 'danger' | 'warning'
  message: string
}

export function highFeeWarning(
  feeRate: number,
  { estimated = true }: { estimated?: boolean } = {},
): string | null {
  if (feeRate <= maximumFeeRate) return null

  const rate = Math.ceil(feeRate).toLocaleString('en-US')
  const limit = maximumFeeRate.toLocaleString('en-US')

  return estimated
    ? `Estimated fee rate up to ${rate} sat/vB, above Saffron’s limit of ${limit} sat/vB for sending.`
    : `Fee rate of ${rate} sat/vB is above Saffron’s limit of ${limit} sat/vB for sending.`
}

// Compare a transaction's fee rate with live Esplora estimates when available (regtest placeholders
// mark estimated: false so local tests stay quiet).
export function relativeFeeWarning(
  feeRate: number,
  options: { slow: number; fast: number; estimated: boolean },
): FeeRateNotice | null {
  if (!options.estimated || !Number.isFinite(feeRate)) return null

  if (
    feeRate <= maximumFeeRate &&
    feeRate >= minimumHighFeeRate &&
    feeRate > options.fast * highFeeMultiplier
  ) {
    return {
      tone: 'danger',
      message: `Fee rate is more than ${highFeeMultiplier}× the fast estimate (${formatEstimateRate(options.fast)} sat/vB).`,
    }
  }

  if (feeRate < options.slow * lowFeeShare) {
    return {
      tone: 'warning',
      message: `Fee rate is well below the slow estimate (${formatEstimateRate(options.slow)} sat/vB) and may confirm slowly or fail to relay.`,
    }
  }

  return null
}

function formatEstimateRate(rate: number): string {
  return Number.isInteger(rate) ? rate.toLocaleString('en-US') : String(rate)
}

export function isValidFeeRate(feeRate: number): boolean {
  return feeRate >= minimumFeeRate && feeRate <= maximumFeeRate
}

const maximumFeeRateText = String(maximumFeeRate).replace(/\B(?=(\d{3})+(?!\d))/g, ',')

export const feeRateRange = `Enter a rate from ${minimumFeeRate} to ${maximumFeeRateText} sat/vB`

export const feesOutOfRangeMessage = `Esplora's fee estimates are past the highest rate Saffron allows, ${maximumFeeRateText} sat/vB.`

// Estimates come from a server, so each is checked as a rate a send may use before it's offered.
export function checkFeeOptions(options: { slow: number; normal: number; fast: number }): void {
  if (![options.slow, options.normal, options.fast].every(isValidFeeRate)) {
    throw new Error(feesOutOfRangeMessage)
  }
}

export function estimateVirtualSize({ inputs, outputTypes }: SizeEstimate): number {
  return virtualSizeOf(
    transactionWeight(
      inputs,
      outputTypes.map((type) => outputWeights[type]),
    ),
  )
}

export function leastVirtualSize({ inputs, outputScripts }: LeastSizeEstimate): number {
  return virtualSizeOf(
    transactionWeight(
      inputs,
      outputScripts.map((script) => (8 + compactSizeLength(script.length) + script.length) * 4),
    ),
  )
}

export function virtualSizeOf(weight: number): number {
  return Math.ceil(weight / 4)
}

// Bytes outside the witnesses count four times toward transaction weight.
export function rawTransactionVirtualSize(transaction: Transaction, byteLength: number): number {
  return virtualSizeOf(transaction.toBytes(true, false).length * 3 + byteLength)
}

export function feeForVirtualSize(virtualSize: number, feeRate: number): bigint {
  return divideRoundingUp(BigInt(virtualSize) * satsPerThousandVirtualBytes(feeRate), 1000n)
}

export function inputFee(spend: Spend, feeRate: number): bigint {
  const weight = BigInt(inputWeight(spend))

  return divideRoundingUp(weight * satsPerThousandVirtualBytes(feeRate), 4000n)
}

export function inputWeight(spend: Spend): number {
  return spend.kind === 'key'
    ? keyInputWeights[spend.scriptType]
    : requiredScriptPath(spend).inputWeight
}

export function weightFromTotals(
  inputCount: number,
  witnesslessInputCount: number,
  inputsWeight: number,
  outputCount: number,
  outputsWeight: number,
): number {
  const hasWitness = witnesslessInputCount < inputCount
  const baseBytes = 8 + compactSizeLength(inputCount) + compactSizeLength(outputCount)

  if (!hasWitness) return baseBytes * 4 + inputsWeight + outputsWeight

  // Marker and flag bytes, plus an empty witness stack for every input without a witness.
  return baseBytes * 4 + 2 + witnesslessInputCount + inputsWeight + outputsWeight
}

export function isWitnessless(spend: Spend | null): boolean {
  return spend === null || (spend.kind === 'key' && spend.scriptType === 'p2pkh')
}

function transactionWeight(
  inputs: readonly (Spend | null)[],
  outputWeights: readonly number[],
): number {
  const witnesslessInputCount = inputs.filter(isWitnessless).length
  const inputsWeight = sum(inputs.map((spend) => (spend ? inputWeight(spend) : bareInputWeight)))
  const outputsWeight = sum(outputWeights)

  return weightFromTotals(
    inputs.length,
    witnesslessInputCount,
    inputsWeight,
    outputWeights.length,
    outputsWeight,
  )
}

// Fee rates are applied at 0.001 sat/vB precision so fractional rates don't pick up float error.
function satsPerThousandVirtualBytes(feeRate: number): bigint {
  if (!isValidFeeRate(feeRate)) throw new RangeError(`Invalid fee rate: ${feeRate}`)

  return BigInt(Math.round(feeRate * 1000))
}

function compactSizeLength(count: number): number {
  if (count < 0xfd) return 1
  if (count <= 0xffff) return 3

  return 5
}

function divideRoundingUp(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator - 1n) / denominator
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0)
}
