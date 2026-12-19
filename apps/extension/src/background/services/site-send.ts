import type { LedgerSignatures } from '../../shared/approval-types'
import { isPlainPath, noSoloPathMessage } from '../../shared/spend-path'
import { maximumSyncAgeMilliseconds } from '../../shared/sync-age'
import type { SendPreview, WalletNetwork } from '../../shared/wallet-types'
import type { WalletRecord } from '../state/wallet-state'
import { estimateFees } from './fees'
import { ledgerPsbtSignatures } from './ledger-signing'
import { analyzeDescriptor } from './miniscript-analysis'
import { confirmableWallet, confirmPlan, type PendingPlan, pendingPlanOf } from './send'
import { planBitcoinSend, planInscriptionSend } from './send-plans'
import { LockedError } from './session'
import { isChainFailure, rethrowAsChainRead, siteSync } from './site-sync'
import { siteWindow } from './site-window'
import { choosePath, requireSecrets, soloPathIndexes, summarizePath } from './spend-paths'
import type { SyncResult } from './sync'

export type SiteSendRequest = { recipient: string; feeRate: number | null } & (
  | { kind: 'bitcoin'; satoshis: number }
  | { kind: 'inscription'; inscriptionId: string }
)

export type SiteSend = { pending: PendingPlan; preview: SendPreview }

// A site's send, built as Send builds one, at the rate the site names or Esplora's middle one,
// and kept with its window rather than as the popup's review. A miniscript wallet's is built along
// each path its seed completes alone, from the same read, for the window to choose from.
export async function reviewSiteSends(
  record: WalletRecord,
  network: WalletNetwork,
  request: SiteSendRequest,
): Promise<SiteSend[]> {
  const [sync, feeRate] =
    request.feeRate === null
      ? await Promise.all([
          siteSync(record, network, maximumSyncAgeMilliseconds),
          estimateFees().then(({ normal }) => normal, rethrowAsChainRead),
        ])
      : [await siteSync(record, network, maximumSyncAgeMilliseconds), request.feeRate]
  const review = (pathIndex: number | null) => reviewAlong(sync, request, feeRate, pathIndex)

  if (record.kind !== 'miniscript') return [await review(null)]

  const analysis = await analyzeDescriptor(record.descriptor, record.network)
  const pathIndexes = soloPathIndexes(record, analysis)
  const outcomes = await Promise.all(
    pathIndexes.map((pathIndex) => review(pathIndex).catch(pathProblem)),
  )
  const sends = outcomes.filter((outcome): outcome is SiteSend => !(outcome instanceof Error))

  if (sends.length > 0) return sends

  // Every path failed, so the window shows why the plain one did, else why the first did.
  const plain = pathIndexes.findIndex((pathIndex) => {
    const path = analysis.paths[pathIndex]

    return path !== undefined && isPlainPath(summarizePath(path))
  })

  throw outcomes[Math.max(plain, 0)] ?? new Error(noSoloPathMessage)
}

async function reviewAlong(
  sync: SyncResult,
  request: SiteSendRequest,
  feeRate: number,
  pathIndex: number | null,
): Promise<SiteSend> {
  const options = { recipient: request.recipient, feeRate, pathIndex, preimages: null }
  const toReview =
    request.kind === 'bitcoin'
      ? await planBitcoinSend(sync, { ...options, amount: String(request.satoshis), coins: null })
      : await planInscriptionSend(
          sync,
          { ...options, inscriptionId: request.inscriptionId },
          'site',
        )

  return pendingPlanOf(sync, toReview)
}

// A path that can't make the send leaves it to the others; a read that failed, or a lock, ends it.
function pathProblem(error: unknown): Error {
  if (isChainFailure(error) || error instanceof LockedError || !(error instanceof Error)) {
    throw error
  }

  return error
}

// Sends what the window showed, along the path it chose with that path's secrets, once
// confirmableWallet finds it still current, no coin locked meanwhile included. A Ledger wallet's
// device signed it in the window.
export async function sendForSite(
  origin: string,
  send: SiteSend,
  options: { recipientChecked: boolean; ledger: LedgerSignatures | null; preimages: string[] },
  lockedSince: () => boolean,
  requireServers: () => void,
): Promise<string> {
  const { pending } = send
  const record = await confirmableWallet(pending, options.recipientChecked, siteWindow)

  requireSecrets(await choosePath(record, pending.pathIndex), options.preimages)

  const signatures =
    record.kind === 'ledger' ? (ledgerPsbtSignatures(options.ledger, 1)[0] ?? null) : null

  return confirmPlan(
    record,
    { ...pending, preimages: options.preimages },
    signatures,
    lockedSince,
    requireServers,
    origin,
  )
}
