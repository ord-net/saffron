import { base64, hex } from '@scure/base'
import { p2wpkh, Transaction } from '@scure/btc-signer'
import { RawOldTx, RawTx } from '@scure/btc-signer/script.js'
import { getPrevOut } from '@scure/btc-signer/transaction.js'
import { equalBytes } from '@scure/btc-signer/utils.js'
import { parseAddress } from '../addresses/parse'
import { scriptOutput } from '../addresses/script-output'
import { toXOnlyPublicKey } from '../addresses/taproot'
import type { BitcoinNetwork } from '../networks'
import { outpointOf, requiredScriptPath, type WalletUtxo } from '../utxos/types'
import { readRawTransaction } from './transaction-id'

export const replaceableSequence = 0xfffffffd
export const transactionVersion = 2

type TransactionOutputDraft = { address: string; value: bigint }
type InputUpdate = Parameters<Transaction['addInput']>[0]

export type InputUpdateCache = {
  scriptsByKey: Map<string, { publicKey: Uint8Array; script: Uint8Array; scriptHex: string }>
  strippedByTxid: Map<string, { rawHex: string; stripped: Uint8Array }>
}

export function createInputUpdateCache(): InputUpdateCache {
  return { scriptsByKey: new Map(), strippedByTxid: new Map() }
}

export function createUnsignedTransaction(
  inputs: readonly WalletUtxo[],
  outputs: readonly TransactionOutputDraft[],
  network: BitcoinNetwork,
): Transaction {
  const transaction = new Transaction({
    version: transactionVersion,
    lockTime: lockTimeOf(inputs),
  })
  const cache = createInputUpdateCache()

  for (const utxo of inputs) transaction.addInput(inputUpdate(utxo, network, cache))

  for (const output of outputs) {
    const script = parseAddress(output.address, network).scriptPubKey

    transaction.addOutput({ script, amount: output.value })
  }

  assertTransactionMatches(transaction, inputs, outputs, network)

  return transaction
}

export function assertTransactionMatches(
  transaction: Transaction,
  inputs: readonly WalletUtxo[],
  outputs: readonly TransactionOutputDraft[],
  network: BitcoinNetwork,
): void {
  if (transaction.inputsLength !== inputs.length) throw new Error('Input count does not match')
  if (transaction.outputsLength !== outputs.length) throw new Error('Output count does not match')
  if (transaction.version !== transactionVersion) throw new Error('Version does not match')
  if (transaction.lockTime !== lockTimeOf(inputs)) throw new Error('Lock time does not match')

  for (const [inputIndex, utxo] of inputs.entries()) {
    const input = transaction.getInput(inputIndex)
    const previousOutput = getPrevOut(input)
    const matches =
      input.txid !== undefined &&
      hex.encode(input.txid) === utxo.txid &&
      input.index === utxo.vout &&
      input.sequence === sequenceOf(utxo) &&
      hex.encode(previousOutput.script) === utxo.scriptPubKey &&
      previousOutput.amount === utxo.value

    if (!matches) throw new Error(`Input ${inputIndex} does not match ${outpointOf(utxo)}`)
  }

  for (const [outputIndex, output] of outputs.entries()) {
    const actual = transaction.getOutput(outputIndex)
    const script = parseAddress(output.address, network).scriptPubKey
    const matches =
      actual.script !== undefined &&
      equalBytes(actual.script, script) &&
      actual.amount === output.value

    if (!matches) throw new Error(`Output ${outputIndex} does not match ${output.address}`)
  }
}

// A miniscript path sets its own sequence and lock time, so all of a send's inputs must agree.
function lockTimeOf(inputs: readonly WalletUtxo[]): number {
  const lockTimes = new Set(
    inputs.map(({ spend }) => (spend.kind === 'key' ? 0 : requiredScriptPath(spend).lockTime)),
  )

  if (lockTimes.size > 1) throw new Error('These coins need different lock times')

  return [...lockTimes][0] ?? 0
}

function sequenceOf({ spend }: WalletUtxo): number {
  return spend.kind === 'key' ? replaceableSequence : requiredScriptPath(spend).sequence
}

// The PSBT fields Saffron writes for one of its coins.
export function inputUpdate(
  utxo: WalletUtxo,
  network: BitcoinNetwork,
  cache?: InputUpdateCache,
): InputUpdate {
  const { spend } = utxo
  const nonWitnessUtxo = utxo.previousTransactionHex
    ? strippedPrevious(utxo.txid, utxo.previousTransactionHex, cache)
    : undefined
  const previous = nonWitnessUtxo ? { nonWitnessUtxo } : {}

  // The engine writes the script fields, from the wallet's descriptor, just before signing.
  if (spend.kind === 'script') {
    return {
      txid: utxo.txid,
      index: utxo.vout,
      sequence: sequenceOf(utxo),
      witnessUtxo: { script: hex.decode(utxo.scriptPubKey), amount: utxo.value },
      ...previous,
    }
  }

  const keyEntry = resolvedKeyScript(spend.publicKey, spend.scriptType, network, cache)

  if (keyEntry.scriptHex !== utxo.scriptPubKey) {
    throw new Error(`${outpointOf(utxo)} scriptPubKey does not match its public key`)
  }
  if (needsPreviousTransactionToBuild(utxo) && !utxo.previousTransactionHex) {
    throw new Error(`Spending p2pkh output ${outpointOf(utxo)} needs its previous transaction`)
  }

  const { publicKey, script } = keyEntry
  const outpoint = { txid: utxo.txid, index: utxo.vout, sequence: replaceableSequence }
  const witnessUtxo = { script, amount: utxo.value }

  switch (spend.scriptType) {
    case 'p2tr':
      return { ...outpoint, witnessUtxo, tapInternalKey: toXOnlyPublicKey(publicKey) }
    case 'p2wpkh':
      return { ...outpoint, witnessUtxo, ...previous }
    case 'p2sh-p2wpkh':
      return { ...outpoint, witnessUtxo, redeemScript: p2wpkh(publicKey).script, ...previous }
    case 'p2pkh':
      return { ...outpoint, ...previous }
  }
}

function strippedPrevious(
  txid: string,
  previousTransactionHex: string,
  cache?: InputUpdateCache,
): Uint8Array {
  const cached = cache?.strippedByTxid.get(txid)

  if (cached && cached.rawHex === previousTransactionHex) return cached.stripped

  const stripped = withoutWitnesses(hex.decode(previousTransactionHex))

  cache?.strippedByTxid.set(txid, { rawHex: previousTransactionHex, stripped })

  return stripped
}

function resolvedKeyScript(
  publicKeyHex: string,
  scriptType: Extract<WalletUtxo['spend'], { kind: 'key' }>['scriptType'],
  network: BitcoinNetwork,
  cache?: InputUpdateCache,
): { publicKey: Uint8Array; script: Uint8Array; scriptHex: string } {
  const cacheKey = `${scriptType}:${publicKeyHex}`
  const cached = cache?.scriptsByKey.get(cacheKey)

  if (cached) return cached

  const publicKey = hex.decode(publicKeyHex)
  const { script } = scriptOutput(publicKey, scriptType, network)
  const entry = { publicKey, script, scriptHex: hex.encode(script) }

  cache?.scriptsByKey.set(cacheKey, entry)

  return entry
}

// p2pkh inputs can't be put into a PSBT at all without their previous transaction.
export function needsPreviousTransactionToBuild(utxo: WalletUtxo): boolean {
  return utxo.spend.kind === 'key' && utxo.spend.scriptType === 'p2pkh'
}

// The amount check hashes a previous transaction without its witnesses, which can be far larger,
// such as an inscription's reveal, and a hardware signer reads the transaction on every pass.
function withoutWitnesses(transaction: Uint8Array): Uint8Array {
  return RawOldTx.encode(RawTx.decode(transaction))
}

export function stripTransactionWitnesses(transactionHex: string): string {
  return hex.encode(withoutWitnesses(hex.decode(transactionHex)))
}

// BIP143 signatures commit to the amount only of the input being signed, so a
// segwit v0 input needs its previous transaction too: otherwise a server that
// lies about amounts can combine signatures into a transaction with a hidden fee.
export function needsPreviousTransaction(utxo: WalletUtxo): boolean {
  const { spend } = utxo

  return spend.kind === 'key' ? spend.scriptType !== 'p2tr' : spend.outputType === 'p2wsh'
}

export type VerifiedPreviousOutput = { amount: bigint; scriptPubKey: string }

export function verifiedPreviousOutput(
  output: ReturnType<Transaction['getOutput']>,
): VerifiedPreviousOutput {
  return {
    amount: output.amount ?? 0n,
    scriptPubKey: hex.encode(output.script ?? new Uint8Array()),
  }
}

type PreviousTransactionInput = { inputIndex: number; utxo: WalletUtxo }

export function inputsByPreviousTransaction(inputs: readonly WalletUtxo[]) {
  const byTransaction = new Map<string, PreviousTransactionInput[]>()

  for (const [inputIndex, utxo] of inputs.entries()) {
    if (!needsPreviousTransaction(utxo)) continue

    const entry = { inputIndex, utxo }
    const group = byTransaction.get(utxo.txid)

    if (group) group.push(entry)
    else byTransaction.set(utxo.txid, [entry])
  }

  return byTransaction
}

// Check every claim against its funding output and keep only the outpoints the caller used.
export function checkPreviousTransaction(
  inputs: readonly PreviousTransactionInput[],
  parent: string | Transaction | undefined,
  verifiedOutputs?: ReadonlyMap<string, VerifiedPreviousOutput>,
): Map<string, VerifiedPreviousOutput> {
  const verified = new Map<string, VerifiedPreviousOutput>()
  let transaction: Transaction | undefined
  let parentId: string | undefined

  for (const { inputIndex, utxo } of inputs) {
    const point = outpointOf(utxo)
    let output = verified.get(point) ?? verifiedOutputs?.get(point)

    if (!output) {
      if (!parent) throw new Error(`Input ${inputIndex} (${point}) needs its previous transaction`)

      transaction ??= typeof parent === 'string' ? readRawTransaction(parent) : parent
      parentId ??= transaction.id
      if (parentId !== utxo.txid) {
        throw new Error(`The previous transaction of input ${inputIndex} isn't ${utxo.txid}`)
      }
      if (utxo.vout < transaction.outputsLength) {
        output = verifiedPreviousOutput(transaction.getOutput(utxo.vout))
        verified.set(point, output)
      }
    }

    if (output?.amount !== utxo.value || output.scriptPubKey !== utxo.scriptPubKey) {
      throw new Error(`Input ${inputIndex} (${point}) isn't what its previous transaction pays`)
    }
  }

  return verified
}

export function checkPreviousTransactions(
  inputs: readonly WalletUtxo[],
  previousTransactions: ReadonlyMap<string, string>,
  verifiedOutputs?: ReadonlyMap<string, VerifiedPreviousOutput>,
): Map<string, VerifiedPreviousOutput> {
  const verified = new Map<string, VerifiedPreviousOutput>()
  for (const [txid, group] of inputsByPreviousTransaction(inputs)) {
    const outputs = checkPreviousTransaction(group, previousTransactions.get(txid), verifiedOutputs)
    for (const [point, output] of outputs) verified.set(point, output)
  }
  return verified
}

// A software wallet can keep the parents beside its PSBT. Check the outputs before showing
// Review and keep them in the same first-use order the signer checks again.
export function checkedFundingBase64(
  inputs: readonly WalletUtxo[],
  previousTransactions: ReadonlyMap<string, string>,
): string[] {
  const funding: string[] = []
  for (const [txid, group] of inputsByPreviousTransaction(inputs)) {
    const raw = previousTransactions.get(txid)
    checkPreviousTransaction(group, raw)
    if (raw) funding.push(base64.encode(hex.decode(raw)))
  }
  return funding
}

export function assertPreviousTransactions(
  transaction: Transaction,
  inputs: readonly WalletUtxo[],
  fundingBase64?: readonly string[],
): void {
  if (fundingBase64) {
    let position = 0
    for (const group of inputsByPreviousTransaction(inputs).values()) {
      const parent = fundingBase64[position++]
      checkPreviousTransaction(group, parent && hex.encode(base64.decode(parent)))
    }
    return
  }

  for (const [inputIndex, utxo] of inputs.entries()) {
    if (!needsPreviousTransaction(utxo) || transaction.getInput(inputIndex).nonWitnessUtxo) continue

    throw new Error(`Input ${inputIndex} (${outpointOf(utxo)}) needs its previous transaction`)
  }
}
