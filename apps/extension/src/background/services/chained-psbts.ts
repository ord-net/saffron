import {
  addressOfScript,
  type CoinLookup,
  maximumInscriptionsPerCoin,
  networks,
  type OwnAddress,
  type PreviousOutput,
  type PsbtParent,
  psbtParent,
  psbtParentProblem,
  readPsbt,
  type SitePsbt,
  type SitePsbtReview,
  signsAllInputs,
  type ToSignInput,
  untraceableChainedOutputs,
  type WalletUtxo,
} from '@saffron/core'
import { hex } from '@scure/base'
import type { WalletNetwork } from '../../shared/wallet-types'
import { chainClients } from './chain-clients'
import { rethrowAsChainRead } from './site-sync'
import type { WalletAddresses } from './wallet-addresses'

type Parent = {
  position: number
  tx: PsbtParent
  untraceable?: Set<number>
  published?: boolean
}
type Review = {
  review: SitePsbtReview
  site: SitePsbt
  previousOutputs: ReadonlyMap<string, PreviousOutput>
}
export type BatchOutput = {
  parent: Parent
  previous?: PreviousOutput & { traceComplete: boolean }
  coin?: WalletUtxo
}

// Keep independent PSBTs together so their chain reads are still shared. At a dependent
// input, finish reviewing the preceding group before deriving any coins from its outputs.
// parseRequest takes the transaction this pass decoded, once the coins its inputs derive from
// earlier PSBTs are known, so linking the batch decodes no PSBT a second time.
export async function reviewChainedPsbts<
  T extends {
    psbt: Uint8Array
    transaction?: ReturnType<typeof readPsbt>
    toSign: readonly ToSignInput[] | null
  },
  P,
  R extends Review,
>(
  requests: readonly T[],
  network: WalletNetwork,
  addresses: WalletAddresses,
  ownAddress: (address: string) => OwnAddress | null,
  pending: ReadonlySet<string>,
  walletCoinAt: CoinLookup,
  parseRequest: (
    request: T,
    transaction: ReturnType<typeof readPsbt>,
    batchOutputs: ReadonlyMap<string, BatchOutput>,
  ) => P,
  reviewGroup: (
    group: readonly P[],
    batchOutputs: ReadonlyMap<string, BatchOutput>,
  ) => Promise<R[]>,
): Promise<{ reviews: R[]; parentTxids: string[] }> {
  const batchOutputs = new Map<string, BatchOutput>()
  const parentTxids: string[] = []
  if (requests.length === 1) {
    const only = requests.map((request) =>
      parseRequest(request, request.transaction ?? readPsbt(request.psbt), batchOutputs),
    )
    return { reviews: await reviewGroup(only, batchOutputs), parentTxids }
  }

  const parents = new Map<string, Parent>()
  const parsed: P[] = []
  const reviews: R[] = []
  let start = 0
  for (const [position, request] of requests.entries()) {
    const transaction = request.transaction ?? readPsbt(request.psbt)
    const suppliedTxids = new Set<string>()
    const inputs = Array.from({ length: transaction.inputsLength }, (_, index) => {
      const {
        txid,
        index: vout,
        sighashType,
        nonWitnessUtxo,
        witnessUtxo,
      } = transaction.getInput(index)
      const id = txid ? hex.encode(txid) : ''
      if (nonWitnessUtxo) suppliedTxids.add(id)
      return {
        index,
        id,
        vout,
        point: `${id}:${vout}`,
        parent: parents.get(id),
        sighashType,
        missingPrevout: !nonWitnessUtxo && !witnessUtxo,
      }
    })
    // With ANYONECANPAY on every requested signature, other inputs are optional.
    const requested =
      request.toSign ??
      inputs.filter(({ point, parent, vout }) => {
        if (walletCoinAt(point) || batchOutputs.get(point)?.coin) return true
        if (!parent || vout === undefined || pending.has(point)) return false
        const output = parent.tx.outputs[vout]
        const address = output && addressOfScript(output.script, networks[network])
        return address && ownAddress(address)
      })
    const committedIndexes = requested.every(({ index }) => {
      const sighash = inputs[index]?.sighashType
      return sighash !== undefined && !signsAllInputs(sighash)
    })
      ? new Set(requested.map(({ index }) => index))
      : null
    for (const { index, vout, id, point, parent, missingPrevout } of inputs) {
      if (!parent || vout === undefined) continue
      const required = !committedIndexes || committedIndexes.has(index)
      if (pending.has(point)) {
        if (!required) continue
        throw new Error('This chained output was already spent by this wallet.')
      }
      const cached = batchOutputs.get(point)
      if (walletCoinAt(point) || (cached?.previous && (!required || cached.previous.traceComplete)))
        continue

      if (parent.position >= start) {
        reviews.push(...(await reviewGroup(parsed.slice(start, position), batchOutputs)))
        start = position
      }
      const result = reviews[parent.position]
      if (!result) throw new Error('The parent PSBT has not been reviewed.')
      const { review, site, previousOutputs } = result
      const output = review.outputs[vout]
      const raw = parent.tx.outputs[vout]
      if (!output || !raw) continue
      const owner = output.address && ownAddress(output.address)
      // Keep the parent for funding reads when the child supplies its full transaction,
      // or when an optional input can use the matching parent's bytes for its missing prevout.
      const supplied = !owner && suppliedTxids.has(id)
      if (!cached && (supplied || (!required && missingPrevout)))
        batchOutputs.set(point, { parent })
      if (!parent.untraceable) {
        const needsWalletCoin = owner && required
        // A mixed request may include a signature that fixes every input and output.
        if (!site.signing.some(({ commitment }) => commitment === 'whole') || review.fee === null) {
          if (!needsWalletCoin) continue
          throw new Error('A chained PSBT requires a parent that commits to the whole transaction.')
        }
        const problem = psbtParentProblem(parent.tx, review, networks[network])
        if (problem && (!required || supplied)) continue
        if (parent.published === undefined) {
          const { esplora } = await chainClients(network)
          parent.published = (await esplora.transaction(id).catch(rethrowAsChainRead)) !== null
        }
        if (parent.published) {
          if (!needsWalletCoin) continue
          throw new Error(
            'This published parent output is missing from the wallet’s available coins.',
          )
        }
        if ([...previousOutputs.values()].some((previous) => previous.unpublished)) {
          if (!needsWalletCoin) continue
          throw new Error('A chained parent spends an unverified unpublished input.')
        }
        if (problem) throw new Error(problem)
        const indexed = new Set(
          site.signing.filter(({ coin }) => coin.indexed).map(({ index }) => index),
        )
        parent.untraceable = untraceableChainedOutputs(review, (input) => {
          if (input.inscriptions === null) return false
          const batch = batchOutputs.get(input.outpoint)
          if (batch?.previous) return batch.previous.traceComplete
          return input.signs ? indexed.has(input.index) : previousOutputs.has(input.outpoint)
        })
      }
      const traced = !parent.untraceable.has(vout)
      const walletInscriptions = review.walletInscriptionsByOutput?.get(vout)
      // Preserve wallet IDs for later warnings even if other inputs fill the parent's display list.
      const inscriptions =
        walletInscriptions && output.inscriptionCount > maximumInscriptionsPerCoin
          ? [...new Set([...walletInscriptions, ...output.inscriptions])].slice(
              0,
              maximumInscriptionsPerCoin,
            )
          : output.inscriptions
      const previous = {
        value: output.value,
        scriptPubKey: hex.encode(raw.script),
        traceComplete: traced,
        inscriptions: traced || inscriptions.length ? inscriptions : null,
        inscriptionCount: output.inscriptionCount,
        ...(walletInscriptions && { walletInscriptions }),
      }
      const batch: BatchOutput = { parent, previous }
      batchOutputs.set(point, batch)
      if (!owner) continue

      if (!traced) {
        if (!required) continue
        throw new Error('Saffron cannot trace the inscriptions in this chained output.')
      }
      const key =
        owner.role === 'ordinals'
          ? addresses.ordinals(owner.index)
          : addresses.payment(owner.role, owner.index)
      batch.coin = {
        ...key,
        txid: id,
        vout,
        value: output.value,
        scriptPubKey: previous.scriptPubKey,
        confirmations: 0,
        lockStartTime: null,
        indexed: false,
        inscriptions,
        inscriptionCount: output.inscriptionCount,
      }
    }
    if (position + 1 < requests.length) {
      const tx = psbtParent(
        transaction,
        (point) => walletCoinAt(point) ?? batchOutputs.get(point)?.coin,
        networks[network],
      )
      parents.set(tx.txid, { position, tx })
      parentTxids.push(tx.txid)
    }
    parsed.push(parseRequest(request, transaction, batchOutputs))
  }
  reviews.push(...(await reviewGroup(parsed.slice(start), batchOutputs)))
  return { reviews, parentTxids }
}
