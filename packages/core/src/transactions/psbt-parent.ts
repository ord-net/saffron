import { hex } from '@scure/base'
import { OutScript, Script, type Transaction } from '@scure/btc-signer'
import { RawOldTx } from '@scure/btc-signer/script.js'
import { equalBytes, hash160 } from '@scure/btc-signer/utils.js'
import { parseAddress } from '../addresses/parse'
import type { BitcoinNetwork } from '../networks'
import type { CoinLookup } from '../utxos/types'
import { inputUpdate } from './psbt'
import { traceSatFlow } from './sat-flow'
import type { SitePsbtReview } from './site-psbt'
import { transactionIdOf } from './transaction-id'

export type PsbtParent = {
  txid: string
  rawHex: string
  inputs: readonly { finalScriptSig: Uint8Array }[]
  outputs: readonly { amount: bigint; script: Uint8Array }[]
}

// A tentative txid for matching inputs in later PSBTs. A nested witness input acquires
// its single redeem-script push on finalization. Verify that against every actual prevout
// before using any output of this transaction as a wallet coin.
export function psbtParent(
  transaction: Transaction,
  coinAt: CoinLookup,
  network: BitcoinNetwork,
): PsbtParent {
  const raw = RawOldTx.decode(transaction.unsignedTx)
  for (const [index, entry] of raw.inputs.entries()) {
    const input = transaction.getInput(index)
    if (input.finalScriptSig?.length) {
      entry.finalScriptSig = input.finalScriptSig
      continue
    }
    let redeem = input.redeemScript
    if (!redeem) {
      const coin = coinAt(`${hex.encode(entry.txid)}:${entry.index}`)
      if (coin?.spend.kind === 'key' && coin.spend.scriptType === 'p2sh-p2wpkh')
        redeem = inputUpdate(coin, network).redeemScript
    }
    if (redeem) entry.finalScriptSig = Script.encode([redeem])
  }
  const rawHex = hex.encode(RawOldTx.encode(raw))
  return { txid: transactionIdOf(rawHex), rawHex, inputs: raw.inputs, outputs: raw.outputs }
}

export function psbtParentProblem(
  parent: PsbtParent,
  review: SitePsbtReview,
  network: BitcoinNetwork,
): string | null {
  for (const input of review.inputs) {
    const scriptSig = parent.inputs[input.index]?.finalScriptSig
    const prevout = input.address && parseAddress(input.address, network)
    if (prevout && scriptSig) {
      if (
        (prevout.outputType === 'p2tr' ||
          prevout.outputType === 'p2wpkh' ||
          prevout.outputType === 'p2wsh') &&
        scriptSig.length === 0
      )
        continue

      if (prevout.outputType === 'p2sh') {
        const pushes = Script.decode(scriptSig)
        const redeem = pushes[0]
        if (
          pushes.length === 1 &&
          redeem instanceof Uint8Array &&
          // A canonical v0 witness program, nested under the verified P2SH script.
          redeem[0] === 0 &&
          (redeem[1] === 20 || redeem[1] === 32) &&
          redeem.length === redeem[1] + 2 &&
          equalBytes(scriptSig, Script.encode([redeem])) &&
          equalBytes(prevout.scriptPubKey, OutScript.encode({ type: 'sh', hash: hash160(redeem) }))
        )
          continue
      }
    }
    return `Can't verify the final transaction ID of the parent at input ${input.index}.`
  }
  return null
}

// Never turn an unknown or split inscription carrier into an apparently empty payout.
// Ord gives a coin's inscriptions, not the positions within it; a whole carrier has
// a provable destination even when the wallet retained only the first few names.
export function untraceableChainedOutputs(
  review: SitePsbtReview,
  traced: (input: SitePsbtReview['inputs'][number]) => boolean,
): Set<number> {
  const untraceable = new Set<number>()
  const values = review.inputs.map(({ value }) => {
    if (value === null) throw new Error('The parent has an input with an unknown value.')
    return { value }
  })
  for (const range of traceSatFlow(values, review.outputs)) {
    if (range.outputIndex === null) continue
    const input = review.inputs[range.inputIndex]
    if (!input || !traced(input) || (input.inscriptionCount > 0 && range.length !== input.value)) {
      untraceable.add(range.outputIndex)
    }
  }
  return untraceable
}
