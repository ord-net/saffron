import type { TrackChainRead } from '@saffron/chain'
import {
  addressOfScript,
  type BareScript,
  bareScriptOf,
  broadcastTransaction,
  inputOutpoints,
  networks,
  outpointOf,
  type PaidFee,
  rawTransactionVirtualSize,
  readRawTransaction,
  reviewInscriptionDestinations,
  type WalletUtxo,
} from '@saffron/core'
import type { BroadcastInscriptionTransfer } from '../../shared/approval-types'
import { browsingSyncMilliseconds } from '../../shared/sync-age'
import type { WalletNetwork } from '../../shared/wallet-types'
import { requireActiveSite } from '../provider/connections'
import { loadWalletState } from '../state/state-store'
import { accountStateFor, type WalletRecord } from '../state/wallet-state'
import { ownAddressesForAccount } from './address-discovery'
import { chainClients, withFundingReads } from './chain-clients'
import { type InscriptionNamer, inscriptionNamer } from './inscription-names'
import { reserveLocalPayouts } from './local-payouts'
import { recordPendingSpends, type SpendScope, spentElsewhere } from './pending-spends'
import { readPreviousValues } from './psbt-signing'
import { checkActivityFirst } from './send'
import { requireSameSession } from './session'
import { ChainReadError, rethrowAsChainRead, siteSync } from './site-sync'
import { invalidateSync } from './sync'

export type BroadcastReview = {
  transactionHex: string
  txid: string
  outputs: {
    address: string | null
    script: BareScript | null // of an output with no address
    value: bigint
    own: 'ordinals' | 'receive' | 'change' | null
  }[]
  inputs: string[]
  ownOutpoints: string[] // the wallet's coins it spends
  paid: PaidFee | null
  inscriptionWarnings: string[]
  inscriptionTransfers: BroadcastInscriptionTransfer[]
}

const spentAlreadyMessage = 'A coin this spends already went out in another transaction.'

// The Broadcast window takes a fresh read so ord can identify inscriptions since signing.
export async function reviewBroadcast(
  record: WalletRecord,
  network: WalletNetwork,
  transactionHex: string,
  showWarnings = true,
): Promise<BroadcastReview> {
  const scope = { walletId: record.id, network }
  const sync = await siteSync(record, network, showWarnings ? 0 : browsingSyncMilliseconds)
  const transaction = readRawTransaction(transactionHex)
  const coins = new Map(sync.utxos.map((coin) => [outpointOf(coin), coin]))
  const account = accountStateFor(await loadWalletState(), record.id, network)
  const inputs = inputOutpoints(transactionHex)
  const destinations = Array.from({ length: transaction.outputsLength }, (_, position) => {
    const output = transaction.getOutput(position)
    const script = output.script ?? new Uint8Array()
    const address = addressOfScript(script, networks[network])

    return {
      address,
      script: address === null ? bareScriptOf(script) : null,
      value: output.amount ?? 0n,
    }
  })

  const ownAddress = await ownAddressesForAccount(sync.addresses, account, {
    addresses: new Set(destinations.flatMap(({ address }) => (address ? [address] : []))),
    network: networks[network],
  })
  const outputs = destinations.map((output) => ({
    ...output,
    own: output.address ? (ownAddress(output.address)?.role ?? null) : null,
  }))

  const review: BroadcastReview = {
    transactionHex,
    txid: transaction.id,
    outputs,
    inputs,
    ownOutpoints: inputs.filter((outpoint) => coins.has(outpoint)),
    paid: null,
    inscriptionWarnings: [],
    inscriptionTransfers: [],
  }

  if (await spentElsewhere(scope, inputs, review.txid)) throw new Error(spentAlreadyMessage)

  const values = await withFundingReads(async (trackRead) => {
    const spentOnChain = spentOnNetwork(scope.network, review, trackRead)
    const valuesPromise = showWarnings ? readPreviousValues(inputs, network, trackRead) : null

    valuesPromise?.catch(() => undefined)
    if (await spentOnChain) throw new Error(spentAlreadyMessage)
    return valuesPromise ? await valuesPromise : null
  })
  if (values) {
    for (const [outpoint, value] of values) {
      const coin = coins.get(outpoint)
      if (coin && coin.value !== value) {
        throw new ChainReadError(
          `The wallet amount for ${outpoint} disagrees with its funding transaction.`,
        )
      }
    }
    Object.assign(
      review,
      inscriptionWarnings(
        review,
        coins,
        values,
        inscriptionNamer(sync.snapshot),
        record.kind === 'miniscript',
      ),
    )

    let fee = -outputs.reduce((sum, output) => sum + output.value, 0n)
    for (const point of inputs) {
      const value = values.get(point)
      if (value === undefined) return review
      fee += value
    }
    if (fee >= 0n) {
      review.paid = {
        fee,
        virtualSize: rawTransactionVirtualSize(transaction, transactionHex.length / 2),
      }
    }
  }

  return review
}

function inscriptionWarnings(
  { inputs, outputs }: BroadcastReview,
  coins: ReadonlyMap<string, WalletUtxo>,
  values: ReadonlyMap<string, bigint>,
  named: InscriptionNamer,
  protectsPaymentAddresses: boolean,
) {
  const lastCarrier = inputs.findLastIndex((point) => (coins.get(point)?.inscriptionCount ?? 0) > 0)
  const carriers = inputs.slice(0, lastCarrier + 1).map((outpoint, index) => {
    const coin = coins.get(outpoint)
    return {
      index,
      outpoint,
      value: values.get(outpoint) ?? null,
      own: !!coin,
      inscriptions: coin?.inscriptions ?? [],
      inscriptionCount: coin?.inscriptionCount ?? 0,
    }
  })
  const { wallet } = reviewInscriptionDestinations(carriers, outputs, protectsPaymentAddresses)
  const inscriptionTransfers: BroadcastInscriptionTransfer[] = wallet.flatMap(
    ({ spent, message, output }) =>
      message
        ? [
            {
              ...spent,
              message,
              address: output === null ? null : (outputs[output]?.address ?? null),
              inscriptions: spent.inscriptions.map(named),
            },
          ]
        : [],
  )
  const warnings: string[] = []
  if (inputs.some((point) => coins.get(point)?.indexed === false)) {
    warnings.push(
      'ord has not indexed every wallet input. This transaction could spend unknown inscriptions.',
    )
  }
  return {
    inscriptionWarnings: warnings,
    inscriptionTransfers,
  }
}

// The transaction is out once Esplora takes it, so recording its spends can't fail the request.
export async function broadcastForSite(
  origin: string,
  walletId: string,
  network: WalletNetwork,
  review: BroadcastReview,
  lockedSince: () => boolean,
  requireServers: () => void,
  committedInputs?: readonly string[], // only for WBIP's sign and broadcast
): Promise<string> {
  const scope = { walletId, network }
  const { esplora } = await chainClients(network)

  if (await spentByAnother(scope, review)) throw new Error(spentAlreadyMessage)

  requireServers()
  await reserveLocalPayouts(network, review.outputs, lockedSince)
  await requireActiveSite(walletId, network, origin, committedInputs)
  requireSameSession(lockedSince)
  requireServers()
  await broadcastTransaction(
    esplora,
    { transactionHex: review.transactionHex, txid: review.txid },
    checkActivityFirst,
  )
  await recordPendingSpends(scope, review.txid, review.ownOutpoints).catch(() => undefined)
  invalidateSync()

  return review.txid
}

// A coin another transaction spent, on the network or in a broadcast of Saffron's that Esplora may
// not list yet. The read leaves such coins out, so the window couldn't say this spends the
// wallet's, and going out it would replace that transaction, perhaps the user's own send.
async function spentByAnother(
  scope: SpendScope,
  review: Pick<BroadcastReview, 'txid' | 'inputs'>,
): Promise<boolean> {
  if (await spentElsewhere(scope, review.inputs, review.txid)) return true

  return spentOnNetwork(scope.network, review)
}

async function spentOnNetwork(
  network: WalletNetwork,
  { txid, inputs }: Pick<BroadcastReview, 'txid' | 'inputs'>,
  trackRead?: TrackChainRead,
): Promise<boolean> {
  const { esplora } = await chainClients(network, trackRead)
  const spenders = await esplora.outputSpenders(inputs).catch(rethrowAsChainRead)

  return inputs.some((outpoint) => {
    const spender = spenders.get(outpoint)

    return spender !== undefined && spender !== null && spender.txid !== txid
  })
}
