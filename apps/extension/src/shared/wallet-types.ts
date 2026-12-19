import type { ChainEndpoints, CollectionSummary } from '@saffron/chain'
import type {
  AddressRole,
  AddressScanRange,
  AssetRiskOutcome,
  NetworkName,
  PlannedOutput,
  ProtectionReason,
  RelativeLock,
  WalletLayout,
} from '@saffron/core'
import type { LedgerAccountKeys, StandardLane } from '@saffron/ledger'
import type { HashLock } from '@saffron/miniscript'
import type { ScriptContext, SpendConditions } from '@saffron/ui'
import type { PasskeyEnvelope } from '@saffron/vault'
import type { AutoLock } from './auto-lock'
import type { Surface } from './surface'

export type WalletNetwork = Extract<NetworkName, 'mainnet' | 'regtest'>

export type WalletKind = 'mnemonic' | 'private-key' | 'miniscript' | 'ledger'

export type WalletSummary = {
  id: string
  name: string
  kind: WalletKind
  layout: WalletLayout
  fingerprint?: string // master key fingerprint of a recovery phrase or Ledger wallet
  singleAddress?: string // a private-key wallet's address on the build's network
  parentWalletId: string | null // the seed a miniscript wallet belongs to
  backupStep: BackupStep | null // a miniscript wallet shows no address until its backup is saved
}

// Download the backup file, then confirm it was saved; the step outlives the popup.
export type BackupStep = 'download' | 'confirm'

// A miniscript wallet's policy in one line, as its details show it, and whether its seed spends
// alone or cosigns, which Home's dock asks.
export type MiniscriptPolicySummary = {
  summary: string
  canSpendAlone: boolean
  cosigns: boolean // the seed signs a path it can't complete alone, with cosigners in the portal
}

// What a miniscript wallet is: its script with the keys named, who can spend, and its keys.
export type MiniscriptDetails = {
  parentName: string // the recovery phrase wallet it was added under
  context: ScriptContext
  policySummary: string
  signs: boolean // that recovery phrase signs at least one path, alone or with cosigners
  portalLinked: boolean // whether the wallet has a portal invite link
  script: string // the descriptor's template, each key written as its name
  descriptor: string
  checksum: string
  keyNames: string[] // by position in the descriptor's keys
  keys: { position: number; expression: string; yours: boolean }[] // unspendable keys left out
  paths: SpendConditions[]
  heldPaths: number[] // paths meant for several signers that this Saffron completes alone
  soloKeys: SoloKey[] // keys Saffron doesn't hold that can each spend alone
}

// A key Saffron's seeds don't hold, by position, with each path it completes alone: one it spends
// along now is then its only one.
export type SoloKey = { position: number; paths: SoloPath[] }

// What such a path waits for, nothing when all are null or 0. A block height or date the chain has
// passed is no wait.
export type SoloPath = Pick<SpendConditions, 'older' | 'after' | 'hashLocks'>

// A miniscript wallet's backup on chain that a seed's key opens.
export type BackupOnChain = { inscriptionId: string; name: string; text: string }

export type PasskeySummary = Pick<
  PasskeyEnvelope,
  'credentialId' | 'prfSalt' | 'label' | 'createdAt'
>

export type VaultStatus = {
  exists: boolean
  unlocked: boolean
  hasPassword: boolean
  passkeys: PasskeySummary[]
}

export type PasskeyEnrollmentRequest = {
  credentialId: string
  prfSalt: string
  prfOutput: string
  label: string
}

// The password or a passkey, given again for a step that shows a secret.
export type IdentityProof = { password: string } | { credentialId: string; prfOutput: string }

export type RecoveryPhrase = { mnemonic: string; hasPassphrase: boolean }

export type Settings = {
  // The one network the build runs (`buildNetwork`), whatever is stored as one: `loadSettings`.
  network: WalletNetwork
  autoLockMinutes: AutoLock
  toolbarOpens: Surface
  // Only endpoints the user set; a network without an entry uses the built-in ones.
  endpoints: Partial<Record<WalletNetwork, ChainEndpoints>>
  // The portals the user trusted by signing in there, besides Saffron's own, and the one that
  // opens a wallet that isn't at a portal yet: Saffron's own when null.
  trustedPortals: string[]
  defaultPortal: string | null
  // Whether Saffron asks its collections API about the wallet's inscriptions.
  collections: boolean
  // Which ordinals addresses' inscriptions Home lists: the primary one's, or every one's.
  inscriptionAddresses: InscriptionAddresses
}

export const inscriptionAddressChoices = ['primary', 'all'] as const

export type InscriptionAddresses = (typeof inscriptionAddressChoices)[number]

export type SnapshotUtxo = {
  outpoint: string
  value: string
  address: string
  role: AddressRole
  confirmations: number
  pending: boolean
  inscriptionCount: number
  strayBitcoin: boolean // plain bitcoin on the ordinals address
  plain: boolean // confirmed bitcoin no rule protects, which a bump may spend alone: what Combine coins takes
  protectionReasons: ProtectionReason[]
  opensIn: RelativeLock | null // until another spend path can move it
  openingDue: boolean // within the notice, when Home warns and offers a refresh
}

export type SnapshotInscription = {
  id: string
  number: number | null
  contentType: string | null
  outpoint: string
  postage: string
  address: string
  protected: boolean
  contentUrl: string
  previewUrl: string | null
  parents: string[] // as ord lists them, none until its number is read
}

// A collection the wallet holds inscriptions of, as the collections API described it. `value` is
// what they are worth at its floor, in SATS, or null when it has none.
export type CollectionGroup = CollectionSummary & { count: number; value: string | null }

// The wallet's inscriptions by collection, as Saffron's collections API last answered.
export type SnapshotCollections = {
  version: string // the API's, under which `members` hold
  asOf: number // the catalog's: every floor was read then or later, in Unix seconds
  readAt: number // when Saffron last asked
  failure: string | null // why that read failed, and null when it worked
  // Each inscription asked about, by ID, with its collection's slug or null for none. One not here
  // hasn't been asked about.
  members: Record<string, string | null>
  groups: CollectionGroup[]
  total: string // of the groups' values, in SATS
  unchecked: number // inscriptions the wallet holds that aren't in `members`
}

export type ActivityEntry = {
  txid: string
  netValue: string
  confirmations: number
  blockHeight: number | null
  blockTime: number | null
  bump: PendingBump | null // how Saffron can bump a pending one
}

// How many transactions a sync lists, and how many more each Load more adds.
export const activityPageSize = 50

// The wallet's newest transactions, and whether it has older ones than these.
export type ActivityList = { activity: ActivityEntry[]; more: boolean }

// A pending transaction Saffron can bump, at the rate it pays now: a send it built, sped up by a
// replacement, and cancelled when it pays anyone outside the wallet; or one paying the wallet, sped
// up with a child. A child of Saffron's pays its rate together with its parent while that waits.
export type PendingBump = {
  feeRate: number
  withParent: boolean
  speedUp: Exclude<StuckBump, 'cancel'>
  cancellable: boolean
}

export type Balances = {
  total: string
  available: string
  pending: string
  protected: string
}

// Coins of a miniscript wallet that another spend path can move soon (`withinOpeningNotice`).
export type RefreshNotice = {
  value: string
  coinCount: number
  keptCount: number // of them, coins Send keeps (inscriptions, the ordinals address, locks)
  soonest: RelativeLock
  pathIndex: number | null // the path this seed refreshes them along alone
  holdsRefreshKey: boolean // whether this seed signs on any path that refreshes them
}

// A sealed snapshot of another format is dropped unread. Bump it whenever WalletSnapshot, or a type
// in it, changes shape or meaning; the snapshot store's tests catch a shape change.
export const snapshotFormat = 15

export type WalletSnapshot = {
  walletId: string
  network: WalletNetwork
  syncedAt: number
  tipHeight: number
  tipMedianTime: number
  balances: Balances
  utxos: SnapshotUtxo[]
  inscriptions: SnapshotInscription[]
  activity: ActivityEntry[]
  moreActivity: boolean // the wallet has older transactions than these, which Load more reads
  refresh: RefreshNotice | null
  collections: SnapshotCollections | null // null until the collections API is asked
  miniscriptPolicy: MiniscriptPolicySummary | null
}

export type AppState = {
  vault: VaultStatus
  settings: Settings
  wallets: WalletSummary[]
  activeWalletId: string | null
  snapshot: WalletSnapshot | null
  coinLabels: Record<string, string> // the active wallet's, on this network, by outpoint
  stalledInscriptions: string[] // SVGs that drew too long: the active wallet's, on this network
  // The active wallet's primary ordinals address on this network, where its lane has several:
  // null of a wallet with one ordinals address.
  primaryOrdinalsAddress: string | null
  addressBook: AddressBookEntry[]
}

export type AddressBookEntry = {
  id: string
  name: string
  bitcoinAddress: string | null
  ordinalsAddress: string | null
  createdAt: number
}

export type AddressBookSave = {
  id?: string // present when editing an existing contact
  name: string
  bitcoinAddress: string | null
  ordinalsAddress: string | null
  lookalikeChecked?: boolean
}

export type AddressBookCheck =
  | { kind: 'ok' }
  | { kind: 'own-wallet'; walletName: string }
  | { kind: 'duplicate'; contactName: string }
  | { kind: 'lookalike'; similar: string; similarLabel: string | null; similarIsOwn: boolean }

// What the service worker answers for app.state, unlocks and wallet switches: everything except
// the active wallet's snapshot, which unlocked pages read directly from session storage.
export type RemoteAppState = Omit<AppState, 'snapshot'>

export type ListedOrdinalsAddress = {
  index: number // where it sits on its lane, which Show on Ledger asks the device for
  address: string
  removable: boolean // one the user added and nothing has paid
  unavailable?: true // Beyond the confirmed recovery window.
}

export type ListedPaymentAddress = {
  index: number // where it sits on the payment lane, which Show on Ledger asks the device for
  address: string
  used: boolean // a sync has found a transaction that pays it
  unavailable?: true | 'payout' | 'legacy-reservation' // true beyond the last issuable index.
}

export type ReceiveAddresses = {
  ordinals: string // the primary one, which the wallet uses
  ordinalsIndex: number // the primary's
  ordinalsAddresses: ListedOrdinalsAddress[] // every one Receive's page of them lists, in order
  ordinalsChain: boolean // the wallet can add one
  payment: string | null // Null past the issuance limit (the confirmed recovery window for sites).
  paymentIndex: number
  paymentAddresses: ListedPaymentAddress[] // Empty for a single-address wallet or when skipped.
}

// Null until the wallet's first sync.
export type ReceiveAnswer = ReceiveAddresses | null

export type SeedScanChain = 'receive' | 'change' | 'ordinals'

export type ChainScanState = {
  path: string // derivation path template, e.g. m/84'/0'/0'/0/*
  scannedThrough: number // highest index checked so far, or -1 before the first sync
  next: AddressScanRange | null // next manual batch to check, or null at the scan limit
  usedCount: number
}

// Where explicit higher-index scanning stands for the active recovery-phrase wallet.
export type AddressScanState = {
  network: WalletNetwork
  scanned: boolean // false until the wallet has finished its first sync
  batchSize: number
  maximumIndex: number
  chains: Record<SeedScanChain, ChainScanState>
}

export type AddressScanRequest = { recheckFrom: number } | null

export type AddressScanResult = {
  state: AddressScanState
  checked: Record<SeedScanChain, AddressScanRange | null>
  found: Record<SeedScanChain, number[]>
  foundSats: string // unspent SATS currently held on newly discovered addresses
  foundInscriptions: number // known inscriptions on newly discovered addresses
  foundUnindexedCoins: number // coins on those addresses whose inscription count is still unknown
  foundOrdinalsCoins: number // unspent coins currently held on newly discovered protected addresses
  snapshot: WalletSnapshot | null // updated snapshot when the batch contained used addresses
}

// What the service worker tells the pages when the payment address Receive shows moves: the
// index of the one it shows now, null before the wallet's first sync.
export type ShownPaymentAddress = {
  walletId: string
  network: WalletNetwork
  paymentIndex: number | null
  reservedReceiveCount?: number // An earlier address can be reserved without moving the shown one.
  lastRecoverableOrdinalsIndex?: number
  primaryChanged?: true
}

// A Ledger wallet's keys, which the popup checks the device against.
export type LedgerWalletKeys = { network: WalletNetwork; keys: LedgerAccountKeys }

// What the popup hands a Ledger: the reviewed plan's PSBT with key origins, and the lanes that each
// need a pass on the device.
export type LedgerSigningRequest = LedgerWalletKeys & {
  psbtBase64: string
  lanes: StandardLane[]
}

// An inscription as a review names it: its ID, its number where the wallet's read has one, and its
// thumbnail source when ord has answered its details.
export type InscriptionName = Pick<SnapshotInscription, 'id' | 'number'> & {
  contentType?: string | null
  contentUrl?: string
}

export type PreviewInput = {
  outpoint: string
  inscriptions: InscriptionName[]
  inscriptionCount: number
  // A pending coin with SATS that reach the fee or an address that isn't the wallet's: what it
  // holds isn't known yet, and could go with them.
  pendingLeaves: boolean
}

export type PreviewOutput = {
  address: string
  value: string
  kind: PlannedOutput['kind']
  own: boolean // pays one of the wallet's own addresses, other than as change
}

export type PreviewWarning = {
  outpoint: string
  inscriptionCount: number
  outcome: AssetRiskOutcome
}

// A miniscript spend path this seed signs.
export type SpendPathSummary = {
  signatureCount: number // signatures this seed makes for each coin
  older: number | null // consensus value: core's relativeLockOf reads it
  after: number | null // consensus value: core's absoluteLockOf reads it
  hashes: HashLock[] // each needs its secret, which the spend reveals
}

export type PathAmounts = {
  ready: string // SATS this path can spend now
  waiting: string // SATS waiting for this path's timelock
}

export type SpendOption = SpendPathSummary &
  PathAmounts & {
    pathIndex: number
    inputSize: number // vB each coin adds
  }

export type CosignedSigners = SpendPathSummary & {
  pathIndex: number
  cosignerSignatures: number // signatures cosigners add for each coin
}

// Where a path with cosigners continues: the portal the wallet is at, or the default one, which
// a wallet that isn't at a portal yet is shared with.
export type PortalDestination = {
  origin: string
  shared: boolean // whether the wallet is at that portal already
}

// A path this seed signs but can't complete alone. Cosigners finish it in the portal: cosigners
// says who, by the names of their keys, as "Bob or Carol", which tells two such paths apart, and
// portal which one, as Send shows it and hands it back with the payment.
export type CosignedPath = CosignedSigners &
  PathAmounts & { cosigners: string; portal: PortalDestination }

export type SpendChoices = {
  options: SpendOption[]
  cosigned: CosignedPath[] // none for a screen that lists none
  cosigns: boolean // the seed signs a path it can't complete alone, listed or not
}

// What Send knows about a recipient from this wallet’s addresses, contacts and history.
export type RecipientCheck =
  | { kind: 'own'; lane: 'ordinals' | 'payment' | 'single' }
  | { kind: 'contact'; contactName: string; lane: 'bitcoin' | 'ordinals' | 'both' }
  | { kind: 'sent-before' }
  | { kind: 'lookalike'; similar: string; similarIsOwn: boolean; similarLabel?: string }
  | { kind: 'first-time' }

// Saffron keeps local recipient findings and their acknowledgement out of the portal handoff.
export type PortalRecipientWarning = {
  contactId?: string
  recipient: string
  kind: SendPreview['kind']
  check: RecipientCheck
}

// Coins the user picked for a send, which spends exactly them. A protected one needs its outpoint
// in confirmed, and a pending one in confirmedPending: the user saw what it holds, or that nobody
// knows yet, and chose to spend it.
export type CoinPicks = {
  outpoints: string[]
  confirmed: string[]
  confirmedPending: string[]
}

// A send as its form stands, far enough to review, for the service worker to read ahead what
// Review of it would read from a server.
export type SendReadAhead =
  | {
      kind: 'bitcoin'
      recipient: string
      amount: string
      feeRate: number
      pathIndex: number | null
      coins: CoinPicks | null
    }
  | {
      kind: 'inscription'
      inscriptionId: string
      recipient: string
      feeRate: number
      pathIndex: number | null
    }

// A fee bump of a transaction stuck in the mempool, at a new rate, along a miniscript path.
export type BumpRequest = {
  txid: string
  feeRate: number
  pathIndex: number | null
  preimages: string[]
}

// Every plain coin a path can spend, combined into one at fresh change.
export type ConsolidationRequest = Omit<BumpRequest, 'txid'>

// What a fee bump does to a transaction stuck in the mempool, paying stuckFeeRate per vbyte:
// replaces it, or pays for it with a child spending what it pays the wallet, so the two pay
// packageFeeRate. A replaced child pays both rates together with its parent, which a replacement
// of a send paying for none leaves null. A consolidation reviews the same way, paying only the
// wallet.
export type BumpPreview =
  | {
      kind: 'speed-up' | 'cancel'
      txid: string
      stuckFeeRate: number
      packageFeeRate: number | null
    }
  | { kind: 'child'; txid: string; stuckFeeRate: number; packageFeeRate: number }
  | { kind: 'consolidate' }

export type StuckBump = Exclude<BumpPreview['kind'], 'consolidate'>

export type SendPreview = {
  planId: string
  kind: 'bitcoin' | 'inscription'
  picked: boolean // the user picked the inputs
  recipient: string
  amount: string
  fee: string
  feeRate: number // what the fee pays per vbyte, which can be above the rate asked for
  virtualSize: number
  leaving: string // the fee alone when the recipient is the wallet's own address
  spendPath: SpendPathSummary | null
  inputs: PreviewInput[]
  outputs: PreviewOutput[]
  warnings: PreviewWarning[]
  recipientCheck: RecipientCheck
  needsRecipientCheck: boolean // confirming needs the user to say they checked the address
  bump: BumpPreview | null
}
