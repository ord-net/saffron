import {
  type BitcoinNetwork,
  freeChangeIndex,
  networks,
  type ScriptType,
  type StandardAccount,
} from '@saffron/core'
import { buildNetwork } from '../../config/network'
import type {
  AddressBookEntry,
  BackupStep,
  WalletNetwork,
  WalletSummary,
} from '../../shared/wallet-types'
import { singleAddress, walletLayout } from '../services/wallet-addresses'
import { previouslySkippedReceiveIndexes } from './address-indexes'

export type AccountKeys = Omit<StandardAccount, 'network'>

type StoredWallet = Pick<WalletSummary, 'id' | 'name'>

// Mainnet has its own account, and every test network shares the other one.
export type MnemonicWalletRecord = StoredWallet & {
  kind: 'mnemonic'
  // Master key fingerprint, 8 lowercase hex characters; absent on records saved before it was kept.
  fingerprint?: string
  accounts: Record<BitcoinNetwork['coinType'], AccountKeys>
  // The next BIP87 account to offer as a miniscript key. It only grows, so no key is reused.
  nextMiniscriptAccount?: number
}

export type PrivateKeyWalletRecord = StoredWallet & {
  kind: 'private-key'
  publicKey: string
  scriptType: ScriptType
}

// A subwallet of a seed. It holds no secret: the seed signs for its local keys.
export type MiniscriptWalletRecord = StoredWallet & {
  kind: 'miniscript'
  parentWalletId: string
  network: WalletNetwork
  descriptor: string // canonical, with its checksum
  keyNames?: string[] // by position in the descriptor's keys; absent when nothing named them
  localKeys: number[] // positions in the descriptor's keys that the parent seed holds
  inviteLink?: string | null // opens the wallet at its portal, once a portal handed it over
  createdAtHeight: number
  backupOfferedAt: number | null // the backup file was last handed to the popup to save
  backupExportedAt: number | null // the user confirmed the file was saved
}

// A standard wallet whose keys stay on a Ledger. Saffron keeps the device's fingerprint and its two
// account keys, and holds no secret.
export type LedgerWalletRecord = StoredWallet & {
  kind: 'ledger'
  network: WalletNetwork // the Bitcoin app the keys came from runs one network
  fingerprint: string
  accounts: AccountKeys
}

export type WalletRecord =
  | MnemonicWalletRecord
  | PrivateKeyWalletRecord
  | MiniscriptWalletRecord
  | LedgerWalletRecord

// A send Saffron built and broadcast, which only it may speed up or cancel: a transaction that
// merely spends the wallet's coins may be a site's, or another app's on the same keys.
export type SentTransaction = {
  txid: string
  change: number | null // the output paying the wallet's change, always the last
  paysFor?: string // the unconfirmed transaction a child pays for too
  // A replacement took its place. Esplora may list it a moment longer, and it gets no bump.
  replaced?: boolean
  // Its fee took SATS of a coin that may carry assets, which a cancel returns whole.
  feeTookAssetSats?: boolean
}

export const sentLimit = 100

export type AccountState = {
  // A sync has read this account's addresses at least once.
  scanned: boolean
  scannedReceiveThrough: number // The last receive index a completed discovery checked.
  issuedReceiveIndex: number
  legacyIssuedReceiveIndex: number // Last issued index saved before the wallet tracked skips.
  skippedReceiveIndexes: number[] // Skipped indexes, including uncertain issuances in older wallets.
  shownReceiveBridgeIndexes: number[] // Skipped addresses offered by the local Receive list.
  reservedReceiveIndex: number // Older wallets recorded only the highest payout index.
  reservedReceiveIndexes: number[] // Exact receive indexes committed to payouts, in order.
  confirmedReceiveIndex: number // Last confirmed receive address a seed restore can reach.
  confirmedOrdinalsIndex: number // The same for its protected addresses.
  reservedChangeIndex: number
  usedReceiveIndexes: number[]
  usedChangeIndexes: number[]
  usedOrdinalsIndexes: number[] // on a seed's or a Ledger's chain of ordinals addresses
  addedOrdinalsIndexes: number[] // ordinals addresses the user added on that chain, never the first
  chosenOrdinalsIndex: number // the primary ordinals address: the one the wallet uses and gives out
  lockedOutpoints: string[]
  coinLabels: Record<string, string> // by outpoint
  connectedSites: string[] // origins connected to this wallet on this network
  sent: SentTransaction[] // newest last
  stalledInscriptions: string[] // SVGs that drew too long, newest last
}

export type WalletState = {
  version: 3
  wallets: WalletRecord[]
  activeWalletId: string | null
  accountStates: Record<string, AccountState>
  addressBook: Partial<Record<WalletNetwork, AddressBookEntry[]>>
}

export type WalletSecret =
  | { kind: 'mnemonic'; mnemonic: string; passphrase: string }
  | { kind: 'private-key'; privateKeyHex: string }

// Miniscript and Ledger wallets hold keys for one network only, and a build runs one network.
export const otherNetworkMessage = "This wallet's keys are for another network than Saffron runs."

export function emptyWalletState(): WalletState {
  return { version: 3, wallets: [], activeWalletId: null, accountStates: {}, addressBook: {} }
}

export function addressBookFor(state: WalletState, network: WalletNetwork): AddressBookEntry[] {
  return state.addressBook[network] ?? []
}

export function emptyAccountState(): AccountState {
  return {
    scanned: false,
    scannedReceiveThrough: -1,
    issuedReceiveIndex: -1,
    legacyIssuedReceiveIndex: -1,
    skippedReceiveIndexes: [],
    shownReceiveBridgeIndexes: [],
    reservedReceiveIndex: -1,
    reservedReceiveIndexes: [],
    confirmedReceiveIndex: -1,
    confirmedOrdinalsIndex: -1,
    reservedChangeIndex: -1,
    usedReceiveIndexes: [],
    usedChangeIndexes: [],
    usedOrdinalsIndexes: [],
    addedOrdinalsIndexes: [],
    chosenOrdinalsIndex: 0,
    lockedOutpoints: [],
    coinLabels: {},
    sent: [],
    connectedSites: [],
    stalledInscriptions: [],
  }
}

export function accountStateKey(walletId: string, network: BitcoinNetwork['name']): string {
  return `${walletId}:${network}`
}

export function withoutWallet(
  accountStates: WalletState['accountStates'],
  walletId: string,
): WalletState['accountStates'] {
  return Object.fromEntries(
    Object.entries(accountStates).filter(([key]) => !key.startsWith(`${walletId}:`)),
  )
}

export function accountStateFor(
  state: WalletState,
  walletId: string,
  network: WalletNetwork,
): AccountState {
  const stored = state.accountStates[accountStateKey(walletId, network)]
  const account = { ...emptyAccountState(), ...stored }
  if (stored && stored.skippedReceiveIndexes === undefined) {
    account.legacyIssuedReceiveIndex = account.issuedReceiveIndex
    account.skippedReceiveIndexes = previouslySkippedReceiveIndexes(account)
  }
  return account
}

export function hasWallet(state: WalletState, walletId: string): boolean {
  return state.wallets.some((wallet) => wallet.id === walletId)
}

// The first change index nothing holds, past `after` when a plan takes two.
export function nextChangeIndex(accountState: AccountState, after: number | null = null): number {
  return freeChangeIndex(
    accountState.usedChangeIndexes,
    Math.max(accountState.reservedChangeIndex, after ?? -1),
    [],
  )
}

export function summarizeWallet(record: WalletRecord): WalletSummary {
  return {
    id: record.id,
    name: record.name,
    kind: record.kind,
    layout: walletLayout(record),
    ...((record.kind === 'mnemonic' || record.kind === 'ledger') &&
      record.fingerprint && { fingerprint: record.fingerprint }),
    ...(record.kind === 'private-key' && {
      singleAddress: singleAddress(record, networks[buildNetwork()]).address,
    }),
    parentWalletId: record.kind === 'miniscript' ? record.parentWalletId : null,
    backupStep: backupStepOf(record),
  }
}

function backupStepOf(record: WalletRecord): BackupStep | null {
  if (record.kind !== 'miniscript' || !needsBackup(record)) return null

  return record.backupOfferedAt === null ? 'download' : 'confirm'
}

// A miniscript wallet shows no address until its backup is saved: the seed alone can't rebuild it.
export function needsBackup(record: WalletRecord): boolean {
  return record.kind === 'miniscript' && record.backupExportedAt === null
}
