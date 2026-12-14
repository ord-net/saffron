import {
  type AddressChain,
  type AddressRole,
  type BitcoinNetwork,
  type DerivedAddress,
  firstOrdinalsOnly,
  type OutputType,
  type OwnAddress,
  ordinalsAddress,
  outputTypeOf,
  ownAddressEntries,
  parseAddress,
  paymentAddress,
  type Spend,
  type StandardAccount,
  scriptOutput,
  type UsedIndexes,
  type WalletLayout,
} from '@saffron/core'
import { hex } from '@scure/base'
import { derivedAddressesFor } from '../state/derived-addresses'
import {
  type AccountKeys,
  accountStateKey,
  otherNetworkMessage,
  type PrivateKeyWalletRecord,
  type WalletRecord,
} from '../state/wallet-state'
import { derivationPause } from './derivation-slice'
import { miniscriptAddresses } from './miniscript-addresses'

export type WalletAddress = {
  address: string
  scriptPubKey?: string
  role: AddressRole
  spend: Spend
}

export type WalletAddresses = {
  layout: WalletLayout
  // Whether the ordinals lane has addresses after its first: a seed's and a Ledger's do.
  ordinalsChain: boolean
  ordinals: (index: number) => WalletAddress
  payment: (chain: AddressChain, index: number) => WalletAddress
}

const singleAddresses = new Map<string, WalletAddress>()

export async function walletAddresses(
  record: WalletRecord,
  network: BitcoinNetwork,
): Promise<WalletAddresses> {
  switch (record.kind) {
    case 'private-key': {
      const address = singleAddress(record, network)

      return {
        layout: 'single-address',
        ordinalsChain: false,
        ordinals: firstOrdinalsOnly(address),
        payment: () => address,
      }
    }
    case 'mnemonic':
      return standardAddresses(record.id, record.accounts[network.coinType], network)
    case 'ledger':
      if (record.network !== network.name) throw new Error(otherNetworkMessage)

      return standardAddresses(record.id, record.accounts, network)
    case 'miniscript':
      return miniscriptAddresses(record, network)
  }
}

// The addresses of a wallet whose ordinals lane is a chain, a seed's or a Ledger's, read at once
// and without the engine a miniscript wallet's need. Null of any other wallet, and of a Ledger on
// another network.
export function chainAddresses(
  record: WalletRecord,
  network: BitcoinNetwork,
): WalletAddresses | null {
  if (record.kind === 'mnemonic') {
    return standardAddresses(record.id, record.accounts[network.coinType], network)
  }
  if (record.kind === 'ledger' && record.network === network.name) {
    return standardAddresses(record.id, record.accounts, network)
  }

  return null
}

export type AddressTargets =
  | { addresses: ReadonlySet<string>; network: BitcoinNetwork }
  | { outputTypes: ReadonlySet<OutputType> }

// The addresses a wallet knows as its own. A single-address wallet's one address holds its
// inscriptions too, so it reads as the ordinals address.
export async function ownAddressesAtIndexes(
  addresses: WalletAddresses,
  used: UsedIndexes,
  targets?: AddressTargets,
): Promise<(address: string) => OwnAddress | null> {
  if (addresses.layout === 'single-address') {
    const single: OwnAddress = { role: 'ordinals', index: 0, used: true }

    return (address) => (address === addresses.ordinals(0).address ? single : null)
  }

  const exact = targets && 'addresses' in targets ? targets : undefined
  const pending = exact && new Set(exact.addresses)
  const types =
    targets &&
    ('outputTypes' in targets
      ? targets.outputTypes
      : outputTypesOf(targets.addresses, targets.network))
  const entries = ownAddressEntries(
    {
      ordinalsChain: addresses.ordinalsChain,
      ordinals: (index) => addresses.ordinals(index).address,
      payment: (chain, index) => addresses.payment(chain, index).address,
    },
    used,
    (lane) =>
      !types ||
      types.has(
        outputTypeOf(
          (lane === 'ordinals' ? addresses.ordinals(0) : addresses.payment(lane, 0)).spend,
        ),
      ),
  )
  const known = new Map<string, OwnAddress>()
  const pauseIfNeeded = derivationPause()
  for (const [address, own] of entries) {
    if (!pending || pending.delete(address)) known.set(address, own)
    if (pending?.size === 0) break
    const pause = pauseIfNeeded()
    if (pause) await pause
  }
  return (address) => known.get(address) ?? null
}

// A private-key wallet has one key, so one address holds both bitcoin and inscriptions.
export function walletLayout(record: WalletRecord): WalletLayout {
  return record.kind === 'private-key' ? 'single-address' : 'lanes'
}

export function outputTypesOf(
  addresses: Iterable<string>,
  network: BitcoinNetwork,
): Set<OutputType> {
  const types = new Set<OutputType>()

  for (const address of addresses) {
    try {
      types.add(parseAddress(address, network).outputType)
    } catch {
      // Ignore non-standard or other-network addresses.
    }
  }

  return types
}

export function walletMatchesOutputTypes(
  wallet: WalletRecord,
  types: ReadonlySet<OutputType>,
): boolean {
  if (wallet.kind === 'miniscript') {
    if (wallet.descriptor.startsWith('wsh(')) return types.has('p2wsh')
    if (wallet.descriptor.startsWith('tr(')) return types.has('p2tr')
    return types.has('p2wsh') || types.has('p2tr')
  }
  if (wallet.kind === 'private-key') {
    return types.has(wallet.scriptType === 'p2sh-p2wpkh' ? 'p2sh' : wallet.scriptType)
  }

  return types.has('p2wpkh') || types.has('p2tr')
}

function standardAddresses(
  walletId: string,
  keys: AccountKeys,
  network: BitcoinNetwork,
): WalletAddresses {
  const account: StandardAccount = { network, ...keys }
  const addresses = derivedAddressesFor(accountStateKey(walletId, network.name))

  return {
    layout: 'lanes',
    ordinalsChain: true,
    ordinals: (index) =>
      memoized(addresses, `ordinals:${index}`, () =>
        toWalletAddress(ordinalsAddress(account, index), 'ordinals'),
      ),
    payment: (chain, index) =>
      memoized(addresses, `${chain}:${index}`, () =>
        toWalletAddress(paymentAddress(account, chain, index), chain),
      ),
  }
}

export function singleAddress(
  { publicKey, scriptType }: PrivateKeyWalletRecord,
  network: BitcoinNetwork,
): WalletAddress {
  return memoized(singleAddresses, `${network.name}:${scriptType}:${publicKey}`, () => {
    const output = scriptOutput(hex.decode(publicKey), scriptType, network)

    return {
      address: output.address,
      scriptPubKey: hex.encode(output.script),
      role: 'single',
      spend: { kind: 'key', scriptType, publicKey, path: null },
    }
  })
}

function toWalletAddress(derived: DerivedAddress, role: AddressRole): WalletAddress {
  return {
    address: derived.address,
    scriptPubKey: derived.scriptPubKey,
    role,
    spend: {
      kind: 'key',
      scriptType: derived.scriptType,
      publicKey: hex.encode(derived.publicKey),
      path: derived.path,
    },
  }
}

function memoized(
  addresses: Map<string, WalletAddress>,
  key: string,
  derive: () => WalletAddress,
): WalletAddress {
  const existing = addresses.get(key)

  if (existing) return existing

  const derived = derive()

  addresses.set(key, derived)

  return derived
}
