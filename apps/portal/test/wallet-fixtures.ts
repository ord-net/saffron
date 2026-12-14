import type { EsploraClient, EsploraTransaction, OrdClient, OutputSpender } from '@saffron/chain'
import {
  type AddressChain,
  type CoinAddress,
  firstOrdinalsOnly,
  inputOutpoints,
  keyExpressionAt,
  miniscriptAccountPath,
  mnemonicToSeed,
  networks,
  outpointOf,
  privateKeysAt,
  transactionIdOf,
  transactionOutputs,
  type WalletUtxo,
  walletCoin,
} from '@saffron/core'
import {
  collectSignatures,
  compileWallet,
  type DerivedScript,
  deriveScripts,
  ordinalsIndex,
  paymentIndexOnChain,
  type RawSignature,
  roleAt,
  updatePsbt,
  type WalletAnalysis,
} from '@saffron/miniscript'
import { base64, hex } from '@scure/base'
import { Transaction } from '@scure/btc-signer'
import type { ProposalEvent } from '../src/events/transaction-events'
import type { WalletEvent } from '../src/events/wallet-events'
import { checkTransaction, type ProposalView, viewProposals } from '../src/spend/proposal-views'
import type { WalletRead } from '../src/spend/wallet-read'
import { foldAsMember } from './posted-events'

// Wallets, coins and cosigners for the spend tests. The engine has to be loaded before any of it
// runs.
export const network = 'regtest' as const

export const seed = await mnemonicToSeed(`${'zoo '.repeat(11)}wrong`, '')

export type TestWallet = { analysis: WalletAnalysis; lanes: Record<AddressChain, DerivedScript[]> }

export function accountKey(account: number): string {
  return keyExpressionAt(seed, miniscriptAccountPath(networks.regtest, account), networks.regtest)
}

export function testWallet(
  policy: string,
  keys: string[],
  context: 'tr' | 'wsh' = 'wsh',
): TestWallet {
  const indexes = Array.from({ length: 41 }, (_, index) => index)
  const compiled = compileWallet({ text: policy, keys, context, network })
  const lane = (chain: AddressChain) =>
    deriveScripts({ descriptor: compiled.descriptor, network, chain, indexes })

  return { analysis: compiled, lanes: { receive: lane('receive'), change: lane('change') } }
}

// Address 0 of a wallet that has nothing to do with the test wallets.
export function recipientAddress(): string {
  const other = testWallet('pk(@0)', [accountKey(9)])

  return other.lanes.receive[0]?.address as string
}

// A chain that knows the funding transactions, which outputs are spent, and what is on chain.
export class FakeChain {
  readonly wallet: TestWallet
  readonly previous = new Map<string, string>()
  readonly fundings = new Map<string, EsploraTransaction>()
  readonly inscriptions = new Map<string, string[]>()
  readonly spenders = new Map<string, OutputSpender>()
  readonly onChain = new Map<string, EsploraTransaction>()
  private funded = 0

  constructor(wallet: TestWallet) {
    this.wallet = wallet
  }

  readonly esplora = {
    transaction: async (txid: string) => this.onChain.get(txid) ?? this.fundings.get(txid) ?? null,
    outputSpenders: async (outpoints: string[]) =>
      new Map(outpoints.map((outpoint) => [outpoint, this.spenders.get(outpoint) ?? null])),
    transactionHex: async (txid: string) => {
      const found = this.previous.get(txid)

      if (!found) throw new Error(`No transaction ${txid}`)

      return found
    },
  } as unknown as EsploraClient

  readonly ord = {
    outputs: async (outpoints: string[]) =>
      outpoints.map((outpoint) => ({
        outpoint,
        indexed: true,
        inscriptions: this.inscriptions.get(outpoint) ?? [],
      })),
  } as unknown as OrdClient

  coin(chain: AddressChain, index: number, value: bigint, inscriptions: string[] = []): WalletUtxo {
    const script = this.wallet.lanes[chain][index] as DerivedScript
    const funding = new Transaction({ allowUnknownOutputs: true })

    this.funded += 1

    const payerTxid = this.funded.toString(16).padStart(64, '0')

    funding.addInput({ txid: hex.decode(payerTxid), index: 0 })
    funding.addOutput({ script: hex.decode(script.scriptPubKey), amount: value })
    this.previous.set(funding.id, hex.encode(funding.unsignedTx))
    this.fundings.set(funding.id, {
      txid: funding.id,
      isCoinbase: false,
      blockHeight: 101,
      blockHash: '22'.repeat(32),
      blockTime: 1_700_000_000,
      virtualSize: 100,
      inputs: [{ outpoint: `${payerTxid}:0`, address: null, value: 0n }],
      outputs: [{ address: script.address, value }],
    })
    this.inscriptions.set(`${funding.id}:0`, inscriptions)

    return walletCoin(
      { txid: funding.id, vout: 0, value, blockHeight: 100 },
      this.coinAddress(chain, index),
      { indexed: true, inscriptions },
      { confirmations: 10, lockStartTime: 1_700_000_000 },
      networks.regtest,
    )
  }

  coinAddress(chain: AddressChain, index: number): CoinAddress {
    return {
      address: (this.wallet.lanes[chain][index] as DerivedScript).address,
      role: roleAt(chain, index),
      spend: {
        kind: 'script',
        outputType: this.wallet.analysis.outputType,
        walletId: this.wallet.analysis.checksum,
        chain,
        index,
        path: null,
      },
    }
  }

  // A transaction goes out: Esplora shows it in the mempool, by default at the size its check
  // estimates, and the coins it spends as spent.
  broadcast(
    { transaction: transactionHex, path }: ProposalEvent,
    coins: readonly WalletUtxo[],
    virtualSize = checkTransaction(transactionHex, path, this.read([...coins]), network).plan
      .virtualSize,
  ): void {
    const txid = transactionIdOf(transactionHex)
    const held = new Map(coins.map((coin) => [outpointOf(coin), coin]))
    const outpoints = inputOutpoints(transactionHex)

    this.onChain.set(txid, {
      txid,
      isCoinbase: false,
      blockHeight: null,
      blockHash: null,
      blockTime: null,
      virtualSize,
      inputs: outpoints.map((outpoint) => ({
        outpoint,
        address: held.get(outpoint)?.address ?? null,
        value: held.get(outpoint)?.value ?? 0n,
      })),
      outputs: transactionOutputs(transactionHex, networks.regtest),
    })

    for (const outpoint of outpoints) this.spenders.set(outpoint, { txid, blockHeight: null })
  }

  read(coins: WalletUtxo[], usedChange: number[] = []): WalletRead {
    const { lanes } = this.wallet

    return {
      tipHeight: 110,
      tipMedianTime: 1_700_006_000,
      used: { receive: [0, 1], change: usedChange, ordinals: [] },
      addresses: {
        ordinalsChain: false,
        ordinals: firstOrdinalsOnly(lanes.receive[ordinalsIndex]?.address as string),
        payment: (chain, index) => {
          const script = lanes[chain][paymentIndexOnChain(chain, index)]

          if (!script) throw new Error('Past the fixture')

          return script.address
        },
      },
      coinAddresses: (['receive', 'change'] as const).flatMap((chain) =>
        lanes[chain].map((_, index) => this.coinAddress(chain, index)),
      ),
      coins,
    }
  }

  async views(events: WalletEvent[], read: WalletRead): Promise<ProposalView[]> {
    return viewProposals(foldAsMember(events, this.wallet.analysis), {
      analysis: this.wallet.analysis,
      network,
      read,
      esplora: this.esplora,
      ord: this.ord,
    })
  }
}

// The member's own PSBT for a proposal, signed by the cosigner with account `account` of the
// test seed.
export function signedPsbt(view: ProposalView, account: number): Transaction {
  const request = view.open?.request

  if (!request) throw new Error('Not open')

  // Once a signature is posted the request holds the base PSBT. Restore the script fields
  // for this signer without including the other members' signatures in its event.
  const psbt = Transaction.fromPSBT(base64.decode(updatePsbt(request)))

  for (const input of request.inputs) {
    const chain = input.chain === 'receive' ? 0 : 1
    const [privateKey] = privateKeysAt(seed, [
      `m/87'/1'/${account}'/${chain}/${input.index}`,
    ]).values()

    psbt.signIdx(privateKey as Uint8Array, input.inputIndex)
  }

  return psbt
}

// What that cosigner signs, as raw signatures an event would carry.
export async function signed(view: ProposalView, account: number): Promise<RawSignature[]> {
  const request = view.open?.request

  if (!request) throw new Error('Not open')

  const psbts = [base64.encode(signedPsbt(view, account).toPSBT())]

  return collectSignatures({ ...request, psbts, signatures: [] }).signatures
}
