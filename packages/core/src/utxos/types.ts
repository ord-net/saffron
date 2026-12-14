import type { OutputType } from '../addresses/parse'
import type { AddressChain } from '../keys/paths'

export type ScriptType = 'p2tr' | 'p2wpkh' | 'p2sh-p2wpkh' | 'p2pkh'

export type AddressRole = 'ordinals' | 'receive' | 'change' | 'single'

// How a coin is spent: by one key, or by a miniscript wallet's script.
export type Spend = KeySpend | ScriptSpend

export type KeySpend = {
  kind: 'key'
  scriptType: ScriptType
  publicKey: string // hex, 33-byte compressed key that controls this output
  path: string | null // BIP32 path from the wallet's seed; null in a private-key wallet
}

export type ScriptSpend = {
  kind: 'script'
  outputType: 'p2tr' | 'p2wsh'
  walletId: string
  chain: AddressChain
  index: number
  path: ScriptPath | null // null until a send picks one
}

// The part of a miniscript spend path that a transaction and its fee depend on.
export type ScriptPath = {
  sequence: number
  lockTime: number
  older: number | null // consensus value: blocks, or 512-second units with the time flag
  after: number | null // block height, or a Unix time from absoluteTimeThreshold
  inputWeight: number
}

export type WalletUtxo = {
  txid: string
  vout: number
  value: bigint
  address: string
  scriptPubKey: string // hex
  role: AddressRole
  spend: Spend
  confirmations: number // 0 = mempool, or a coinbase too young to spend
  // The median time past of the block before the coin's, which a time-based relative lock counts
  // from; null until read, and for coins in mempool.
  lockStartTime: number | null
  inscriptions: string[] // the first few that ord reports
  inscriptionCount: number // every inscription ord reports
  indexed: boolean // ord has indexed this output
  previousTransactionHex?: string // when the PSBT input carries its funding transaction
}

export function outputTypeOf(spend: Spend): OutputType {
  if (spend.kind === 'script') return spend.outputType

  return spend.scriptType === 'p2sh-p2wpkh' ? 'p2sh' : spend.scriptType
}

export function requiredScriptPath(spend: ScriptSpend): ScriptPath {
  if (!spend.path) throw new Error('This coin has no spend path yet')

  return spend.path
}

export function outpointOf(utxo: { txid: string; vout: number }): string {
  return `${utxo.txid}:${utxo.vout}`
}

export type CoinLookup = (outpoint: string) => WalletUtxo | undefined
export type WalletCoins = readonly WalletUtxo[] | CoinLookup

// A batch can share one lookup for its wallet read and add coins from earlier transactions.
export function coinLookup(coins: WalletCoins): CoinLookup {
  if (typeof coins === 'function') return coins

  const byOutpoint = new Map<string, WalletUtxo>()
  for (const coin of coins) byOutpoint.set(outpointOf(coin), coin)

  return (outpoint) => byOutpoint.get(outpoint)
}

export function uniqueByOutpoint<Utxo extends { txid: string; vout: number }>(
  utxos: readonly Utxo[],
): Utxo[] {
  const seen = new Set<string>()

  return utxos.filter((utxo) => {
    const outpoint = outpointOf(utxo)

    if (seen.has(outpoint)) return false

    seen.add(outpoint)

    return true
  })
}
