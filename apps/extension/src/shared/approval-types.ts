import type {
  BareScript,
  InputSignature,
  OwnAddress,
  OwnReceiveOutput,
  PlannedOutput,
  SignatureCommitment,
  SpentInscriptions,
  WalletLayout,
} from '@saffron/core'
import type { StandardLane } from '@saffron/ledger'
import type { BackupFile } from '@saffron/miniscript'
import type { MessageType } from '@saffron/provider'
import type { SpendConditions } from '@saffron/ui'
import type {
  InscriptionName,
  LedgerWalletKeys,
  PortalRecipientWarning,
  SendPreview,
  SoloKey,
  WalletNetwork,
} from './wallet-types'

// What the approval window shows for a site's request. Keys are numbered by position in the
// wallet's descriptor; paths refer to them by that position.

export type SeedKey = { walletId: string; name: string; key: string }

export type PortalSeed = { walletId: string; name: string }

// With the seed's master fingerprint and the miniscript wallets the portal sees when it signs in.
export type SignInSeed = PortalSeed & {
  fingerprint?: string
  miniscriptWallets: { walletId: string; name: string }[]
}

export type ApprovalKey = { position: number; expression: string; name: string } // name as shown

export type ApprovalPath = SpendConditions

export type ParentSeed = { walletId: string; name: string; localKeys: number[] }

// A wallet to add, as the user checks it before Saffron takes it: from a site, or from a backup
// found on chain.
export type WalletReview = {
  parents: ParentSeed[]
  keys: ApprovalKey[]
  heldKeys: number[] // by position: the keys Saffron's seeds hold, whatever they are named
  paths: ApprovalPath[]
  heldPaths: number[] // paths meant for several signers that this Saffron completes alone
  soloKeys: SoloKey[] // keys Saffron doesn't hold that can each spend alone
  addresses: { ordinals: string; payment: string }
  problem: string | null
}

// The same for the popup, which adds a wallet under the seed its screen is for.
export type ImportReview = Omit<WalletReview, 'parents'> & {
  name: string
  ownKeys: number[] // that seed's keys, by position
}

export type ApprovalOutput = {
  address: string
  value: string // SATS
  kind: PlannedOutput['kind']
  returns: OwnReceiveOutput['role'] | null // pays this wallet back, outside change
}

export type ApprovalTransaction = {
  walletName: string
  seedName: string
  parentWalletId: string
  keys: ApprovalKey[]
  path: ApprovalPath
  signingKeys: number[] // the seed's keys on the path
  outputs: ApprovalOutput[]
  contactWarnings: PortalRecipientWarning[]
  fee: string
  feeRate: number
  leaving: string // fee included
  inscriptions: InscriptionName[] // the ones the first output moves, as many as the coin lists
  inscriptionCount: number
  replaces: string[] // txids of transactions in the mempool whose every coin it spends
  drops: string[] // txids in the mempool spending what a replaced one paid, which leave with it
}

// The inscriptions of one of the wallet's coins that a PSBT spends, by the input that carries them.
export type SpentInscriptionNames = Omit<SpentInscriptions, 'inscriptions'> & {
  inscriptions: InscriptionName[]
}

export type BroadcastInscriptionTransfer = SpentInscriptionNames & {
  address: string | null // no single recipient address for a carrier at risk
  message: string
}

export type BatchInputSource = { psbt: number; outputs: number }

// A site's PSBT as Saffron reviewed it, SATS as text. listing: each coin anyone can take by paying
// the output at its index. whole: the transaction as it will be.
export type ApprovalPsbt = {
  txid: string
  commitment: SignatureCommitment
  batchInputSources?: BatchInputSource[]
  sharesInput: boolean // another PSBT in the batch commits to a spend of the same coin
  inputs: {
    index: number
    outpoint: string
    value: string | null
    address: string | null
    own: boolean
    signs: boolean
    inscriptions: string[] | null
    inscriptionCount: number
  }[]
  outputs: {
    index: number
    address: string | null
    script: BareScript | null // of an output with no address
    value: string
    own: OwnAddress['role'] | null
    inscriptions: InscriptionName[]
    inscriptionCount: number // every inscription that lands there, listed or not
  }[]
  listings: {
    outpoint: string
    value: string
    inscriptions: InscriptionName[]
    inscriptionCount: number // every inscription ord reports on the coin
    payment: { address: string | null; value: string; own: OwnAddress['role'] | null }
  }[]
  fee: string | null
  feeRate: number | null
  leaving: string | null
  atRiskInscriptions: SpentInscriptionNames[]
  leavingInscriptions: SpentInscriptionNames[] // the wallet's own that go to someone else
  // the wallet's own that stay in it, which the inputs Saffron doesn't sign can give children
  possibleParents: SpentInscriptionNames[]
  // the wallet's own that go to one of its payment addresses, where a payment can spend them
  unprotectedInscriptions: SpentInscriptionNames[]
  ownNotices: string[] // about the user's coins, here or in other wallets
  dangerNotices: string[] // high-severity subset of ownNotices rendered in danger tone
  otherNotices: string[] // about the coins of the other inputs
}

// Non-authoritative loading hint so the approval window mirrors the incoming layout before its
// chain read returns.
export const approvalViewHints = ['listing', 'listing-batch', 'purchase'] as const
export type ApprovalViewHint = (typeof approvalViewHints)[number]

export type ApprovalView =
  | {
      kind: 'portal-sign-in'
      origin: string
      signOutOthers: boolean
      trusted: boolean // false the first time: signing in trusts it
      seeds: SignInSeed[] // the active wallet's own first
      problem: string | null
    }
  | {
      kind: 'portal-set-up'
      origin: string
      wallet: { walletId: string; name: string; network: WalletNetwork } | null
      problem: string | null
    }
  | {
      kind: 'miniscript-proof'
      origin: string
      network: WalletNetwork
      key: string
      slot: number
      statement: string // what the key signs, word for word
      seed: PortalSeed | null // the one that holds the key
      problem: string | null
    }
  | {
      kind: 'miniscript-key'
      origin: string
      network: WalletNetwork
      seeds: SeedKey[]
      hasLedger: boolean // its key comes through the site's own Ledger option, not this window
      proof: { slot: number; statement: string } | null // bundled member confirmation for a trusted portal
      problem: string | null
    }
  | ({
      kind: 'miniscript-wallet'
      origin: string
      network: WalletNetwork
      name: string
      existing: boolean // Saffron has this wallet, so approving keeps the portal's invite link for it
      movesFrom: string | null // the portal the kept wallet is at now, when it's another
      backupDownload: BackupFile | null // offered inline so a new wallet doesn't ask twice
    } & WalletReview)
  | {
      kind: 'miniscript-transaction'
      origin: string
      network: WalletNetwork
      txid: string
      transaction: ApprovalTransaction | null
      problem: string | null
    }
  | {
      kind: 'connect'
      origin: string
      network: WalletNetwork
      walletId: string
      walletName: string
      account: string | null // the address to approve, or null when the site only needed an unlock
      problem: null
    }
  | {
      kind: 'sign-message'
      origin: string
      network: WalletNetwork
      walletId: string
      walletName: string
      address: string // the primary address
      messages: {
        text: string
        type: MessageType
        signer?: { address: string; purpose: 'ordinals' | 'payment' }
      }[]
      ledger: LedgerMessageApproval | null
      problem: null
    }
  | {
      kind: 'market-package'
      operation: 'listing' | 'purchase'
      warnings: string[]
      origin: string
      network: WalletNetwork
      walletId: string
      walletName: string
      assets: {
        sellingWallet: string | null
        outpoint: string
        address: string
        value: string
        inscriptions: InscriptionName[]
      }[]
      payouts: { address: string; value: string }[]
      outputs: Pick<ApprovalPsbt['outputs'][number], 'address' | 'script' | 'value' | 'own'>[]
      walletsPastRestoreWindow: { id: string; name: string }[]
      fee: string
      feeRate: number
      leaving: string
      problem: null
    }
  | {
      kind: 'sign-psbt'
      origin: string
      network: WalletNetwork
      walletId: string
      walletName: string
      layout: WalletLayout // a single address isn't a protected one
      psbts: ApprovalPsbt[]
      broadcasts: boolean // once signed, Saffron broadcasts them
      ledger: LedgerPsbtApproval | null
      problem: null
    }
  | {
      kind: 'broadcast'
      origin: string
      network: WalletNetwork
      walletId: string
      walletName: string
      txid: string
      outputs: {
        address: string | null
        script: BareScript | null // of an output with no address
        value: string
        own: OwnAddress['role'] | null
      }[]
      spendsOwn: boolean // spends coins of this wallet
      fee: { amount: string; rate: number } | null
      inscriptionWarnings: string[]
      inscriptionTransfers: BroadcastInscriptionTransfer[]
      problem: null
    }
  | {
      kind: 'send'
      origin: string
      network: WalletNetwork
      walletId: string
      walletName: string
      sends: SiteSendChoice[]
      ledger: LedgerPsbtApproval | null
      problem: null
    }
  | {
      kind: 'refused' // a request Saffron turns down once unlocked, with nothing else to show
      origin: string
      problem: string
    }

// A send as Send's Review shows it. A miniscript wallet's comes along each path its seed completes
// alone that can make it.
export type SiteSendChoice = { pathIndex: number | null; preview: SendPreview }

// What a Ledger signs in the window, for a Ledger wallet: each PSBT with its key origins and the
// lanes that each take a pass, or the messages with the key at the ordinals address's path.
export type LedgerPsbtApproval = LedgerWalletKeys & {
  psbts: { psbtBase64: string; lanes: StandardLane[] }[]
}

export type LedgerMessageApproval = LedgerWalletKeys & { path: string; vaultSession: number }

// What approving says besides the wallet. recipientChecked: the user checked a send's recipient,
// which some sends need. ledger: what a Ledger wallet's device signed in the window. pathIndex,
// preimages: the path a miniscript wallet's send goes along, and its secrets. backupConfirmed:
// the user downloaded and confirmed the wallet's backup inside the add-wallet approval window.
export type ApprovalOptions = {
  recipientChecked: boolean
  ledger: LedgerSignatures | null
  pathIndex: number | null
  preimages: string[]
  backupConfirmed?: boolean
  existingConnectionOnly?: true // Unlock may finish Connect only while the grant is live.
}

// What the Ledger signed, which Saffron checks against what the window showed.
export type LedgerSignatures =
  | { kind: 'psbts'; psbts: InputSignature[][] }
  | { kind: 'messages'; messages: string[]; vaultSession: number }
