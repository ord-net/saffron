import { hex } from '@scure/base'
import { Transaction } from '@scure/btc-signer'
import { parseAddress } from '../addresses/parse'
import { addressOfScript } from '../addresses/script-address'
import type { BitcoinNetwork } from '../networks'
import {
  carriesInscriptions,
  inscriptionSendMessages,
  inscriptionSendProblem,
  type SpendContext,
  type SpendProblem,
  spendProblem,
} from '../utxos/protection'
import {
  coinLookup,
  outpointOf,
  type ScriptPath,
  type WalletCoins,
  type WalletUtxo,
} from '../utxos/types'
import { sumValues } from './amounts'
import { buildPlan, type PlannedOutput, type TransactionPlan } from './plan'
import {
  estimateVirtualSize,
  isValidFeeRate,
  maximumStandardVirtualSize,
  oversizedMessage,
} from './size'

// Where an address sits in the wallet, as far as the reader has derived it. The index counts
// along its lane: ordinals i, payment receive i, change i.
export type OwnAddress = { role: 'ordinals' | 'receive' | 'change'; index: number; used: boolean }

export type OwnReceiveOutput = { output: number; role: 'ordinals' | 'receive'; index: number }

export type TransactionCheck = {
  transactionHex: string // unsigned
  coins: WalletCoins // the wallet's unspent coins, as the reader read them
  path: ScriptPath
  context: SpendContext
  network: BitcoinNetwork
  ownAddress: (address: string) => OwnAddress | null
}

export type CheckedTransaction = {
  txid: string
  plan: TransactionPlan
  changeIndex: number | null
  ownReceiveOutputs: OwnReceiveOutput[] // outputs paying this wallet back, outside change
}

const problemReasons: Record<Exclude<SpendProblem, 'below-fee'>, string> = {
  protected:
    'is protected: it carries an inscription, sits at the protected (ordinals) address, or is locked',
  dust: 'is dust',
  timelocked: 'is still timelocked on this spend path',
  pending: "isn't confirmed and indexed by ord yet",
}

// The check a cosigned transaction passes before anyone signs it or calls it valid: the portal
// runs it on every proposal, and Saffron before its approval window. It rebuilds the plan from
// the reader's own coins, so the transaction must be exactly what this wallet would build.
export function planFromTransaction(check: TransactionCheck): CheckedTransaction {
  const transaction = readTransaction(check.transactionHex)
  const inputs = walletInputs(transaction, check)
  const outputs = labelledOutputs(transaction, inputs, check)
  const virtualSize = estimateVirtualSize({
    inputs: inputs.map((input) => input.spend),
    outputTypes: outputs.planned.map(
      (output) => parseAddress(output.address, check.network).outputType,
    ),
  })

  if (virtualSize > maximumStandardVirtualSize) throw new Error(oversizedMessage(virtualSize))

  const fee = sumValues(inputs) - sumValues(outputs.planned)

  if (fee <= 0n) throw new Error('The outputs spend everything the inputs hold, or more')

  const feeRate = Number(fee) / virtualSize

  if (!isValidFeeRate(feeRate)) {
    throw new Error(`The fee rate, ${feeRate.toFixed(2)} sat/vB, is outside what Saffron allows`)
  }

  for (const [position, coin] of inputs.entries()) {
    if (position === 0 && outputs.inscriptionShape) {
      const problem = inscriptionSendProblem(coin, check.context)

      if (problem) throw new Error(inscriptionSendMessages[problem])

      continue
    }

    const problem = spendProblem(coin, check.context, feeRate)

    // One worth less than its fee at this rate is only a poor pick, which coin selection leaves
    // out; a replacement spends every coin of the one it replaces, whatever the rate.
    if (problem && problem !== 'below-fee') {
      throw new Error(`Input ${position} ${problemReasons[problem]}`)
    }
  }

  const { plan, transaction: built } = buildPlan({
    inputs,
    outputs: outputs.planned,
    feeRate,
    virtualSize,
    network: check.network,
  })
  const txid = transaction.id

  if (built.id !== txid) {
    throw new Error("This isn't the transaction this wallet's coins and spend path build")
  }

  return {
    txid,
    plan,
    changeIndex: outputs.changeIndex,
    ownReceiveOutputs: outputs.ownReceiveOutputs,
  }
}

// What a transaction pays, for one that no longer needs checking.
export function transactionOutputs(
  transactionHex: string,
  network: BitcoinNetwork,
): { address: string; value: bigint }[] {
  const transaction = readTransaction(transactionHex)

  return range(transaction.outputsLength).map((position) => {
    const output = transaction.getOutput(position)

    return { address: addressOf(output.script, position, network), value: output.amount ?? 0n }
  })
}

function readTransaction(transactionHex: string): Transaction {
  try {
    return Transaction.fromRaw(hex.decode(transactionHex))
  } catch {
    throw new Error("This transaction can't be read")
  }
}

function walletInputs(transaction: Transaction, check: TransactionCheck): WalletUtxo[] {
  const coinAt = coinLookup(check.coins)
  const inputs = range(transaction.inputsLength).map((position) => {
    const input = transaction.getInput(position)
    const coin =
      input.txid && input.index !== undefined
        ? coinAt(`${hex.encode(input.txid)}:${input.index}`)
        : undefined

    if (coin?.spend.kind !== 'script')
      throw new Error(`Input ${position} isn't a coin of this wallet`)

    return { ...coin, spend: { ...coin.spend, path: check.path } }
  })

  if (new Set(inputs.map(outpointOf)).size !== inputs.length) {
    throw new Error('The transaction spends a coin twice')
  }

  return inputs
}

// Input 0 carries inscriptions and output 0 takes exactly its value: an inscription send.
function labelledOutputs(transaction: Transaction, inputs: WalletUtxo[], check: TransactionCheck) {
  const [first] = inputs
  const inscriptionShape =
    first !== undefined &&
    carriesInscriptions(first) &&
    transaction.outputsLength > 0 &&
    transaction.getOutput(0).amount === first.value
  const ownReceiveOutputs: OwnReceiveOutput[] = []
  let changeIndex: number | null = null

  const planned = range(transaction.outputsLength).map((position): PlannedOutput => {
    const output = transaction.getOutput(position)
    const address = addressOf(output.script, position, check.network)
    const value = output.amount ?? 0n
    const own = check.ownAddress(address)

    if (own?.role === 'change') {
      if (position === 0 && inscriptionShape) {
        throw new Error('Output 0 sends the inscription to a change address')
      }
      if (own.used) throw new Error(`Output ${position} pays a change address this wallet used`)
      if (changeIndex !== null) throw new Error('Only one output can return change')

      changeIndex = own.index

      return { address, value, kind: 'change' }
    }

    if (own) ownReceiveOutputs.push({ output: position, role: own.role, index: own.index })

    return {
      address,
      value,
      kind: position === 0 && inscriptionShape ? 'inscription' : 'recipient',
    }
  })

  return { planned, inscriptionShape, changeIndex, ownReceiveOutputs }
}

function addressOf(
  script: Uint8Array | undefined,
  position: number,
  network: BitcoinNetwork,
): string {
  const address = script ? addressOfScript(script, network) : null

  if (!address) throw new Error(`Output ${position} doesn't pay an address`)

  return address
}

function range(length: number): number[] {
  return Array.from({ length }, (_, index) => index)
}
