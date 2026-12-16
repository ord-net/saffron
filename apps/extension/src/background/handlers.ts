import { handleChainHealth } from './handlers/chain-health'
import { approvalView, approve, rejectApproval } from './provider/approvals'
import { announcingChanges } from './provider/site-events'
import { connectedSites, disconnectActiveSite } from './provider/site-list'
import type { OperationHandlers } from './router'
import { listActivity } from './services/activity-list'
import { checkAddressBookAddress, removeContact, saveContact } from './services/address-book'
import { activeAddressScanState, scanMoreActiveAddresses } from './services/address-scan'
import { appState } from './services/app-state'
import { confirmBackup, exportBackup } from './services/backup'
import { seedBackupsOnChain, walletBackupOnChain } from './services/backups-on-chain'
import { clearClipboardLater } from './services/clipboard'
import { setOutpointLabel, setOutpointLocked } from './services/coin-control'
import { refreshCollections } from './services/collections'
import { setEndpoints } from './services/endpoints'
import { estimateFees } from './services/fees'
import { miniscriptDetails } from './services/miniscript-details'
import { addMiniscriptWallet, miniscriptKey } from './services/miniscript-wallets'
import { openInPortal, openInviteInPortal, openNewInPortal } from './services/portal-handoffs'
import {
  chooseOrdinalsAddress,
  currentReceiveAddresses,
  issueReceiveAddress,
  newOrdinalsAddress,
  newReceiveAddress,
  removeOrdinalsAddress,
} from './services/receive'
import { recoveryPhrase } from './services/recovery-phrase'
import {
  cancelSend,
  confirmSend,
  maximumBitcoin,
  prepareBitcoinSend,
  prepareCancel,
  prepareChild,
  prepareConsolidation,
  prepareInscriptionSend,
  prepareLedgerSigning,
  prepareRefresh,
  prepareSpeedUp,
  readAheadSend,
} from './services/send'
import {
  addPasskey,
  confirmIdentity,
  createVault,
  createVaultWithPasskey,
  lock,
  removePasskey,
  removePassword,
  setPassword,
  unlock,
  unlockWithPasskey,
} from './services/session'
import {
  setAutoLockMinutes,
  setCollections,
  setInscriptionAddresses,
  setToolbarOpens,
} from './services/settings'
import { spendOptions } from './services/spend-options'
import { setInscriptionStalled } from './services/stalled-inscriptions'
import { applyToolbarSurface } from './services/surface'
import { syncActiveWallet } from './services/sync'
import { forgetPortal, setDefaultPortal } from './services/trusted-portals'
import { resetVault } from './services/vault-reset'
import { renameWalletKey } from './services/wallet-key-names'
import { reviewImport } from './services/wallet-review'
import { cachedWalletTotals } from './services/wallet-totals'
import {
  activeLedgerKeys,
  addLedgerWallet,
  addMnemonicWallet,
  addPrivateKeyWallet,
  generateMnemonic,
  removeWallet,
  renameWallet,
  selectWallet,
  validateImport,
} from './services/wallets'

export const handlers: OperationHandlers = {
  'app.state': appState,
  'chain.health': handleChainHealth,
  'vault.create': withoutResult(({ password }) => createVault(password)),
  'vault.createWithPasskey': withoutResult(createVaultWithPasskey),
  'vault.unlock': async ({ password }) => {
    await unlock(password)

    return appState()
  },
  'vault.unlockWithPasskey': async ({ credentialId, prfOutput }) => {
    await unlockWithPasskey(credentialId, prfOutput)

    return appState()
  },
  'vault.confirmIdentity': withoutResult(({ proof }) => confirmIdentity(proof)),
  'vault.addPasskey': withoutResult(({ passkey, proof }) => addPasskey(passkey, proof)),
  'vault.removePasskey': withoutResult(({ credentialId, proof }) =>
    removePasskey(credentialId, proof),
  ),
  'vault.setPassword': withoutResult(({ password, proof }) => setPassword(password, proof)),
  'vault.removePassword': withoutResult(({ proof }) => removePassword(proof)),
  'vault.lock': withoutResult(lock),
  'vault.reset': withoutResult(resetVault),
  'session.touch': async () => null,
  'wallet.generateMnemonic': async ({ wordCount }) => ({ mnemonic: generateMnemonic(wordCount) }),
  'wallet.validateImport': async (source) => {
    validateImport(source)

    return null
  },
  'wallet.addMnemonic': announced(addMnemonicWallet),
  'wallet.addPrivateKey': announced(addPrivateKeyWallet),
  'wallet.addLedger': announced(addLedgerWallet),
  'wallet.ledgerKeys': activeLedgerKeys,
  'miniscript.key': ({ parentWalletId }) => miniscriptKey(parentWalletId),
  'miniscript.add': announced(addMiniscriptWallet),
  'miniscript.review': reviewImport,
  'miniscript.backupsOnChain': ({ parentWalletId }) => seedBackupsOnChain(parentWalletId),
  'wallet.details': ({ walletId }) => miniscriptDetails(walletId),
  'wallet.openInPortal': ({ walletId, draft, shown, checkedRecipient }) =>
    openInPortal(walletId, draft, shown, checkedRecipient),
  'portal.openNew': withoutResult(() => openNewInPortal()),
  'portal.openInvite': withoutResult(({ link }) => openInviteInPortal(link)),
  'wallet.exportBackup': ({ walletId }) => exportBackup(walletId),
  'wallet.confirmBackup': withoutResult(({ walletId }) => confirmBackup(walletId)),
  'wallet.backupOnChain': ({ walletId }) => walletBackupOnChain(walletId),
  'wallet.recoveryPhrase': ({ walletId, proof }) => recoveryPhrase(walletId, proof),
  'clipboard.clearLater': withoutResult(clearClipboardLater),
  // The switch is announced once it is made: reading what the popup then shows comes after, so a
  // read that fails leaves no site untold.
  'wallet.select': async ({ walletId }) => {
    await announcingChanges(() => selectWallet(walletId))

    return appState()
  },
  'wallet.rename': withoutResult(({ walletId, name }) => renameWallet(walletId, name)),
  'wallet.renameKey': withoutResult(({ walletId, position, name }) =>
    renameWalletKey(walletId, position, name),
  ),
  'wallet.remove': announced(withoutResult(({ walletId }) => removeWallet(walletId))),
  'wallet.cachedTotals': cachedWalletTotals,
  'addressBook.checkAddress': ({ address, excludeContactId }) =>
    checkAddressBookAddress(address, excludeContactId ?? null),
  'addressBook.save': saveContact,
  'addressBook.remove': withoutResult(({ id }) => removeContact(id)),
  'wallet.sync': async () => (await syncActiveWallet()).snapshot,
  'wallet.addressScanState': activeAddressScanState,
  'wallet.scanMoreAddresses': scanMoreActiveAddresses,
  'wallet.activity': ({ count }) => listActivity(count),
  'wallet.receiveAddresses': currentReceiveAddresses,
  'wallet.newReceiveAddress': newReceiveAddress,
  'wallet.issueReceiveAddress': issueReceiveAddress,
  'wallet.newOrdinalsAddress': newOrdinalsAddress,
  'wallet.chooseOrdinalsAddress': announced(chooseOrdinalsAddress),
  'wallet.removeOrdinalsAddress': announced(removeOrdinalsAddress),
  'utxo.setLocked': withoutResult(({ outpoint, locked }) => setOutpointLocked(outpoint, locked)),
  'utxo.setLabel': withoutResult(({ outpoint, label }) => setOutpointLabel(outpoint, label)),
  'inscription.setStalled': withoutResult(({ inscriptionId, stalled }) =>
    setInscriptionStalled(inscriptionId, stalled),
  ),
  'collections.refresh': withoutResult(refreshCollections),
  'fees.estimate': estimateFees,
  'send.spendOptions': ({ listsCosigned }) => spendOptions(listsCosigned),
  'send.maximumBitcoin': maximumBitcoin,
  'send.readAhead': withoutResult(readAheadSend),
  'send.prepareBitcoin': prepareBitcoinSend,
  'send.prepareRefresh': prepareRefresh,
  'send.prepareSpeedUp': prepareSpeedUp,
  'send.prepareCancel': prepareCancel,
  'send.prepareChild': prepareChild,
  'send.prepareConsolidation': prepareConsolidation,
  'send.prepareInscription': prepareInscriptionSend,
  'send.ledgerRequest': ({ planId, recipientChecked }) =>
    prepareLedgerSigning(planId, recipientChecked),
  'send.confirm': ({ planId, recipientChecked, signatures }) =>
    confirmSend(planId, recipientChecked, signatures),
  'send.cancel': withoutResult(cancelSend),
  'settings.setAutoLock': withoutResult(({ minutes }) => setAutoLockMinutes(minutes)),
  'settings.setToolbarOpens': withoutResult(async ({ surface }) => {
    await setToolbarOpens(surface)
    await applyToolbarSurface(surface)
  }),
  'settings.setDefaultPortal': withoutResult(({ origin }) => setDefaultPortal(origin)),
  'settings.forgetPortal': withoutResult(({ origin }) => forgetPortal(origin)),
  'settings.setCollections': withoutResult(({ enabled }) => setCollections(enabled)),
  'settings.setInscriptionAddresses': withoutResult(({ addresses }) =>
    setInscriptionAddresses(addresses),
  ),
  'settings.setEndpoints': setEndpoints,
  'sites.list': connectedSites,
  'sites.disconnect': withoutResult(({ walletId, origin }) =>
    disconnectActiveSite(walletId, origin),
  ),
  'approval.view': ({ requestId }) => approvalView(requestId),
  'approval.approve': withoutResult(({ requestId, ...choice }) => approve(requestId, choice)),
  'approval.reject': withoutResult(({ requestId, pauseSite }) =>
    rejectApproval(requestId, pauseSite),
  ),
}

// Sites connected to the wallet before and after hear what changed: the wallet, or the ordinals
// address that is their account.
function announced<Payload, Result>(run: (payload: Payload) => Promise<Result>) {
  return (payload: Payload): Promise<Result> => announcingChanges(() => run(payload))
}

function withoutResult<Payload>(run: (payload: Payload) => Promise<void>) {
  return async (payload: Payload): Promise<null> => {
    await run(payload)

    return null
  }
}
