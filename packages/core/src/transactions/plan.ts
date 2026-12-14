import { base64 } from '@scure/base'
import { parseAddress } from '../addresses/parse'
import { type BitcoinNetwork, networks } from '../networks'
import { isProtected } from '../utxos/protection'
import { outpointOf, type WalletUtxo } from '../utxos/types'
import { sumValues } from './amounts'
import { assertPlacements, type Placement } from './placements'
import { createUnsignedTransaction, needsPreviousTransaction } from './psbt'
import { AssetAtRiskError, type AssetRisk, findAssetRisks, type SatFlowInput } from './sat-flow'

export type PlannedOutput = {
  address: string
  value: bigint
  kind: 'recipient' | 'inscription' | 'change'
}

export type TransactionPlan = {
  network: BitcoinNetwork['name']
  inputs: WalletUtxo[]
  outputs: PlannedOutput[]
  fee: bigint
  feeRate: number
  virtualSize: number
  warnings: AssetRisk[]
  placements: Placement[] // a fee bump's: where each coin that may carry assets lands
  psbtBase64: string
  // Software signing keeps one stripped parent per distinct non-Taproot txid, in input order.
  fundingBase64?: string[]
}

export type PlanDraft = {
  inputs: WalletUtxo[]
  outputs: PlannedOutput[]
  feeRate: number
  virtualSize: number
  network: BitcoinNetwork
  placements?: Placement[]
}

const noLocks: ReadonlySet<string> = new Set()

export function buildPlan(draft: PlanDraft): {
  plan: TransactionPlan
  transaction: ReturnType<typeof createUnsignedTransaction>
} {
  const fee = sumValues(draft.inputs) - sumValues(draft.outputs)

  if (fee < 0n) throw new Error('Outputs exceed inputs')

  const placements = draft.placements ?? []

  // Placements are the stricter rule, so a bump that breaks one hears it first and can add a coin.
  assertPlanPlacements(draft.inputs, draft.outputs, placements)

  const warnings = assertSatFlow(draft.inputs, draft.outputs)
  const transaction = createUnsignedTransaction(draft.inputs, draft.outputs, draft.network)

  return {
    transaction,
    plan: {
      network: draft.network.name,
      inputs: draft.inputs,
      outputs: draft.outputs,
      fee,
      feeRate: draft.feeRate,
      virtualSize: draft.virtualSize,
      warnings,
      placements,
      psbtBase64: base64.encode(transaction.toPSBT(0)),
    },
  }
}

export function createPlan(draft: PlanDraft): TransactionPlan {
  return buildPlan(draft).plan
}

export function assertPlanPlacements(
  inputs: readonly WalletUtxo[],
  outputs: readonly PlannedOutput[],
  placements: readonly Placement[],
): void {
  assertPlacements(
    inputs.map((utxo) => ({ outpoint: outpointOf(utxo), value: utxo.value })),
    outputs,
    placements,
  )
}

export function attachPreviousTransactions(
  plan: TransactionPlan,
  previousTransactions: ReadonlyMap<string, string>,
): TransactionPlan {
  const inputs = addPreviousTransactions(plan.inputs, previousTransactions)

  if (inputs.every((input, index) => input === plan.inputs[index])) return plan

  return createPlan({
    inputs,
    outputs: plan.outputs,
    feeRate: plan.feeRate,
    virtualSize: plan.virtualSize,
    network: networks[plan.network],
    placements: plan.placements,
  })
}

export function addPreviousTransactions(
  utxos: readonly WalletUtxo[],
  previousTransactions: ReadonlyMap<string, string>,
): WalletUtxo[] {
  return utxos.map((utxo) => {
    const previousTransactionHex = previousTransactions.get(utxo.txid)

    if (!needsPreviousTransaction(utxo) || utxo.previousTransactionHex) return utxo
    if (!previousTransactionHex) return utxo

    return { ...utxo, previousTransactionHex }
  })
}

export function changeOutputs(
  change: bigint,
  changeAddress: string,
  network: BitcoinNetwork,
): PlannedOutput[] {
  if (change === 0n) return []

  return [{ address: parseAddress(changeAddress, network).address, value: change, kind: 'change' }]
}

// Throws on blocking risks and returns the rest as warnings. Builders never see the user's
// locks, since they only get coins the gate let through; coins picked by hand are checked again
// with them.
export function assertSatFlow(
  inputs: WalletUtxo[],
  outputs: PlannedOutput[],
  lockedOutpoints: ReadonlySet<string> = noLocks,
): AssetRisk[] {
  const risks = findAssetRisks(
    inputs.map((utxo, inputIndex) => satFlowInput(utxo, inputIndex, outputs, lockedOutpoints)),
    outputs,
  )

  if (risks.some((risk) => risk.severity === 'block')) throw new AssetAtRiskError(risks)

  return risks
}

// An inscription output carries the SATS of the input at the same index.
function satFlowInput(
  utxo: WalletUtxo,
  inputIndex: number,
  outputs: PlannedOutput[],
  lockedOutpoints: ReadonlySet<string>,
): SatFlowInput {
  const input = {
    outpoint: outpointOf(utxo),
    value: utxo.value,
    inscriptions: utxo.inscriptions,
    protected: isProtected(utxo, { lockedOutpoints }),
  }

  if (outputs[inputIndex]?.kind !== 'inscription') return input

  return { ...input, intendedOutputIndex: inputIndex }
}
