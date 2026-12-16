import type { ChainEndpoints, EndpointHealth, EndpointProblem, FeeOptions } from '@saffron/chain'
import type { InputSignature, MnemonicWordCount, ScriptType } from '@saffron/core'
import type { LedgerAccountKeys } from '@saffron/ledger'
import type { BackupFile } from '@saffron/miniscript'
import type { ProposalDraftPayment } from '@saffron/provider'
import type { ApprovalOptions, ApprovalView, ImportReview } from '../shared/approval-types'
import type { AutoLock } from '../shared/auto-lock'
import type { Surface } from '../shared/surface'
import type {
  ActivityList,
  AddressBookCheck,
  AddressBookEntry,
  AddressBookSave,
  AddressScanRequest,
  AddressScanResult,
  AddressScanState,
  BackupOnChain,
  BumpRequest,
  CoinPicks,
  ConsolidationRequest,
  IdentityProof,
  InscriptionAddresses,
  LedgerSigningRequest,
  LedgerWalletKeys,
  MiniscriptDetails,
  PasskeyEnrollmentRequest,
  PortalDestination,
  PortalRecipientWarning,
  ReceiveAnswer,
  RecoveryPhrase,
  RemoteAppState,
  SendPreview,
  SendReadAhead,
  SpendChoices,
  WalletNetwork,
  WalletSnapshot,
  WalletSummary,
} from '../shared/wallet-types'

// Pages and the service worker answer only their own build: an extension rebuilt in place keeps
// running its old service worker until it is reloaded.
export const messageVersion = import.meta.env.SAFFRON_BUILD

export type ChainHealthResult = EndpointHealth & { network: WalletNetwork }

type Operation<Request, Response> = { request: Request; response: Response }

export type OperationMap = {
  'app.state': Operation<null, RemoteAppState>
  'chain.health': Operation<null, ChainHealthResult>
  'vault.create': Operation<{ password: string }, null>
  'vault.createWithPasskey': Operation<PasskeyEnrollmentRequest, null>
  'vault.unlock': Operation<{ password: string }, RemoteAppState>
  'vault.unlockWithPasskey': Operation<{ credentialId: string; prfOutput: string }, RemoteAppState>
  'vault.confirmIdentity': Operation<{ proof: IdentityProof }, null>
  'vault.addPasskey': Operation<{ passkey: PasskeyEnrollmentRequest; proof: IdentityProof }, null>
  'vault.removePasskey': Operation<{ credentialId: string; proof: IdentityProof }, null>
  'vault.setPassword': Operation<{ password: string; proof: IdentityProof }, null>
  'vault.removePassword': Operation<{ proof: IdentityProof }, null>
  'vault.lock': Operation<null, null>
  'vault.reset': Operation<null, null>
  'session.touch': Operation<null, null>
  'wallet.generateMnemonic': Operation<{ wordCount: MnemonicWordCount }, { mnemonic: string }>
  'wallet.validateImport': Operation<{ mnemonic: string } | { privateKey: string }, null>
  'wallet.addMnemonic': Operation<
    { name: string; mnemonic: string; passphrase: string },
    WalletSummary
  >
  'wallet.addPrivateKey': Operation<
    { name: string; privateKey: string; scriptType: ScriptType | null },
    WalletSummary
  >
  'wallet.addLedger': Operation<
    { name: string; network: WalletNetwork; keys: LedgerAccountKeys },
    WalletSummary
  >
  'wallet.ledgerKeys': Operation<null, LedgerWalletKeys>
  'miniscript.key': Operation<{ parentWalletId: string }, { key: string }>
  'miniscript.add': Operation<{ name: string; parentWalletId: string; text: string }, WalletSummary>
  'miniscript.review': Operation<{ parentWalletId: string; text: string }, ImportReview>
  'miniscript.backupsOnChain': Operation<
    { parentWalletId: string },
    { backups: BackupOnChain[]; portal: string }
  >
  'wallet.details': Operation<{ walletId: string }, MiniscriptDetails>
  'wallet.openInPortal': Operation<
    {
      walletId: string
      draft?: ProposalDraftPayment | null
      shown?: PortalDestination
      checkedRecipient?: PortalRecipientWarning
    },
    PortalRecipientWarning | null
  >
  'portal.openNew': Operation<null, null>
  'portal.openInvite': Operation<{ link: string }, null>
  'wallet.exportBackup': Operation<{ walletId: string }, BackupFile>
  'wallet.confirmBackup': Operation<{ walletId: string }, null>
  'wallet.backupOnChain': Operation<{ walletId: string }, { inscriptionId: string | null }>
  'wallet.recoveryPhrase': Operation<{ walletId: string; proof: IdentityProof }, RecoveryPhrase>
  'clipboard.clearLater': Operation<null, null>
  'wallet.select': Operation<{ walletId: string }, RemoteAppState>
  'wallet.rename': Operation<{ walletId: string; name: string }, null>
  'wallet.renameKey': Operation<{ walletId: string; position: number; name: string }, null>
  'wallet.remove': Operation<{ walletId: string }, null>
  'wallet.cachedTotals': Operation<null, Record<string, string>>
  'addressBook.checkAddress': Operation<
    { address: string; excludeContactId?: string | null },
    AddressBookCheck
  >
  'addressBook.save': Operation<AddressBookSave, AddressBookEntry>
  'addressBook.remove': Operation<{ id: string }, null>
  'wallet.sync': Operation<null, WalletSnapshot>
  'wallet.addressScanState': Operation<null, AddressScanState>
  'wallet.scanMoreAddresses': Operation<AddressScanRequest, AddressScanResult>
  // The wallet's newest `count` transactions, read as far back as that takes.
  'wallet.activity': Operation<{ count: number }, ActivityList>
  'wallet.receiveAddresses': Operation<
    { listsPayments: boolean; issuePayment?: boolean },
    ReceiveAnswer
  >
  'wallet.newReceiveAddress': Operation<null, ReceiveAnswer>
  'wallet.issueReceiveAddress': Operation<{ paymentIndex: number; address: string }, ReceiveAnswer>
  'wallet.newOrdinalsAddress': Operation<null, ReceiveAnswer>
  'wallet.chooseOrdinalsAddress': Operation<{ index: number }, ReceiveAnswer>
  'wallet.removeOrdinalsAddress': Operation<{ index: number }, ReceiveAnswer>
  'utxo.setLocked': Operation<{ outpoint: string; locked: boolean }, null>
  'utxo.setLabel': Operation<{ outpoint: string; label: string }, null>
  'inscription.setStalled': Operation<{ inscriptionId: string; stalled: boolean }, null>
  // Asks the collections API when that is due. The answer arrives with the snapshot.
  'collections.refresh': Operation<null, null>
  'fees.estimate': Operation<null, FeeOptions>
  'send.spendOptions': Operation<{ listsCosigned: boolean }, SpendChoices | null>
  'send.prepareBitcoin': Operation<
    {
      recipient: string
      amount: string
      feeRate: number
      pathIndex: number | null
      preimages: string[]
      coins: CoinPicks | null
    },
    SendPreview
  >
  // What Max would send at the rate, in SATS; null while the recipient is no address.
  'send.maximumBitcoin': Operation<
    { recipient: string; feeRate: number; pathIndex: number | null; coins: CoinPicks | null },
    { amount: string | null }
  >
  // Reads what Review of the send would read from a server, and keeps nothing else of it.
  'send.readAhead': Operation<SendReadAhead, null>
  'send.prepareRefresh': Operation<{ feeRate: number; pathIndex: number }, SendPreview>
  'send.prepareSpeedUp': Operation<BumpRequest, SendPreview>
  'send.prepareCancel': Operation<BumpRequest, SendPreview>
  'send.prepareChild': Operation<BumpRequest, SendPreview>
  'send.prepareConsolidation': Operation<ConsolidationRequest, SendPreview>
  'send.prepareInscription': Operation<
    {
      inscriptionId: string
      recipient: string
      feeRate: number
      pathIndex: number | null
      preimages: string[]
    },
    SendPreview
  >
  'send.ledgerRequest': Operation<
    { planId: string; recipientChecked: boolean },
    LedgerSigningRequest
  >
  'send.confirm': Operation<
    { planId: string; recipientChecked: boolean; signatures: InputSignature[] | null },
    { txid: string }
  >
  'send.cancel': Operation<null, null>
  'settings.setAutoLock': Operation<{ minutes: AutoLock }, null>
  'settings.setToolbarOpens': Operation<{ surface: Surface }, null>
  'settings.setDefaultPortal': Operation<{ origin: string }, null>
  'settings.forgetPortal': Operation<{ origin: string }, null>
  'settings.setCollections': Operation<{ enabled: boolean }, null>
  'settings.setInscriptionAddresses': Operation<{ addresses: InscriptionAddresses }, null>
  'approval.view': Operation<{ requestId: string }, ApprovalView>
  'approval.approve': Operation<
    {
      requestId: string
      walletId: string
    } & ApprovalOptions,
    null
  >
  'approval.reject': Operation<{ requestId: string; pauseSite: boolean }, null>
  'sites.list': Operation<null, string[]>
  'sites.disconnect': Operation<{ walletId: string; origin: string }, null>
  'settings.setEndpoints': Operation<
    { network: WalletNetwork; endpoints: ChainEndpoints | null },
    { problems: EndpointProblem[] }
  >
}

export type OperationName = keyof OperationMap

// What a page sends while Saffron is locked or has no vault yet: the unlock screen, onboarding up
// to the vault it makes, and a click, a Lock or a No to a site's request on a page that hasn't
// heard of the lock. The router refuses every other operation then, whether or not its service
// asks for the session.
export const lockedOperations: ReadonlySet<OperationName> = new Set([
  'app.state',
  'approval.reject',
  'clipboard.clearLater',
  'session.touch',
  'vault.create',
  'vault.createWithPasskey',
  'vault.lock',
  'vault.reset',
  'vault.unlock',
  'vault.unlockWithPasskey',
  'wallet.generateMnemonic',
  'wallet.validateImport',
])

// A page sends these on its own, so they don't put off auto-lock. Saving the mark of an SVG that
// drew too long is one; a click on Draw again counts as any click in the page does.
export const passiveOperations: ReadonlySet<OperationName> = new Set([
  'addressBook.checkAddress',
  'app.state',
  'approval.view',
  'chain.health',
  'collections.refresh',
  'fees.estimate',
  'inscription.setStalled',
  'send.maximumBitcoin',
  'send.readAhead',
  'send.spendOptions',
  'sites.list',
  'wallet.addressScanState',
  'wallet.cachedTotals',
  'wallet.details',
  'wallet.receiveAddresses',
  'wallet.sync',
])

// These act on the active wallet. The page names the wallet it shows, so one left on another
// wallet after a switch in another Saffron window is refused rather than acting on the wrong one.
export const activeWalletOperations: ReadonlySet<OperationName> = new Set([
  'collections.refresh',
  'inscription.setStalled',
  'send.confirm',
  'send.ledgerRequest',
  'send.maximumBitcoin',
  'send.prepareBitcoin',
  'send.prepareInscription',
  'send.prepareRefresh',
  'send.prepareSpeedUp',
  'send.prepareCancel',
  'send.prepareChild',
  'send.prepareConsolidation',
  'send.readAhead',
  'send.spendOptions',
  'sites.disconnect',
  'sites.list',
  'utxo.setLabel',
  'utxo.setLocked',
  'wallet.activity',
  'wallet.addressScanState',
  'wallet.chooseOrdinalsAddress',
  'wallet.issueReceiveAddress',
  'wallet.ledgerKeys',
  'wallet.newOrdinalsAddress',
  'wallet.newReceiveAddress',
  'wallet.receiveAddresses',
  'wallet.removeOrdinalsAddress',
  'wallet.scanMoreAddresses',
  'wallet.sync',
])

export type OperationErrorCode = 'locked' | 'wallet-changed' | 'broadcast-unknown'

export type OperationRequest<Name extends OperationName = OperationName> = {
  version: typeof messageVersion
  operation: Name
  payload: OperationMap[Name]['request']
  shownWalletId?: string | null
}

export type OperationResponse<Name extends OperationName = OperationName> =
  | { ok: true; result: OperationMap[Name]['response'] }
  | { ok: false; error: string; code?: OperationErrorCode }
