import { SigHash } from '@scure/btc-signer'
import { SigHashNames, SignatureHash } from '@scure/btc-signer/transaction.js'

// What Saffron's signature on a site's input commits to. whole: every input and output
// (SIGHASH_DEFAULT on Taproot, or ALL). listing: its own input and the output at its index
// (SINGLE|ANYONECANPAY), so anyone can take the coin by paying that output, as marketplaces list.
export type SignatureCommitment = 'whole' | 'listing' | 'partial'

export const sighashMessages = {
  defaultOutsideTaproot: 'SIGHASH_DEFAULT is for Taproot inputs only.',
  unknown: "Saffron doesn't know this sighash type.",
} as const

// A Taproot signature with the default sighash, which adds no byte.
export const schnorrSignatureLength = 64

// A whole-transaction Taproot signature's sighash type: 64 bytes with SIGHASH_DEFAULT, or 65 ending
// in SIGHASH_ALL.
export function taprootSighashType(signature: Uint8Array): number | undefined {
  if (signature.length === schnorrSignatureLength) return SigHash.DEFAULT
  if (signature.length === schnorrSignatureLength + 1 && signature.at(-1) === SigHash.ALL) {
    return SigHash.ALL
  }

  return undefined
}

export function defaultSighash(taproot: boolean): number {
  return taproot ? SigHash.DEFAULT : SigHash.ALL
}

// The commitment of a signature with this sighash type, or why Saffron refuses it.
export function sighashCommitment(
  sighashType: number,
  taproot: boolean,
): SignatureCommitment | string {
  if (sighashType === SigHash.DEFAULT)
    return taproot ? 'whole' : sighashMessages.defaultOutsideTaproot
  if (sighashType === SigHash.ALL) return 'whole'
  if (sighashType === SigHash.SINGLE_ANYONECANPAY) return 'listing'
  if (
    sighashType === SigHash.NONE ||
    sighashType === SigHash.NONE_ANYONECANPAY ||
    sighashType === SigHash.SINGLE ||
    sighashType === SigHash.ALL_ANYONECANPAY
  )
    return 'partial'

  return sighashMessages.unknown
}

// A partial PSBT can contain signatures with different scopes. Describe each scope on its own:
// the site can keep one signature even if it discards the others.
export function sighashOutputScope(sighash: number): 'all' | 'single' | 'none' {
  if (sighash === SigHash.SINGLE || sighash === SigHash.SINGLE_ANYONECANPAY) return 'single'
  if (sighash === SigHash.NONE || sighash === SigHash.NONE_ANYONECANPAY) return 'none'
  return 'all'
}

export function signsAllInputs(sighash: number): boolean {
  return (sighash & SignatureHash.ANYONECANPAY) === 0
}

export function partialSignatureEntries(
  signing: { index: number; sighashType: number }[],
): { notice: string; danger: boolean }[] {
  const groups = new Map<number, number[]>()
  for (const { index, sighashType } of signing) {
    const indexes = groups.get(sighashType)
    if (indexes) indexes.push(index)
    else groups.set(sighashType, [index])
  }
  return [...groups].map(([sighash, indexes]) => {
    const inputs = `${indexes.length === 1 ? 'Input' : 'Inputs'} ${indexes.join(', ')}`
    const scope = sighashOutputScope(sighash)
    const output =
      scope === 'all'
        ? 'all outputs'
        : scope === 'single'
          ? 'only the matching output'
          : 'no outputs'
    const name = String(SigHashNames[sighash]).replace('_ANYONECANPAY', '|ANYONECANPAY')
    const input = signsAllInputs(sighash) ? 'all input outpoints' : 'only its own input'
    const risk =
      scope === 'none'
        ? ' The recipient and amount can both change.'
        : scope === 'single'
          ? ' Other outputs can change.'
          : ''
    const mutableInputs = signsAllInputs(sighash) ? '' : ' Other inputs can be added or removed.'
    return {
      notice: `${inputs} (${name}). Each signature commits to ${input} and ${output}.${risk}${mutableInputs}`,
      danger: scope === 'none',
    }
  })
}

export function partialSignatureNotices(
  signing: { index: number; sighashType: number }[],
): string[] {
  return partialSignatureEntries(signing).map(({ notice }) => notice)
}
