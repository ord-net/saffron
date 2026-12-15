import {
  addressForScriptType,
  type BitcoinNetwork,
  createMnemonic,
  createStandardAccount,
  fingerprintPattern,
  isValidMnemonic,
  type MnemonicWordCount,
  masterFingerprint,
  mnemonicToSeed,
  networks,
  normalizeMnemonic,
  parsePrivateKey,
  type ScriptType,
  singleAddressScriptTypes,
} from '@saffron/core'
import type { LedgerAccountKeys } from '@saffron/ledger'
import { maximumWalletNameLength, walletNameTooLongMessage } from '@saffron/miniscript'
import { hex } from '@scure/base'
import { buildNetwork } from '../../config/network'
import type { LedgerWalletKeys, WalletNetwork, WalletSummary } from '../../shared/wallet-types'
import { forgetAddressScans } from '../state/address-scan-store'
import { forgetSnapshots } from '../state/snapshot-store'
import {
  loadWalletState,
  removeWalletSecret,
  saveWalletSecret,
  updateWalletState,
} from '../state/state-store'
import {
  type AccountKeys,
  hasWallet,
  type MnemonicWalletRecord,
  otherNetworkMessage,
  summarizeWallet,
  type WalletRecord,
  type WalletState,
  withoutWallet,
} from '../state/wallet-state'
import { forgetLastReads } from './address-history'
import { chainClients } from './chain-clients'
import { deviceAccountKeys, storedAccountKeys } from './ledger-keys'
import { withSeed } from './seed-access'
import { LockedError, requireSameSession, watchForLock } from './session'
import { forgetWalletTotals } from './wallet-totals'

export type MnemonicImport = { name: string; mnemonic: string; passphrase: string }

export type PrivateKeyImport = { name: string; privateKey: string; scriptType: ScriptType | null }

export type LedgerImport = { name: string; network: WalletNetwork; keys: LedgerAccountKeys }

const removalListeners = new Set<() => void>()

export function onWalletRemoved(listener: () => void): void {
  removalListeners.add(listener)
}

export function generateMnemonic(wordCount: MnemonicWordCount): string {
  return createMnemonic(wordCount)
}

export function validateImport(source: { mnemonic: string } | { privateKey: string }): void {
  if ('privateKey' in source) {
    parsePrivateKey(source.privateKey).privateKey.fill(0)
    return
  }

  if (!isValidMnemonic(source.mnemonic)) throw new Error('This recovery phrase is not valid')
}

export async function requireActiveWallet(): Promise<WalletRecord> {
  return (await requireActiveWalletState()).record
}

// The active wallet and the state it was read from, in one read.
export async function requireActiveWalletState(): Promise<{
  state: WalletState
  record: WalletRecord
}> {
  const state = await loadWalletState()
  const record = state.wallets.find((wallet) => wallet.id === state.activeWalletId)

  if (!record) throw new Error('Add a wallet first')

  return { state, record }
}

// Records saved before master fingerprints were kept on recovery phrases get theirs once unlocked.
export async function ensureSeedFingerprints(state: WalletState): Promise<WalletState> {
  const missing = state.wallets.filter(
    (wallet): wallet is MnemonicWalletRecord => wallet.kind === 'mnemonic' && !wallet.fingerprint,
  )

  if (missing.length === 0) return state

  const lockedSince = watchForLock()
  const fingerprints = new Map<string, string>()

  for (const wallet of missing) {
    fingerprints.set(wallet.id, await withSeed(wallet.id, masterFingerprint))

    if (lockedSince()) throw new LockedError()
  }

  return updateWalletState((current) => {
    if (lockedSince()) throw new LockedError()

    let changed = false
    const wallets = current.wallets.map((wallet) => {
      if (wallet.kind !== 'mnemonic' || wallet.fingerprint) return wallet

      const fingerprint = fingerprints.get(wallet.id)

      if (!fingerprint) return wallet

      changed = true

      return { ...wallet, fingerprint }
    })

    if (!changed) return { state: current, result: current, unchanged: true }

    const next = { ...current, wallets }

    return { state: next, result: next }
  })
}

export async function addMnemonicWallet(options: MnemonicImport): Promise<WalletSummary> {
  if (!isValidMnemonic(options.mnemonic)) throw new Error('This recovery phrase is not valid')

  const lockedSince = watchForLock()
  const mnemonic = normalizeMnemonic(options.mnemonic)
  const seed = await mnemonicToSeed(mnemonic, options.passphrase)
  const { mainnet, regtest } = networks
  const fingerprint = masterFingerprint(seed)
  const accounts: MnemonicWalletRecord['accounts'] = {
    [mainnet.coinType]: accountKeys(seed, mainnet),
    [regtest.coinType]: accountKeys(seed, regtest),
  }

  seed.fill(0)

  const state = await loadWalletState()
  const ordinalsKey = accounts[mainnet.coinType].ordinalsExtendedPublicKey
  const duplicate = state.wallets.find(
    (wallet) =>
      (wallet.kind === 'mnemonic' &&
        wallet.accounts[mainnet.coinType].ordinalsExtendedPublicKey === ordinalsKey) ||
      (wallet.kind === 'ledger' &&
        wallet.accounts.ordinalsExtendedPublicKey ===
          accounts[networks[wallet.network].coinType].ordinalsExtendedPublicKey),
  )

  if (duplicate) throw new Error(`This wallet is already added as ${duplicate.name}`)

  const record: WalletRecord = {
    id: crypto.randomUUID(),
    name: walletName(options.name, state),
    kind: 'mnemonic',
    fingerprint,
    accounts,
  }

  await saveWalletSecret(
    record.id,
    {
      kind: 'mnemonic',
      mnemonic,
      passphrase: options.passphrase,
    },
    lockedSince,
  )

  return addRecord(record, lockedSince)
}

export async function addPrivateKeyWallet(options: PrivateKeyImport): Promise<WalletSummary> {
  const imported = parsePrivateKey(options.privateKey)

  try {
    const publicKey = hex.encode(imported.publicKey)
    const lockedSince = watchForLock()
    const scriptType = options.scriptType ?? (await detectScriptType(imported.publicKey))

    // The script type is read from the network, which leaves time for a reset and another vault's
    // unlock: the key was given to the vault that was open.
    requireSameSession(lockedSince)

    const state = await loadWalletState()
    const duplicate = state.wallets.find(
      (wallet) =>
        wallet.kind === 'private-key' &&
        wallet.publicKey === publicKey &&
        wallet.scriptType === scriptType,
    )

    if (duplicate) throw new Error(`This key is already added as ${duplicate.name}`)

    const record: WalletRecord = {
      id: crypto.randomUUID(),
      name: walletName(options.name, state),
      kind: 'private-key',
      publicKey,
      scriptType,
    }

    await saveWalletSecret(
      record.id,
      {
        kind: 'private-key',
        privateKeyHex: hex.encode(imported.privateKey),
      },
      lockedSince,
    )

    return addRecord(record, lockedSince)
  } finally {
    imported.privateKey.fill(0)
  }
}

// The page read the keys for one network, which must be the one Saffron runs.
export async function addLedgerWallet({
  name,
  network,
  keys,
}: LedgerImport): Promise<WalletSummary> {
  if (network !== buildNetwork()) throw new Error(otherNetworkMessage)

  if (!fingerprintPattern.test(keys.fingerprint)) throw new Error('This Ledger sent no fingerprint')

  const lockedSince = watchForLock()
  const accounts = storedAccountKeys(keys, network)
  const { coinType } = networks[network]
  const state = await loadWalletState()
  const duplicate = state.wallets.find(
    (wallet) =>
      (wallet.kind === 'ledger' &&
        wallet.network === network &&
        wallet.accounts.ordinalsExtendedPublicKey === accounts.ordinalsExtendedPublicKey) ||
      (wallet.kind === 'mnemonic' &&
        wallet.accounts[coinType].ordinalsExtendedPublicKey === accounts.ordinalsExtendedPublicKey),
  )

  if (duplicate?.kind === 'ledger') {
    throw new Error(
      `This Ledger is already in Saffron as ${duplicate.name}, and Saffron can reach it again.`,
    )
  }
  if (duplicate) throw new Error(`This wallet is already added as ${duplicate.name}`)

  const record: WalletRecord = {
    id: crypto.randomUUID(),
    name: walletName(name, state),
    kind: 'ledger',
    network,
    fingerprint: keys.fingerprint,
    accounts,
  }

  return addRecord(record, lockedSince)
}

export async function activeLedgerKeys(): Promise<LedgerWalletKeys> {
  const record = await requireActiveWallet()

  if (record.kind !== 'ledger') throw new Error('This wallet is not on a Ledger')

  return { network: record.network, keys: deviceAccountKeys(record) }
}

export async function selectWallet(walletId: string): Promise<void> {
  await updateWalletState((state) => {
    if (!hasWallet(state, walletId)) throw new Error('Unknown wallet')

    return { state: { ...state, activeWalletId: walletId }, result: undefined }
  })
}

export async function renameWallet(walletId: string, name: string): Promise<void> {
  const trimmed = name.trim()

  if (!trimmed) throw new Error('Enter a wallet name')
  if (trimmed.length > maximumWalletNameLength) throw new Error(walletNameTooLongMessage)

  await updateWalletState((state) => {
    if (!hasWallet(state, walletId)) throw new Error('Unknown wallet')

    return {
      state: {
        ...state,
        wallets: state.wallets.map((wallet) =>
          wallet.id === walletId ? { ...wallet, name: trimmed } : wallet,
        ),
      },
      result: undefined,
    }
  })
}

export async function removeWallet(walletId: string): Promise<void> {
  await updateWalletState((state) => {
    if (
      state.wallets.some(
        (wallet) => wallet.kind === 'miniscript' && wallet.parentWalletId === walletId,
      )
    ) {
      throw new Error('Remove the miniscript wallets that belong to this wallet first')
    }

    const wallets = state.wallets.filter((wallet) => wallet.id !== walletId)
    const accountStates = withoutWallet(state.accountStates, walletId)
    const activeWalletId =
      state.activeWalletId === walletId ? (wallets[0]?.id ?? null) : state.activeWalletId

    return { state: { ...state, wallets, accountStates, activeWalletId }, result: undefined }
  })

  for (const listener of removalListeners) listener()

  await removeWalletSecret(walletId)
  await forgetSnapshots([walletId])
  await forgetLastReads()
  await forgetAddressScans(walletId)
  await forgetWalletTotals(walletId)
}

async function addRecord(record: WalletRecord, lockedSince: () => boolean): Promise<WalletSummary> {
  await updateWalletState((state) => {
    requireSameSession(lockedSince)

    return {
      state: { ...state, wallets: [...state.wallets, record], activeWalletId: record.id },
      result: undefined,
    }
  })

  return summarizeWallet(record)
}

function accountKeys(seed: Uint8Array, network: BitcoinNetwork): AccountKeys {
  const { network: _network, ...keys } = createStandardAccount(seed, network)

  return keys
}

async function detectScriptType(publicKey: Uint8Array): Promise<ScriptType> {
  const { network, esplora } = await chainClients(buildNetwork())
  const counts = await Promise.all(
    singleAddressScriptTypes.map((scriptType) =>
      esplora.addressTransactionCount(addressForScriptType(publicKey, scriptType, network)),
    ),
  )
  const mostUsed = counts.indexOf(Math.max(...counts))

  if ((counts[mostUsed] ?? 0) === 0) return 'p2tr'

  return singleAddressScriptTypes[mostUsed] ?? 'p2tr'
}

// Every name fits a miniscript backup file, which carries it to other cosigners and devices.
export function walletName(requested: string, state: WalletState): string {
  const trimmed = requested.trim()

  if (trimmed.length > maximumWalletNameLength) throw new Error(walletNameTooLongMessage)
  if (trimmed) return trimmed

  // After a wallet is removed, the count alone would name a second Wallet 2.
  const taken = new Set(state.wallets.map((wallet) => wallet.name))
  let number = state.wallets.length + 1

  while (taken.has(`Wallet ${number}`)) number += 1

  return `Wallet ${number}`
}
