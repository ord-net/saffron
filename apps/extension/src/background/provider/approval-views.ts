import { backupFile, type WalletAnalysis } from '@saffron/miniscript'
import { spendConditionsOf } from '@saffron/ui'
import { portalOf } from '../../config/portal'
import type { ApprovalTransaction, ApprovalView } from '../../shared/approval-types'
import type { WalletNetwork } from '../../shared/wallet-types'
import { portalContactWarnings } from '../services/address-book'
import { chainClients } from '../services/chain-clients'
import type { CosignCheck } from '../services/cosigning'
import { readInscriptionNamer } from '../services/inscription-names'
import {
  type ImportSource,
  miniscriptKey,
  mnemonicWalletsByActive,
  newWalletProblem,
} from '../services/miniscript-wallets'
import { noSeedMessage, portalSees } from '../services/portal-signing'
import { keyNamesFromParents, ownWalletNames, walletKeyNames } from '../services/wallet-key-names'
import { approvalKeys, walletReview } from '../services/wallet-review'
import { walletName } from '../services/wallets'
import { loadWalletState } from '../state/state-store'
import type { MiniscriptWalletRecord } from '../state/wallet-state'
import { siteProblemOf } from './site-problems'

export async function keyView(
  origin: string,
  network: WalletNetwork,
  proof: { slot: number; statement: string } | null = null,
): Promise<Extract<ApprovalView, { kind: 'miniscript-key' }>> {
  const state = await loadWalletState()
  const seeds = mnemonicWalletsByActive(state)

  return {
    kind: 'miniscript-key',
    origin,
    network,
    hasLedger: state.wallets.some((wallet) => wallet.kind === 'ledger'),
    proof,
    problem: seeds.length === 0 ? noSeedMessage : null,
    seeds: await Promise.all(
      seeds.map(async (seed) => ({
        walletId: seed.id,
        name: seed.name,
        key: (await miniscriptKey(seed.id)).key,
      })),
    ),
  }
}

// A wallet to add, or, when the portal hands the invite link of one Saffron already has, that link
// to keep with the key names the portal gives. Either way its keys show the names Saffron will keep.
export async function walletView(
  origin: string,
  network: WalletNetwork,
  source: ImportSource,
  analysis: WalletAnalysis,
  existing: MiniscriptWalletRecord | null,
): Promise<Extract<ApprovalView, { kind: 'miniscript-wallet' }>> {
  const names = source.keyNames ?? existing?.keyNames ?? []
  const review = await walletReview(analysis, network, names)
  const base = { kind: 'miniscript-wallet' as const, origin, network, ...review }

  if (existing) {
    return {
      ...base,
      name: existing.name,
      existing: true,
      movesFrom:
        existing.inviteLink && !portalSees(existing, origin) ? portalOf(existing.inviteLink) : null,
      backupDownload: null,
      parents: review.parents.filter((parent) => parent.walletId === existing.parentWalletId),
    }
  }

  const name = walletName(source.name, await loadWalletState())
  const problem = review.problem ?? (await newWalletProblem(analysis, network))
  const backupDownload =
    problem === null
      ? backupFile({
          name,
          network,
          analysis,
          keyNames: keyNamesFromParents(
            source.keyNames ?? [],
            analysis,
            review.parents,
            await ownWalletNames(),
          ),
          createdAtHeight: source.createdAtHeight ?? 0,
        })
      : null

  return {
    ...base,
    name,
    existing: false,
    movesFrom: null,
    backupDownload,
    problem,
  }
}

export async function transactionView(
  origin: string,
  network: WalletNetwork,
  check: CosignCheck,
): Promise<Extract<ApprovalView, { kind: 'miniscript-transaction' }>> {
  return {
    kind: 'miniscript-transaction',
    origin,
    network,
    txid: check.txid,
    transaction: check.problem === null ? await approvalTransaction(check) : null,
    problem: check.problem,
  }
}

async function approvalTransaction(
  cosign: Extract<CosignCheck, { problem: null }>,
): Promise<ApprovalTransaction> {
  const { wallet, plan, path } = cosign
  const state = await loadWalletState()
  const seed = state.wallets.find((candidate) => candidate.id === wallet.parentWalletId)

  if (!seed) throw new Error("This wallet's recovery phrase is no longer in Saffron")

  const returns = new Map(cosign.ownReceiveOutputs.map((output) => [output.output, output.role]))
  const contactWarnings = await portalContactWarnings(
    plan.outputs.flatMap((output, position) =>
      output.kind === 'change' || returns.has(position)
        ? []
        : [
            {
              recipient: output.address,
              kind: output.kind === 'inscription' ? 'inscription' : 'bitcoin',
            },
          ],
    ),
    state,
    wallet.network,
  ).catch((error: unknown) => {
    throw siteProblemOf(error)
  })
  const [first] = plan.inputs
  const movesInscriptions = plan.outputs[0]?.kind === 'inscription'
  // Whoever made the transaction chose the inscription it moves, so the window names it in full.
  const sent = movesInscriptions ? (first?.inscriptions ?? []) : []
  const { ord } = await chainClients(wallet.network)
  const named = await readInscriptionNamer(sent, null, ord)

  return {
    walletName: wallet.name,
    seedName: seed.name,
    parentWalletId: seed.id,
    keys: approvalKeys(cosign.analysis, await walletKeyNames(wallet, cosign.analysis)),
    path: spendConditionsOf(path),
    signingKeys: path.signers
      .flatMap((group) => group.keys)
      .filter((key) => wallet.localKeys.includes(key)),
    contactWarnings,
    outputs: plan.outputs.map((output, position) => ({
      address: output.address,
      value: output.value.toString(),
      kind: output.kind,
      returns: returns.get(position) ?? null,
    })),
    fee: plan.fee.toString(),
    feeRate: plan.feeRate,
    leaving: cosign.leaving.toString(),
    inscriptions: sent.map(named),
    inscriptionCount: movesInscriptions ? (first?.inscriptionCount ?? 0) : 0,
    replaces: cosign.replaces,
    drops: cosign.drops,
  }
}
