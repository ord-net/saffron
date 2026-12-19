import { type OutputSpender, outspendsBatchSize } from '@saffron/chain'
import {
  amountLeaving,
  type CheckedTransaction,
  inputOutpoints,
  networks,
  type OwnAddress,
  type OwnReceiveOutput,
  outpointOf,
  planFromTransaction,
  readRawTransaction,
  type TransactionPlan,
  transactionOutputs,
  type WalletUtxo,
} from '@saffron/core'
import {
  pathIndexOf,
  type RawSignature,
  type SpendPath,
  scriptPathOf,
  type WalletAnalysis,
} from '@saffron/miniscript'
import { shortTransactionId } from '@saffron/ui'
import type { WalletNetwork } from '../../shared/wallet-types'
import { loadWalletState } from '../state/state-store'
import {
  type AccountState,
  accountStateFor,
  type MiniscriptWalletRecord,
} from '../state/wallet-state'
import { requireUnlockedCoins } from './coin-control'
import { reserveLocalPayouts } from './local-payouts'
import { analyzeDescriptor } from './miniscript-analysis'
import { ensureMiniscriptEngine } from './miniscript-engine'
import { cosignMiniscriptPlan } from './miniscript-signing'
import { spentElsewhere } from './pending-spends'
import { checkPlanPreviousTransactions } from './previous-transactions'
import { spentMeanwhileMessage } from './send'
import { siteWindow } from './site-window'
import { staleError } from './stale-review'
import {
  addressIsUsed,
  readCoinsSpentInMempool,
  readOutputSpenders,
  readTransaction,
  readTransactionInputs,
  readWalletCoins,
  type WalletCoins,
} from './sync'
import { ownAddressesAtIndexes } from './wallet-addresses'

export type CosignRequest = { network: WalletNetwork; transactionHex: string; path: SpendPath }

// A transaction Saffron rebuilt from its own read of the wallet, ready for the seed to sign.
export type Cosign = {
  txid: string
  network: WalletNetwork
  wallet: MiniscriptWalletRecord
  analysis: WalletAnalysis
  path: SpendPath
  plan: TransactionPlan
  changeIndex: number | null
  ownReceiveOutputs: OwnReceiveOutput[]
  leaving: bigint // inputs less what returns to the wallet
  replaces: string[] // txids of transactions in the mempool whose every coin this one spends
  drops: string[] // txids in the mempool spending what a replaced one paid, which leave with it
}

export type CosignCheck = { txid: string; problem: string } | (Cosign & { problem: null })

type Candidate = { record: MiniscriptWalletRecord; analysis: WalletAnalysis; pathIndex: number }

// Coins a transaction in the mempool spends, read as they were before it, the transactions in the
// mempool this one replaces, and those spending what they paid.
type Replacing = { spent: WalletUtxo[]; replaces: string[]; drops: string[] }

// A transaction in the mempool this one replaces: the coins it spends, and how many outputs it pays.
type Replaced = { inputs: string[]; outputCount: number }

export const noWalletMessage = 'No miniscript wallet in Saffron has this spend path.'
export const notHeldMessage =
  "No miniscript wallet in Saffron with this spend path holds this transaction's first coin."
export const unsignablePathMessage =
  "This spend path can't be completed: a hash lock beside it could replace one of its signatures."
export const noLocalKeyMessage =
  "This wallet's recovery phrase holds none of the keys on this spend path."
export const changeTakenMessage =
  'Saffron sent from this wallet to this change address meanwhile. Make a new proposal in the portal.'
export const changeUsedMessage =
  'Something paid this change address meanwhile. Check the portal before proposing again.'
export const foreignReplacementMessage =
  "It spends a coin that a transaction in the mempool spends along with coins that aren't this wallet's."
export function partialReplacementMessage(replaced: string): string {
  return `It spends only some coins of ${shortTransactionId(replaced)}, which can still confirm. A replacement spends every coin of the one it replaces.`
}

// The page names the transaction and the path; everything else comes from Saffron's own reads. A
// replacement for a transaction in the mempool spends coins Esplora no longer lists, so those are
// read as they were before it.
export async function checkCosign({
  network,
  transactionHex,
  path,
}: CosignRequest): Promise<CosignCheck> {
  await ensureMiniscriptEngine()

  const transaction = readRawTransaction(transactionHex)
  const txid = transaction.id
  const inputs = inputOutpoints(transaction)
  const [firstInput] = inputs
  const candidates = await walletsWithPath(network, path)

  if (candidates.length === 0) return { txid, problem: noWalletMessage }
  if (!firstInput) return { txid, problem: notHeldMessage }

  for (const candidate of candidates) {
    const coins = await readWalletCoins(candidate.record, network)
    const unspent = new Set(coins.utxos.map(outpointOf))
    const spentInMempool = async (outpoints: string[]) =>
      outpoints.length === 0
        ? []
        : readCoinsSpentInMempool(candidate.record, network, coins, outpoints)
    // The first coin decides which wallet the transaction spends from.
    const first = unspent.has(firstInput) ? [] : await spentInMempool([firstInput])

    if (!unspent.has(firstInput) && first.length === 0) continue

    const problem = pathProblem(candidate)

    if (problem) return { txid, problem }

    const missing = inputs.filter((outpoint) => !unspent.has(outpoint))
    const ownAddress = await ownAddressesAtIndexes(coins.addresses, coins.used)
    const replaced = await replacedTransactions(network, inputs, missing, ownAddress)

    if (typeof replaced === 'string') return { txid, problem: replaced }
    if (
      first.length > 0 &&
      ![...replaced.values()].some(({ inputs }) => inputs.includes(firstInput))
    ) {
      return { txid, problem: notHeldMessage }
    }

    const others = new Set(missing.filter((outpoint) => outpoint !== firstInput))
    const replaces = [...replaced.keys()].filter((spender) => spender !== txid)
    const [spent, drops] = await Promise.all([
      spentInMempool(
        [...replaced.values()]
          .flatMap(({ inputs }) => inputs)
          .filter((outpoint) => others.has(outpoint)),
      ),
      droppedTransactions(network, replaced, replaces),
    ])
    const replacing = { spent: [...first, ...spent], replaces, drops }

    return checkWith(candidate, coins, ownAddress, replacing, network, transactionHex, txid)
  }

  return { txid, problem: notHeldMessage }
}

// The transactions in the mempool this one replaces, each with the coins it spends, found from
// the coins this one spends that the read doesn't list. Their spenders are read 50 coins at a
// time, as the search reaches them, and each transaction costs two more reads. The first such
// coin that no transaction in the mempool spends ends the search, and the check then refuses it;
// one that a transaction in the mempool spends along with coins that aren't the wallet's is
// refused here, so junk inputs cost at most two reads. A replacement spends every coin of the
// transaction it replaces.
async function replacedTransactions(
  network: WalletNetwork,
  inputs: readonly string[],
  missing: readonly string[],
  ownAddress: (address: string) => unknown,
): Promise<Map<string, Replaced> | string> {
  const spends = new Set(inputs)
  const left = new Set(missing)
  const spenders = new Map<string, OutputSpender | null>()
  const replaced = new Map<string, Replaced>()

  for (const outpoint of missing) {
    if (!left.has(outpoint)) continue

    if (!spenders.has(outpoint)) {
      const next = missing.filter((other) => left.has(other) && !spenders.has(other))

      for (const [other, spender] of await readOutputSpenders(
        network,
        next.slice(0, outspendsBatchSize),
      )) {
        spenders.set(other, spender)
      }
    }

    const spender = spenders.get(outpoint) ?? null

    if (!spender || spender.blockHeight !== null) return replaced

    const transaction = await readTransaction(network, spender.txid)

    if (!transaction) return replaced
    if (!transaction.inputs.every((input) => input.address !== null && ownAddress(input.address))) {
      return foreignReplacementMessage
    }

    const outpoints = await readTransactionInputs(network, spender.txid)

    if (outpoints.some((other) => !spends.has(other))) {
      return partialReplacementMessage(spender.txid)
    }

    replaced.set(spender.txid, { inputs: outpoints, outputCount: transaction.outputs.length })
    left.delete(outpoint)

    for (const other of outpoints) left.delete(other)
  }

  return replaced
}

// The transactions in the mempool spending what these replaced ones paid, which nodes drop with them.
// One spenders read covers 50 replaced transactions.
async function droppedTransactions(
  network: WalletNetwork,
  replaced: ReadonlyMap<string, Replaced>,
  replaces: readonly string[],
): Promise<string[]> {
  const outputs = replaces.flatMap((spender) =>
    Array.from(
      { length: replaced.get(spender)?.outputCount ?? 0 },
      (_, vout) => `${spender}:${vout}`,
    ),
  )

  if (outputs.length === 0) return []

  const spenders = await readOutputSpenders(network, outputs)

  return [
    ...new Set(
      [...spenders.values()].flatMap((spender) =>
        spender !== null && spender.blockHeight === null ? [spender.txid] : [],
      ),
    ),
  ]
}

export async function signCosign(
  cosign: Cosign,
  lockedSince: () => boolean,
): Promise<RawSignature[]> {
  const state = await loadWalletState()
  const record = state.wallets.find((wallet) => wallet.id === cosign.wallet.id)

  if (record?.kind !== 'miniscript') throw new Error('This wallet was removed from Saffron')

  const accountState = accountStateFor(state, record.id, cosign.network)
  const outpoints = cosign.plan.inputs.map(outpointOf)

  requireUnlockedCoins(accountState, outpoints)

  const scope = { walletId: record.id, network: cosign.network }

  // A send of Saffron's own may have spent one of the coins while the window was open, which
  // Esplora may still list. One the window said this transaction replaces is no surprise.
  if (await spentElsewhere(scope, outpoints, cosign.txid, ...cosign.replaces)) {
    throw staleError(spentMeanwhileMessage, siteWindow)
  }

  if (ownSendTookChange(accountState, cosign.changeIndex)) throw new Error(changeTakenMessage)

  const change = cosign.plan.outputs.find((output) => output.kind === 'change')

  if (change && (await addressIsUsed(cosign.network, change.address))) {
    throw new Error(changeUsedMessage)
  }

  const signatures = await cosignMiniscriptPlan(record, cosign.plan, cosign.path, lockedSince)
  await reserveLocalPayouts(cosign.network, cosign.plan.outputs, lockedSince)
  requireUnlockedCoins(
    accountStateFor(await loadWalletState(), record.id, cosign.network),
    outpoints,
  )

  return signatures
}

async function walletsWithPath(network: WalletNetwork, path: SpendPath): Promise<Candidate[]> {
  const wallets = (await loadWalletState()).wallets.filter(
    (wallet): wallet is MiniscriptWalletRecord =>
      wallet.kind === 'miniscript' && wallet.network === network,
  )
  const found = await Promise.all(
    wallets.map(async (record) => {
      const analysis = await analyzeDescriptor(record.descriptor, network)
      const pathIndex = pathIndexOf(analysis, path)

      return pathIndex === null ? [] : [{ record, analysis, pathIndex }]
    }),
  )

  return found.flat()
}

function pathProblem({ record, analysis, pathIndex }: Candidate): string | null {
  const path = analysis.paths[pathIndex] as SpendPath

  if (!analysis.signablePaths.includes(pathIndex)) return unsignablePathMessage
  if (!path.signers.some((group) => group.keys.some((key) => record.localKeys.includes(key)))) {
    return noLocalKeyMessage
  }

  return null
}

async function checkWith(
  { record, analysis, pathIndex }: Candidate,
  coins: WalletCoins,
  ownAddress: (address: string) => OwnAddress | null,
  { spent, replaces, drops }: Replacing,
  network: WalletNetwork,
  transactionHex: string,
  txid: string,
): Promise<CosignCheck> {
  const path = analysis.paths[pathIndex] as SpendPath
  const accountState = accountStateFor(await loadWalletState(), record.id, network)
  const current = await withCurrentChange(coins, ownAddress, network, transactionHex)
  const checked = checkedOrProblem(() =>
    planFromTransaction({
      transactionHex,
      coins: [...coins.utxos, ...spent],
      path: scriptPathOf(path),
      context: {
        lockedOutpoints: new Set(accountState.lockedOutpoints),
        tipHeight: coins.tipHeight,
        tipMedianTime: coins.tipMedianTime,
      },
      network: networks[network],
      ownAddress: current,
    }),
  )

  if (typeof checked === 'string') return { txid, problem: checked }

  if (ownSendTookChange(accountState, checked.changeIndex)) {
    return { txid, problem: changeTakenMessage }
  }

  const { plan } = checked

  await checkPlanPreviousTransactions(plan, network)

  return {
    txid,
    problem: null,
    network,
    wallet: record,
    analysis,
    path,
    plan,
    changeIndex: checked.changeIndex,
    ownReceiveOutputs: checked.ownReceiveOutputs,
    leaving: amountLeaving(plan, new Set(checked.ownReceiveOutputs.map(({ output }) => output))),
    replaces,
    drops,
  }
}

function checkedOrProblem(check: () => CheckedTransaction): CheckedTransaction | string {
  try {
    return check()
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

function ownSendTookChange(accountState: AccountState, changeIndex: number | null): boolean {
  return changeIndex !== null && changeIndex <= accountState.reservedChangeIndex
}

// Saffron keeps every change index it saw used, also one that only a transaction the mempool has
// since dropped paid, such as one a bump without change replaced, whose index a proposal may pay
// again. So the chain decides whether the change address this one pays is used now; the window of
// addresses the wallet knows stays as it is. Outputs that can't be read are left to the check,
// which refuses them.
async function withCurrentChange(
  coins: WalletCoins,
  ownAddress: (address: string) => OwnAddress | null,
  network: WalletNetwork,
  transactionHex: string,
): Promise<(address: string) => OwnAddress | null> {
  const change = readableOutputs(transactionHex, network)
    .map((output) => ownAddress(output.address))
    .find((own) => own?.role === 'change' && own.used)

  if (!change) return ownAddress

  const { address } = coins.addresses.payment('change', change.index)

  if (await addressIsUsed(network, address)) return ownAddress

  return (candidate) => {
    const own = ownAddress(candidate)

    return own?.role === 'change' && own.index === change.index ? { ...own, used: false } : own
  }
}

function readableOutputs(transactionHex: string, network: WalletNetwork): { address: string }[] {
  try {
    return transactionOutputs(transactionHex, networks[network])
  } catch {
    return []
  }
}
