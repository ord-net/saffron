import {
  type BitcoinNetwork,
  isCount,
  readPsbt,
  readRawTransaction,
  type ToSignInput,
} from '@saffron/core'
import { base64, hex } from '@scure/base'
import type { SitePsbtRequest } from '../services/psbt-signing'
import { addressOf, invalidParams, invalidUnless, optionsOf } from './provider-params'

export type PsbtEncoding = 'hex' | 'base64'

export type SitePsbtCall = SitePsbtRequest & { encoding: PsbtEncoding }

export const maximumPsbts = 20
// Bound the inputs and signing options a page can ask the provider to read in one request.
export const maximumPsbtInputs = 2_500
export const maximumToSignInputs = 2_500
export const maximumSighashTypes = 16

const maximumTextLength = 1_000_000
const hexPattern = /^[0-9a-fA-F]+$/
const publicKeyPattern = /^[0-9a-fA-F]{64}(?:[0-9a-fA-F]{2})?$/ // x-only, or 33 bytes compressed

// A PSBT in hex or base64, answered in the same encoding.
export function sitePsbtOf(text: unknown, options: unknown, network: BitcoinNetwork): SitePsbtCall {
  const { psbt, encoding } = decodedPsbtOf(text)
  const transaction = invalidUnless(() => readPsbt(psbt))
  checkPsbtInputCount(transaction.inputsLength)
  const { autoFinalized = true, toSignInputs } = options === undefined ? {} : optionsOf(options)

  if (typeof autoFinalized !== 'boolean') throw invalidParams('autoFinalized must be true or false')

  return {
    psbt,
    transaction,
    encoding,
    finalize: autoFinalized,
    toSign: toSignInputs === undefined ? null : toSignInputsOf(toSignInputs, network),
  }
}

// Enforce the input and toSignInputs ceilings across the whole batch as each PSBT is decoded.
export function sitePsbtsOf(
  psbts: readonly unknown[],
  options: readonly unknown[] | undefined,
  network: BitcoinNetwork,
): SitePsbtCall[] {
  const calls: SitePsbtCall[] = []
  let totalInputs = 0
  let totalToSign = 0

  for (const [position, psbt] of psbts.entries()) {
    const call = sitePsbtOf(psbt, options?.[position], network)
    totalInputs += call.transaction?.inputsLength ?? 0
    checkPsbtInputCount(totalInputs)
    totalToSign += call.toSign?.length ?? 0
    checkSignInputCount(totalToSign)
    calls.push(call)
  }

  return calls
}

export function decodedPsbtOf(text: unknown): { psbt: Uint8Array; encoding: PsbtEncoding } {
  if (typeof text !== 'string' || text.length === 0 || text.length > maximumTextLength) {
    throw invalidParams(`Pass a PSBT in hex or base64, at most ${maximumTextLength} characters`)
  }

  const encoding: PsbtEncoding = hexPattern.test(text) ? 'hex' : 'base64'
  const psbt = invalidUnless(() =>
    encoding === 'hex' ? hex.decode(text.toLowerCase()) : base64.decode(text),
  )

  return { psbt, encoding }
}

export function psbtTextOf(psbt: Uint8Array, encoding: PsbtEncoding): string {
  return encoding === 'hex' ? hex.encode(psbt) : base64.encode(psbt)
}

// A raw transaction to broadcast, in hex.
export function rawTransactionOf(text: unknown): string {
  if (typeof text !== 'string' || !hexPattern.test(text) || text.length > maximumTextLength) {
    throw invalidParams(`Pass a raw transaction in hex, at most ${maximumTextLength} characters`)
  }

  const transactionHex = text.toLowerCase()

  invalidUnless(() => readRawTransaction(transactionHex))

  return transactionHex
}

export function checkPsbtInputCount(count: number): void {
  if (count > maximumPsbtInputs) {
    throw invalidParams(`This request spends at most ${maximumPsbtInputs} inputs`)
  }
}

export function checkSignInputCount(count: number): void {
  if (count > maximumToSignInputs) {
    throw invalidParams(`toSignInputs names at most ${maximumToSignInputs} inputs`)
  }
}

// Saffron signs its coins on their key path, so it refuses the options for any other signer.
// The window's refusal of an input names the address or key the site gave for it, so each must be
// one before a window opens.
function toSignInputsOf(value: unknown, network: BitcoinNetwork): ToSignInput[] {
  if (!Array.isArray(value)) throw invalidParams('toSignInputs must be a list')
  checkSignInputCount(value.length)

  return value.map((entry, position) => {
    const {
      index,
      address,
      publicKey,
      sighashTypes,
      useTweakedSigner,
      disableTweakSigner,
      tapLeafHashToSign,
    } = optionsOf(entry)

    if (!isCount(index)) {
      throw invalidParams(`toSignInputs ${position} needs an input index`)
    }

    const signer =
      address === undefined
        ? null
        : addressOf(address, network, `toSignInputs ${position} names no Bitcoin address`)

    if (
      publicKey !== undefined &&
      (typeof publicKey !== 'string' || !publicKeyPattern.test(publicKey))
    ) {
      throw invalidParams(
        `toSignInputs ${position} has a public key that isn't 32 or 33 bytes of hex`,
      )
    }
    if (Array.isArray(sighashTypes) && sighashTypes.length > maximumSighashTypes) {
      throw invalidParams(
        `toSignInputs ${position} lists more than ${maximumSighashTypes} sighashTypes`,
      )
    }
    if (
      sighashTypes !== undefined &&
      (!Array.isArray(sighashTypes) ||
        !sighashTypes.every((type) => Number.isInteger(type) && type >= 0 && type <= 0xff))
    ) {
      throw invalidParams(`toSignInputs ${position} has sighashTypes that aren't sighash bytes`)
    }
    if (
      disableTweakSigner === true ||
      useTweakedSigner === false ||
      tapLeafHashToSign !== undefined
    ) {
      throw invalidParams('Saffron signs its coins on their key path only')
    }

    return {
      index,
      ...(signer === null ? {} : { address: signer }),
      ...(publicKey === undefined ? {} : { publicKey: publicKey.toLowerCase() }),
      ...(sighashTypes === undefined ? {} : { sighashTypes: sighashTypes as number[] }),
    }
  })
}
