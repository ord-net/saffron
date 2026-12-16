import {
  createEsploraClient,
  type EsploraClient,
  feeOptionsOf,
  findBackups,
  registerBackup,
} from '@saffron/chain'
import {
  backupCommit,
  backupInscriptionTxid,
  backupReveal,
  broadcastTransaction,
  networks,
  newRevealKey,
  transactionIdOf,
} from '@saffron/core'
import {
  backupLookupTags,
  keptBackup,
  type MiniscriptNetwork,
  type WalletAnalysis,
} from '@saffron/miniscript'
import { providerErrorCodes } from '@saffron/provider'
import { esploraUrl, relayOrigin } from '../config'
import { requireSaffron } from '../saffron'
import type { BuiltWallet } from '../setup/wallet-setup'
import {
  type PendingReveal,
  pendingReveals,
  savePendingReveal,
  updatePendingReveal,
} from './pending-reveals'

export const backupWaitsMessage = 'A backup already waits here to be finished.'

// Where to look before paying again, after a reveal that may have gone out: the backup's row.
export const checkRevealFirst = 'Check again before paying again.'

const saffronNetworks = { mainnet: 'livenet', regtest: 'regtest' } as const
const commitWaitMilliseconds = 30_000
const commitPollMilliseconds = 1_000

// The inscription that keeps this wallet's backup on chain, in a block, or null.
export async function walletBackupOnChain(
  analysis: WalletAnalysis,
  network: MiniscriptNetwork,
): Promise<string | null> {
  const tags = backupLookupTags(analysis, network)
  const found = await findBackups(relayOrigin(), network, tags, esploraOf(network))

  return keptBackup(found, analysis, network)
}

// What this browser knows of a backup that isn't in a block yet: its reveal is out, Saffron
// answered that it paid, or Saffron was asked and the page never heard the answer.
export type WaitingBackup =
  | { stage: 'revealed' }
  | { stage: 'paid'; commitTxid: string }
  | { stage: 'asked' }

export function waitingBackup(checksum: string): WaitingBackup | null {
  const reveals = pendingReveals(checksum)
  const paid = reveals.find((reveal) => reveal.commitTxid !== null)

  if (reveals.some((reveal) => reveal.inscriptionId !== null)) return { stage: 'revealed' }
  if (paid?.commitTxid) return { stage: 'paid', commitTxid: paid.commitTxid }

  return reveals.length > 0 ? { stage: 'asked' } : null
}

// Saffron pays the commit, at Esplora's middle rate, which the reveal pays too. The reveal key and
// the exact backup text wait in this browser, from before Saffron is asked until the reveal is in
// a block, beside any that wait already: only its key spends a commit. A member who knows one
// waits for its payment starts another by saying so, and nobody starts one while a reveal waits
// for its block. Null after a payment, whose reveal has at most gone out.
export async function backUpOnChain(
  wallet: BuiltWallet,
  network: MiniscriptNetwork,
  startsAnother: boolean,
): Promise<string | null> {
  const saffron = requireSaffron()
  const { checksum } = wallet.analysis

  if (waitingBackup(checksum)) {
    if (!startsAnother) throw new Error(backupWaitsMessage)

    // The one that waits may have been paid since the row last looked, and is revealed then.
    const finished = await finishBackup(checksum, network, 0)

    if (finished || waitingBackup(checksum)?.stage === 'revealed') return finished
  }

  const { normal: feeRate } = feeOptionsOf(await esploraOf(network).feeEstimates(), network)
  const source = {
    revealKey: newRevealKey(),
    text: wallet.backup.contents,
    tags: backupLookupTags(wallet.analysis, network),
    network: networks[network],
  }
  const { address, amount } = backupCommit(source, feeRate)

  await saffron.requestAccounts()

  if ((await saffron.getNetwork()) !== saffronNetworks[network]) {
    throw new Error('This Saffron runs another network than this portal.')
  }

  const { revealKey, text, tags } = source
  const reveal = {
    revealKey,
    text,
    tags,
    address,
    amount,
    commitTxid: null,
    attemptedInscriptionId: null,
    inscriptionId: null,
  }

  await savePendingReveal(checksum, reveal)

  const commitTxid = await saffron
    .sendBitcoin(address, Number(amount), { feeRate })
    .catch(async (error: unknown) => {
      if (!mayHavePaid(error)) await updatePendingReveal(checksum, reveal, 'forget')

      throw error
    })

  await updatePendingReveal(checksum, reveal, { commitTxid })

  return finishBackup(checksum, network, commitWaitMilliseconds)
}

// A broadcast that may have gone out, and an internal error, which is also what Saffron stopping
// mid-request gives, say nothing of whether the payment went out, so only Saffron's other answers
// drop the key.
function mayHavePaid(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code

  return code === providerErrorCodes.broadcastUnknown || code === providerErrorCodes.internal
}

// Takes each of the wallet's waiting backups as far as Esplora shows it: a commit that is paid is
// revealed, and a reveal that is out is filed, at every look, which keeps its place in the index.
// The first whose reveal is in a block is forgotten here and is the answer; null while none is.
// The wait is for a payment to show, never for a block.
export async function finishBackup(
  checksum: string,
  network: MiniscriptNetwork,
  waitMilliseconds: number,
): Promise<string | null> {
  const deadline = Date.now() + waitMilliseconds

  for (;;) {
    for (const pending of pendingReveals(checksum)) {
      const revealed = await reveal(checksum, pending, network)

      if (!revealed) continue

      await registerBackup(relayOrigin(), network, revealed.inscriptionId)

      if (!revealed.confirmed) continue

      await updatePendingReveal(checksum, pending, 'forget')

      return revealed.inscriptionId
    }

    const stage = waitingBackup(checksum)?.stage

    if (stage === undefined || stage === 'revealed' || Date.now() >= deadline) return null

    // Saffron's payment reaches Esplora's mempool a moment after Saffron broadcasts it.
    await new Promise((resolve) => setTimeout(resolve, commitPollMilliseconds))
  }
}

type RevealedBackup = { inscriptionId: string; confirmed: boolean }

// A reveal Esplora knows is the backup, and whatever else pays the address since stays unspent: one
// backup takes one reveal. One Esplora doesn't know was dropped, or the payment it spent was
// replaced, so the commit coin Esplora lists is revealed again. The reveal's inscription ID is kept
// before its broadcast, so one that may have gone out is found again.
async function reveal(
  checksum: string,
  pending: PendingReveal,
  network: MiniscriptNetwork,
): Promise<RevealedBackup | null> {
  const esplora = esploraOf(network)
  const earlier = await revealedEarlier(checksum, pending, esplora)

  if (earlier) return earlier

  const utxos = await esplora.addressUtxos(pending.address)
  const paid = utxos.filter((utxo) => utxo.value === pending.amount)
  // The payment Saffron answered with, ahead of anyone else's of the same amount. One that replaced
  // it has another ID.
  const coin = paid.find((utxo) => utxo.txid === pending.commitTxid) ?? paid[0]

  if (!coin) return null

  const { hex, inscriptionId } = backupReveal(
    { ...pending, network: networks[network] },
    { txid: coin.txid, vout: coin.vout, amount: coin.value },
  )
  const attempted = { attemptedInscriptionId: inscriptionId, inscriptionId: null }

  await updatePendingReveal(checksum, pending, attempted)
  await broadcastTransaction(
    esplora,
    { transactionHex: hex, txid: transactionIdOf(hex) },
    checkRevealFirst,
  )
  await updatePendingReveal(checksum, { ...pending, ...attempted }, { inscriptionId })

  return { inscriptionId, confirmed: false }
}

// Esplora knowing the last reveal says it is out, and whether a block holds it. One it doesn't
// know isn't out, whatever the record says: the backup waits for its payment again.
async function revealedEarlier(
  checksum: string,
  pending: PendingReveal,
  esplora: EsploraClient,
): Promise<RevealedBackup | null> {
  const inscriptionId = pending.attemptedInscriptionId

  if (!inscriptionId) return null

  const txid = backupInscriptionTxid(inscriptionId)
  const transaction = txid ? await esplora.transaction(txid) : null

  await updatePendingReveal(checksum, pending, {
    inscriptionId: transaction ? inscriptionId : null,
  })

  return transaction ? { inscriptionId, confirmed: transaction.blockHeight !== null } : null
}

function esploraOf(network: MiniscriptNetwork): EsploraClient {
  return createEsploraClient(esploraUrl(network))
}
