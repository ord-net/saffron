import type { Transaction } from '@scure/btc-signer'
import { DEFAULT_SEQUENCE } from '@scure/btc-signer/transaction.js'
import { absoluteLockReached, type ChainTip } from '../utxos/protection'
import { absoluteLockOf, relativeLockOf } from '../utxos/timelocks'
import type { MarketTransfer } from './market-check'
import { replaceableSequence, transactionVersion } from './psbt'
import { highFeeWarning } from './size'

export function marketTransferWarnings(transfers: MarketTransfer[]): string[] {
  return transfers.flatMap((transfer, index) =>
    marketTransactionWarnings(transfer.transaction, `Transfer ${index + 1}`, transfer),
  )
}

export function transactionTimelockWarnings(
  transaction: Transaction,
  label: string,
  inputIndexes?: readonly number[],
  tip?: ChainTip,
): string[] {
  const warnings: string[] = []
  const version = transaction.version >>> 0
  let lowestSequence = DEFAULT_SEQUENCE
  let blocks = 0
  let seconds = 0
  const count = inputIndexes ? inputIndexes.length : transaction.inputsLength

  for (let position = 0; position < count; position += 1) {
    const index = inputIndexes ? (inputIndexes[position] as number) : position
    const sequence = transaction.getInput(index).sequence ?? DEFAULT_SEQUENCE
    lowestSequence = Math.min(lowestSequence, sequence)
    // BIP68 applies from version 2 and uses bit 31 to disable the input's relative lock.
    if (version < 2 || sequence >= 0x8000_0000) continue
    const age = relativeLockOf(sequence)
    if (age.kind === 'blocks') blocks = Math.max(blocks, age.blocks)
    else seconds = Math.max(seconds, age.seconds)
  }

  if (blocks) {
    warnings.push(`${label} requires an input to age ${blocks} blocks before confirmation.`)
  }
  if (seconds) {
    warnings.push(`${label} requires an input to age ${seconds} seconds before confirmation.`)
  }
  if (
    transaction.lockTime &&
    lowestSequence < DEFAULT_SEQUENCE &&
    (!tip || !absoluteLockReached(transaction.lockTime, tip))
  ) {
    const lock = absoluteLockOf(transaction.lockTime)
    const after =
      lock.kind === 'height'
        ? `block ${lock.height}`
        : `median time ${new Date(lock.time * 1000).toISOString()}`
    warnings.push(`${label} can confirm only after ${after}.`)
  }

  return warnings
}

export function marketTransactionWarnings(
  transaction: Transaction,
  label: string,
  totals?: { fee: bigint; size: number },
): string[] {
  const warnings: string[] = []
  if (totals) {
    const warning = highFeeWarning(Number(totals.fee) / totals.size)
    if (warning) warnings.push(`${label}. ${warning}`)
  }
  if (transaction.version !== transactionVersion) {
    warnings.push(`${label} uses transaction version ${transaction.version}.`)
  }

  let lowestSequence = DEFAULT_SEQUENCE
  for (let index = 0; index < transaction.inputsLength; index += 1) {
    const sequence = transaction.getInput(index).sequence ?? DEFAULT_SEQUENCE
    lowestSequence = Math.min(lowestSequence, sequence)
  }
  if (lowestSequence > replaceableSequence) {
    warnings.push(`${label} does not signal fee replacement.`)
  }

  warnings.push(...transactionTimelockWarnings(transaction, label))
  return warnings
}
