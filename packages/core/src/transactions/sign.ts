import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js'
import { concatBytes } from '@noble/hashes/utils.js'
import { base64, hex } from '@scure/base'
import { p2pkh, SigHash, Transaction } from '@scure/btc-signer'
import { taprootTweakPrivKey } from '@scure/btc-signer/utils.js'
import type { BitcoinNetwork } from '../networks'
import { outpointOf, type WalletUtxo } from '../utxos/types'
import { sumValues } from './amounts'
import { assertPlanPlacements, assertSatFlow, type TransactionPlan } from './plan'
import { assertPreviousTransactions, assertTransactionMatches } from './psbt'
import { schnorrSignatureLength } from './sighash'

export type SignedTransaction = {
  transactionHex: string
  txid: string
}

// What a miniscript input's signatures commit to, from the engine (signingHashes): ECDSA with
// SIGHASH_ALL on wsh, Schnorr with SIGHASH_DEFAULT on Taproot, by the key tweaked with the tree's
// root on the key path.
export type ScriptSigningHash = { input: number; hash: string } & (
  | { kind: 'ecdsa' }
  | { kind: 'schnorr' }
  | { kind: 'key-path'; merkleRoot: string }
)

// A signature as the witness carries it, hex: DER plus the sighash byte for wsh, 64 bytes for
// Taproot. key is the signer's position among the wallet's keys.
export type ScriptSignature = {
  input: number
  key: number
  signature: string
}

// A signature a hardware signer made for one input, in hex. Its key is the input's own; on a Taproot
// key path, the tweaked output key the signature verifies against.
export type InputSignature = {
  inputIndex: number
  publicKey: string
  signature: string
}

export function signPlan(
  plan: TransactionPlan,
  privateKeys: ReadonlyMap<string, Uint8Array>,
  network: BitcoinNetwork,
): SignedTransaction {
  const transaction = checkedTransaction(plan, plan.psbtBase64, network)

  for (const [inputIndex, utxo] of plan.inputs.entries()) {
    if (utxo.spend.kind === 'script')
      throw new Error('Miniscript inputs are signed with their path')

    const privateKey = privateKeys.get(utxo.spend.publicKey)

    if (!privateKey) throw new Error(`No private key for ${describeInput(inputIndex, utxo)}`)

    signInput(transaction, inputIndex, utxo, privateKey)
  }

  transaction.finalize()

  return { transactionHex: hex.encode(transaction.extract()), txid: transaction.id }
}

// Finalizes a plan with signatures made elsewhere. Each must come from the input's own key, cover
// the whole transaction and verify against this plan's own sighash, so whatever carried them can't
// change what they spend or pay.
export function finalizeWithSignatures(
  plan: TransactionPlan,
  signatures: readonly InputSignature[],
  network: BitcoinNetwork,
): SignedTransaction {
  const transaction = checkedTransaction(plan, plan.psbtBase64, network)
  const byInput = new Map(signatures.map((entry) => [entry.inputIndex, entry]))
  const scripts = plan.inputs.map((utxo) => hex.decode(utxo.scriptPubKey))
  const amounts = plan.inputs.map((utxo) => utxo.value)

  if (byInput.size !== signatures.length) throw new Error('One input has two signatures')
  if (byInput.size !== plan.inputs.length) throw new Error('Every input needs one signature')

  for (const [inputIndex, utxo] of plan.inputs.entries()) {
    const entry = byInput.get(inputIndex)

    if (!entry) throw new Error(`No signature for ${describeInput(inputIndex, utxo)}`)

    addCheckedSignature(transaction, utxo, entry, scripts, amounts)
  }

  transaction.finalize()

  return { transactionHex: hex.encode(transaction.extract()), txid: transaction.id }
}

// A signature made elsewhere, by the coin's own key with the sighash Saffron chose, over this
// transaction: scripts and amounts are every input's coin, which a Taproot signature commits to.
// Without a sighash, SIGHASH_ALL, or SIGHASH_DEFAULT on Taproot.
export function addCheckedSignature(
  transaction: Transaction,
  utxo: WalletUtxo,
  { inputIndex, publicKey, signature }: InputSignature,
  scripts: Uint8Array[],
  amounts: bigint[],
  sighashType: number | null = null,
): void {
  const { spend } = utxo
  const description = describeInput(inputIndex, utxo)
  const signatureBytes = hex.decode(signature)

  if (spend.kind !== 'key') throw new Error(`${description} is a miniscript coin`)

  const ownKey = hex.decode(spend.publicKey)

  if (spend.scriptType === 'p2wpkh') {
    const sighashByte = sighashType ?? SigHash.ALL
    const sighash = transaction.preimageWitnessV0(
      inputIndex,
      p2pkh(ownKey).script,
      sighashByte,
      utxo.value,
    )
    const verifies =
      publicKey === spend.publicKey &&
      signatureBytes.at(-1) === sighashByte &&
      secp256k1.verify(signatureBytes.subarray(0, -1), sighash, ownKey, {
        prehash: false,
        format: 'der',
      })

    if (!verifies) throw new Error(`The signature for ${description} doesn't verify`)

    transaction.updateInput(inputIndex, { partialSig: [[ownKey, signatureBytes]] })
    return
  }

  if (spend.scriptType === 'p2tr') {
    const sighashByte = sighashType ?? SigHash.DEFAULT
    const sighash = transaction.preimageWitnessV1(inputIndex, scripts, sighashByte, amounts)
    const outputKey = scripts[inputIndex]?.subarray(2) ?? new Uint8Array()
    // A signature with the default sighash adds no byte; any other ends with its sighash.
    const length =
      sighashByte === SigHash.DEFAULT ? schnorrSignatureLength : schnorrSignatureLength + 1
    const verifies =
      publicKey === hex.encode(outputKey) &&
      signatureBytes.length === length &&
      (length === schnorrSignatureLength || signatureBytes.at(-1) === sighashByte) &&
      schnorr.verify(signatureBytes.subarray(0, schnorrSignatureLength), sighash, outputKey)

    if (!verifies) throw new Error(`The signature for ${description} doesn't verify`)

    transaction.updateInput(inputIndex, { tapKeySig: signatureBytes })
    return
  }

  throw new Error(`${description} isn't a SegWit or Taproot coin`)
}

// The checks a miniscript plan passes again right before the seed signs it. The engine's digests
// must then be of the transaction this returns the txid of.
export function scriptPlanTxid(plan: TransactionPlan, network: BitcoinNetwork): string {
  return checkedPlanTransaction(plan, plan.psbtBase64, network).id
}

// Signs each input's digest once with each key given for it, by the key's position in the
// wallet. The engine computed every digest in one pass, and checks each signature after.
export function signScriptHashes(
  hashes: readonly ScriptSigningHash[],
  keysByInput: readonly ReadonlyMap<number, Uint8Array>[],
): ScriptSignature[] {
  if (keysByInput.length !== hashes.length) throw new Error('Every input needs its signing keys')

  return hashes.flatMap((signing, at) => {
    const keys = keysByInput[at]

    if (!keys || keys.size === 0) throw new Error(`No keys for input ${signing.input}`)

    return [...keys].map(([key, privateKey]) => ({
      input: signing.input,
      key,
      signature: hex.encode(signHash(signing, privateKey)),
    }))
  })
}

function signHash(signing: ScriptSigningHash, privateKey: Uint8Array): Uint8Array {
  const hash = hex.decode(signing.hash)

  switch (signing.kind) {
    case 'ecdsa':
      return concatBytes(
        secp256k1.sign(hash, privateKey, { prehash: false, format: 'der' }),
        Uint8Array.of(SigHash.ALL),
      )
    case 'schnorr':
      return schnorr.sign(hash, privateKey)
    case 'key-path': {
      const tweaked = taprootTweakPrivKey(privateKey, hex.decode(signing.merkleRoot))

      try {
        return schnorr.sign(hash, tweaked)
      } finally {
        tweaked.fill(0)
      }
    }
  }
}

function checkedTransaction(
  plan: TransactionPlan,
  psbtBase64: string,
  network: BitcoinNetwork,
): Transaction {
  const transaction = checkedPlanTransaction(plan, psbtBase64, network)

  assertPreviousTransactions(transaction, plan.inputs, plan.fundingBase64)

  return transaction
}

// Every check but the funding transactions'. A miniscript plan's PSBT never leaves Saffron, so
// its signer reads and checks each funding transaction once instead (checkPreviousTransactions):
// a portal transaction's for its window, a send's right before it signs.
function checkedPlanTransaction(
  plan: TransactionPlan,
  psbtBase64: string,
  network: BitcoinNetwork,
): Transaction {
  if (plan.network !== network.name) {
    throw new Error(`Plan is for ${plan.network}, not ${network.name}`)
  }

  if (plan.fee !== sumValues(plan.inputs) - sumValues(plan.outputs)) {
    throw new Error('Plan fee does not match its inputs and outputs')
  }

  const transaction = Transaction.fromPSBT(base64.decode(psbtBase64))

  assertTransactionMatches(transaction, plan.inputs, plan.outputs, network)
  assertSatFlow(plan.inputs, plan.outputs)
  assertPlanPlacements(plan.inputs, plan.outputs, plan.placements)

  return transaction
}

function signInput(
  transaction: Transaction,
  inputIndex: number,
  utxo: WalletUtxo,
  privateKey: Uint8Array,
): void {
  const description = describeInput(inputIndex, utxo)

  try {
    if (transaction.signIdx(privateKey, inputIndex)) return
  } catch (error) {
    throw new Error(`Could not sign ${description}`, { cause: error })
  }

  throw new Error(`Could not sign ${description}`)
}

function describeInput(inputIndex: number, utxo: WalletUtxo): string {
  return `input ${inputIndex} (${outpointOf(utxo)})`
}
