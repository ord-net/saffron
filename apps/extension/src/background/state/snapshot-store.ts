import { buildNetworks } from '@saffron/chain'
import { openJson, type SealedBox, sealJsonString } from '@saffron/vault'
import { hex } from '@scure/base'
import { buildNetwork } from '../../config/network'
import { carriedCollections } from '../../shared/collection-value'
import { localKeys, sessionKeys } from '../../shared/storage-keys'
import {
  type SnapshotCollections,
  snapshotFormat,
  type WalletNetwork,
  type WalletSnapshot,
} from '../../shared/wallet-types'
import {
  onLock,
  requireSameSession,
  requireSession,
  sessionSealKey,
  type UnlockedSession,
  watchForLock,
} from '../services/session'
import { fillWalletTotals } from '../services/wallet-totals'
import {
  readStorage,
  readStorageEntries,
  removeStorage,
  storageBytesInUse,
  storedKeys,
  updateSession,
  writeSession,
  writeStorage,
} from '../storage/extension-storage'
import { forgetDerivedAddresses, keepDerivedAddresses } from './derived-addresses'
import { accountStateKey } from './wallet-state'

// Every wallet's snapshot on the build's network, while together they stay under this much JSON,
// which is what Chrome's 10 MB cap on session storage leaves: it counts a snapshot there at about
// three times its JSON. Past it the ones synced longest ago go, so a wallet with very many coins
// keeps only its own. A snapshot larger than this isn't sealed at rest either.
export const keptSnapshotCharacters = 3_000_000

export type Slot = { walletId: string; network: WalletNetwork }

type StoredSnapshot = { slot: Slot; snapshot: WalletSnapshot; characters: number }

// A snapshot sealed in another format may have another shape, so it is never shown.
type SealedSnapshot = { format: number; digest?: string; snapshot: WalletSnapshot }

type SerializedSnapshot = {
  normalizedJson: string | null
  snapshotJson: string | null
  characters: number
}

let restoring: Promise<void> | null = null
let pending: Promise<unknown> = Promise.resolve()
// What each slot's sealed snapshot holds, but for its sync time, since this service worker sealed it.
let sealedDigests = new Map<string, string>()

onLock(() => {
  restoring = null
  sealedDigests = new Map()
})

// Resolves once every store, restore and removal queued so far has landed or failed.
export function snapshotUpdatesSettled(): Promise<unknown> {
  return pending
}

// Each sync's snapshot goes to session storage for the popup and is sealed at rest with the data
// key, so Home shows the last balances at once after a wallet switch, a lock or a browser restart
// while a sync reads the chain again. A sync doesn't ask the collections API, so its snapshot takes
// what the one kept before it has from there, and is answered as it was stored.
export function storeSnapshot(
  snapshot: WalletSnapshot,
  walletIds: string[],
): Promise<WalletSnapshot> {
  const lockedSince = watchForLock()
  return inTurn(async () => {
    const session = await requireSession()
    const slot = { walletId: snapshot.walletId, network: snapshot.network }
    const previous = await readStorage<WalletSnapshot>('session', sessionKey(slot))
    const stored = {
      ...snapshot,
      collections: carriedCollections(previous?.collections ?? null, snapshot.inscriptions),
    }
    const serialized = normalizedSnapshotJson(stored)
    const otherSlots = slotsOf(walletIds).filter((other) => !sameSlot(other, slot))

    if (otherSlots.length > 0) {
      const otherBytes = await storageBytesInUse('session', otherSlots.map(sessionKey))

      if (otherBytes + serialized.characters > keptSnapshotCharacters) {
        const others = await sessionSnapshots(otherSlots)
        const kept = keptAlongside(others, serialized.characters)

        await forgetSlots(
          others.filter((stored) => !kept.includes(stored)).map((stored) => stored.slot),
        )
      }
    }

    await allFinished([
      keep(stored, serialized, slot, session),
      keepDerivedAddresses(accountStateKey(slot.walletId, slot.network), session, lockedSince),
    ])

    return stored
  })
}

// Applies a synchronous update to the snapshot kept for a wallet, when one is kept and the update
// returns a new snapshot.
export function patchSnapshot(
  slot: Slot,
  change: (snapshot: WalletSnapshot) => WalletSnapshot | null,
): Promise<void> {
  return inTurn(async () => {
    const session = await requireSession()
    const snapshot = await readStorage<WalletSnapshot>('session', sessionKey(slot))
    const changed = snapshot && change(snapshot)

    if (!changed) return

    await keep(changed, normalizedSnapshotJson(changed), slot, session)
  })
}

// What a read of the collections API changes in the snapshot kept for a wallet, when one is kept
// and the change isn't null. It is made on the snapshot as it is by then, so a sync stored while
// the API was read keeps its coins.
export function updateCollections(
  slot: Slot,
  change: (snapshot: WalletSnapshot) => SnapshotCollections | null,
): Promise<void> {
  return patchSnapshot(slot, (snapshot) => {
    const collections = change(snapshot)

    return collections ? { ...snapshot, collections } : null
  })
}

// Session storage is empty after a browser restart, so the sealed snapshots fill it again once
// the wallet unlocks, and the Wallets list's totals with them. A snapshot a sync stored meanwhile is
// newer and stays.
export function restoreSnapshots(
  walletIds: string[],
  knownSession?: UnlockedSession,
): Promise<void> {
  if (!restoring) {
    const lockedSince = watchForLock()
    const run = inTurn(() => restore(walletIds, knownSession, lockedSince)).catch(
      (error: unknown) => {
        if (restoring === run) restoring = null
        throw error
      },
    )

    restoring = run
  }

  return restoring
}

// On every network, so none that an earlier build kept on another outlives its wallet.
export function forgetSnapshots(walletIds: string[]): Promise<void> {
  const slots = walletIds.flatMap((walletId) =>
    buildNetworks.map((network) => ({ walletId, network })),
  )

  return inTurn(() => allFinished([forgetSlots(slots), forgetDerivedAddresses()]))
}

async function keep(
  snapshot: WalletSnapshot,
  serialized: SerializedSnapshot,
  slot: Slot,
  session: UnlockedSession,
): Promise<void> {
  if (
    serialized.normalizedJson === null ||
    serialized.snapshotJson === null ||
    serialized.characters > keptSnapshotCharacters
  ) {
    await writeSession(sessionKey(slot), snapshot)
    sealedDigests.delete(sealedKey(slot))
    await removeStorage('local', sealedKey(slot))
    return
  }

  // A sync that found nothing new changes only the sync time, not worth sealing megabytes for.
  const [, digest] = await Promise.all([
    writeSession(sessionKey(slot), snapshot),
    contentDigest(serialized.normalizedJson),
  ])

  if (sealedDigests.get(sealedKey(slot)) === digest) return

  const sealedJson = `{"format":${snapshotFormat},"digest":${JSON.stringify(digest)},"snapshot":${serialized.snapshotJson}}`

  await writeStorage(
    'local',
    sealedKey(slot),
    await sealJsonString(
      await sessionSealKey(session),
      session.vaultId,
      purposeOf(slot),
      sealedJson,
    ),
  )
  sealedDigests.set(sealedKey(slot), digest)
}

// One store, restore or removal at a time, so none decides what to keep from a view another is
// changing.
function inTurn<Result>(step: () => Promise<Result>): Promise<Result> {
  const next = pending.then(step)

  pending = next.catch(() => undefined)

  return next
}

async function restore(
  walletIds: string[],
  knownSession: UnlockedSession | undefined,
  lockedSince: () => boolean,
): Promise<void> {
  requireSameSession(lockedSince)

  const session = knownSession ?? (await requireSession())
  const slots = slotsOf(walletIds)
  const inSession = await storedKeys('session', slots.map(sessionKey))
  const missing = slots.filter((slot) => !inSession.has(sessionKey(slot)))

  if (missing.length === 0) return

  const [sealedBoxes, sealKey] = await Promise.all([
    readStorageEntries<SealedBox>('local', missing.map(sealedKey)),
    sessionSealKey(session),
  ])

  requireSameSession(lockedSince)

  const totalsByNetwork = new Map<WalletNetwork, [string, string][]>()
  let restoreError: unknown
  let hasRestoreError = false

  try {
    await allFinished(
      missing.map(async (slot) => {
        const key = sealedKey(slot)
        const sealed = sealedBoxes[key]

        if (!sealed) return

        const opened = await openJson<SealedSnapshot>(
          sealKey,
          session.vaultId,
          purposeOf(slot),
          sealed,
        )

        requireSameSession(lockedSince)

        if (opened.format !== snapshotFormat) {
          await removeStorage('local', key)
          return
        }

        if (typeof opened.digest === 'string') sealedDigests.set(key, opened.digest)

        const entries = totalsByNetwork.get(slot.network)

        if (entries) entries.push([slot.walletId, opened.snapshot.balances.total])
        else totalsByNetwork.set(slot.network, [[slot.walletId, opened.snapshot.balances.total]])

        await updateSession<WalletSnapshot>(sessionKey(slot), (current) =>
          current && current.syncedAt >= opened.snapshot.syncedAt ? current : opened.snapshot,
        )
      }),
    )
  } catch (error) {
    restoreError = error
    hasRestoreError = true
  }

  if (totalsByNetwork.size > 0 && !lockedSince()) {
    const totalSteps = [...totalsByNetwork].map(([network, entries]) =>
      fillWalletTotals(network, entries),
    )

    if (hasRestoreError) await Promise.allSettled(totalSteps)
    else await allFinished(totalSteps)
  }

  if (hasRestoreError) throw restoreError
  requireSameSession(lockedSince)
}

// Waits for every step, then fails with the first failure, so none of them still writes once a
// restore has answered and the next store, restore or removal has its turn.
async function allFinished(steps: Promise<void>[]): Promise<void> {
  const results = await Promise.allSettled(steps)
  const failed = results.find(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  )

  if (failed) throw failed.reason
}

async function sessionSnapshots(slots: Slot[]): Promise<StoredSnapshot[]> {
  const stored = await readStorageEntries<WalletSnapshot>('session', slots.map(sessionKey))

  return slots.flatMap((slot) => {
    const snapshot = stored[sessionKey(slot)]

    return snapshot ? [{ slot, snapshot, characters: JSON.stringify(snapshot).length }] : []
  })
}

// The most recently synced others, while they fit beside the new snapshot.
function keptAlongside(others: StoredSnapshot[], characters: number): StoredSnapshot[] {
  const kept: StoredSnapshot[] = []
  const recentFirst = [...others].sort(
    (first, second) => second.snapshot.syncedAt - first.snapshot.syncedAt,
  )
  let total = characters

  for (const stored of recentFirst) {
    total += stored.characters

    if (total > keptSnapshotCharacters) break

    kept.push(stored)
  }

  return kept
}

async function forgetSlots(slots: Slot[]): Promise<void> {
  if (slots.length === 0) return

  for (const slot of slots) sealedDigests.delete(sealedKey(slot))

  await Promise.all([
    removeStorage('session', slots.map(sessionKey)),
    removeStorage('local', slots.map(sealedKey)),
  ])
}

function slotsOf(walletIds: string[]): Slot[] {
  return walletIds.map((walletId) => ({ walletId, network: buildNetwork() }))
}

function sameSlot(first: Slot, second: Slot): boolean {
  return first.walletId === second.walletId && first.network === second.network
}

function sessionKey(slot: Slot): string {
  return sessionKeys.snapshot(slot.walletId, slot.network)
}

function sealedKey(slot: Slot): string {
  return localKeys.sealedSnapshot(slot.walletId, slot.network)
}

// Serializes the snapshot body once so digesting (with sync and collection read times zeroed) and
// sealing (with real times) never stringify megabytes twice. Oversized snapshots are never sealed,
// so their JSON is dropped as soon as their length is known.
function normalizedSnapshotJson(snapshot: WalletSnapshot): SerializedSnapshot {
  const { syncedAt, collections, ...rest } = snapshot
  const restJson = JSON.stringify(rest)
  const tail = restJson.length > 2 ? `,${restJson.slice(1)}` : '}'
  let normalizedCollections = 'null'
  let actualCollections = 'null'

  if (collections) {
    const { readAt, ...collectionsRest } = collections
    const collectionsRestJson = JSON.stringify(collectionsRest)
    const collectionsTail =
      collectionsRestJson.length > 2 ? `,${collectionsRestJson.slice(1)}` : '}'

    normalizedCollections = `{"readAt":0${collectionsTail}`
    actualCollections = `{"readAt":${JSON.stringify(readAt)}${collectionsTail}`
  }

  const syncedAtJson = JSON.stringify(syncedAt)
  const snapshotJson = `{"syncedAt":${syncedAtJson},"collections":${actualCollections}${tail}`
  const characters = snapshotJson.length

  if (characters > keptSnapshotCharacters) {
    return { normalizedJson: null, snapshotJson: null, characters }
  }

  return {
    normalizedJson: `{"syncedAt":0,"collections":${normalizedCollections}${tail}`,
    snapshotJson,
    characters,
  }
}

// Leaves out when the chain and the collections API were read, which change with every read.
async function contentDigest(normalizedJson: string): Promise<string> {
  const content = new TextEncoder().encode(normalizedJson)

  return hex.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', content)))
}

function purposeOf(slot: Slot): string {
  return `snapshot:${slot.walletId}:${slot.network}`
}
