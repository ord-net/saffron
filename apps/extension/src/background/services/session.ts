import {
  addPasskey as addPasskeyEnvelope,
  createVault as createVaultRecord,
  type DataKeyInput,
  decodeDataKey,
  encodeDataKey,
  importDataKey,
  isVaultRecord,
  removePasskey as removePasskeyEnvelope,
  removePassword as removePasswordEnvelope,
  setPassword as setPasswordEnvelope,
  TamperedVaultError,
  unlockWithPasskey as unlockWithPasskeyEnvelope,
  unlockWithPassword,
  type VaultRecord,
} from '@saffron/vault'
import { base64 } from '@scure/base'
import { lockedOperations, type OperationName, passiveOperations } from '../../messaging/operations'
import { clearedOnLockKeys, localKeys, sessionKeys } from '../../shared/storage-keys'
import type {
  IdentityProof,
  PasskeyEnrollmentRequest,
  VaultStatus,
} from '../../shared/wallet-types'
import {
  readStorage,
  readStorageEntries,
  removeStorage,
  writeStorage,
  writeStorageEntries,
} from '../storage/extension-storage'
import { loadSettings } from './settings'

export class LockedError extends Error {
  constructor() {
    super('Saffron is locked')
    this.name = 'LockedError'
  }
}

export type UnlockedSession = {
  vaultId: string
  dataKey: Uint8Array
  cryptoKey?: Promise<CryptoKey>
}

export function sessionSealKey(session: UnlockedSession): Promise<DataKeyInput> | DataKeyInput {
  return session.cryptoKey ?? session.dataKey
}

const lockListeners = new Set<() => void>()
const unlockListeners = new Set<() => void>()
let lockCount = 0
let locksUnderWay = 0
let cleanupFailed = false
let sessionTurn: Promise<unknown> = Promise.resolve()
let cachedCryptoKey: { encoded: string; key: Promise<CryptoKey> } | null = null

export function waitForSessionTurn(): Promise<unknown> {
  return sessionTurn
}

export function parseVaultRecord(record: unknown): VaultRecord | null {
  if (record === null || record === undefined) return null
  if (!isVaultRecord(record)) throw new Error('The stored vault is damaged')

  return record
}

export function hasSessionKey(encoded: unknown): encoded is string {
  return locksUnderWay === 0 && !cleanupFailed && typeof encoded === 'string' && encoded.length > 0
}

export function vaultStatusFrom(record: VaultRecord | null, encoded: string | null): VaultStatus {
  if (!record) return { exists: false, unlocked: false, hasPassword: false, passkeys: [] }

  return {
    exists: true,
    unlocked: hasSessionKey(encoded),
    hasPassword: record.password !== null,
    passkeys: record.passkeys.map((passkey) => ({
      credentialId: passkey.credentialId,
      prfSalt: passkey.prfSalt,
      label: passkey.label,
      createdAt: passkey.createdAt,
    })),
  }
}

function cryptoKeyFor(encoded: string, dataKey: Uint8Array): Promise<CryptoKey> {
  if (cachedCryptoKey?.encoded === encoded) return cachedCryptoKey.key

  const key = importDataKey(dataKey).catch((error: unknown) => {
    if (cachedCryptoKey?.key === key) cachedCryptoKey = null
    throw error
  })

  cachedCryptoKey = { encoded, key }

  return key
}

export function sessionFromStored(vaultId: string, encoded: string): UnlockedSession {
  const dataKey = decodeDataKey(encoded)

  return { vaultId, dataKey, cryptoKey: cryptoKeyFor(encoded, dataKey) }
}

// Orders session publication, locking and grant commits. An unlock whose KDF finished after a
// lock never writes a fresh session key behind it.
export function inSessionTurn<Result>(step: () => Promise<Result>): Promise<Result> {
  const next = sessionTurn.then(step)

  sessionTurn = next.catch(() => undefined)

  return next
}

export function onLock(listener: () => void): void {
  lockListeners.add(listener)
}

export function currentVaultSession(): number {
  return lockCount
}

// Work that runs unlocked starts watching before its session check, and asks afterwards whether a
// lock landed meanwhile, which ended that session and cleared session storage. A lock still under
// way counts too: it has listed what it removes, so anything written since would stay behind it.
export function watchForLock(): () => boolean {
  const locksBefore = lockCount

  return () => lockCount !== locksBefore || locksUnderWay > 0
}

export function requireSameSession(lockedSince: () => boolean): void {
  if (lockedSince()) throw new LockedError()
}

export function onUnlock(listener: () => void): void {
  unlockListeners.add(listener)
}

export async function loadVaultRecord(): Promise<VaultRecord | null> {
  return parseVaultRecord(await readStorage<unknown>('local', localKeys.vault))
}

export async function vaultStatus(): Promise<VaultStatus> {
  await sessionTurn

  const [record, dataKey] = await Promise.all([
    loadVaultRecord(),
    readStorage<string>('session', sessionKeys.dataKey),
  ])

  return vaultStatusFrom(record, dataKey)
}

export async function createVault(password: string): Promise<void> {
  const locked = watchForLock()

  if (await loadVaultRecord()) throw new Error('A vault already exists')

  const { record, dataKey } = await createVaultRecord({ password })

  await publishCreatedVault(record, dataKey, locked)
}

export async function createVaultWithPasskey(passkey: PasskeyEnrollmentRequest): Promise<void> {
  const locked = watchForLock()

  if (await loadVaultRecord()) throw new Error('A vault already exists')

  const { record, dataKey } = await createVaultRecord({})
  const withPasskey = await enroll(record, dataKey, passkey)

  await publishCreatedVault(withPasskey, dataKey, locked)
}

async function publishCreatedVault(
  record: VaultRecord,
  dataKey: Uint8Array,
  locked: () => boolean,
): Promise<void> {
  try {
    await inSessionTurn(async () => {
      if (await loadVaultRecord()) throw new Error('A vault already exists')
      if (locked()) throw new LockedError()

      await writeStorage('local', localKeys.vault, record)
      await activateSession(dataKey)
    })
  } finally {
    dataKey.fill(0)
  }
}

export const keptMethodMessage = "Confirm with an unlock method you're keeping"

// A passkey unlocks Saffron from then on, and a removal can leave its owner locked out, so being
// unlocked isn't enough to change the unlock methods: the password or a passkey is given again. A
// removal takes one that stays, so what is left is known to work.
export function addPasskey(passkey: PasskeyEnrollmentRequest, proof: IdentityProof): Promise<void> {
  return changeUnlockMethods(proof, (record, key) => enroll(record, key, passkey))
}

export async function removePasskey(credentialId: string, proof: IdentityProof): Promise<void> {
  if ('credentialId' in proof && proof.credentialId === credentialId) {
    throw new Error(keptMethodMessage)
  }

  await changeUnlockMethods(proof, (record) => removePasskeyEnvelope(record, credentialId))
}

export function setPassword(password: string, proof: IdentityProof): Promise<void> {
  return changeUnlockMethods(proof, (record, key) => setPasswordEnvelope(record, key, password))
}

export async function removePassword(proof: IdentityProof): Promise<void> {
  if ('password' in proof) throw new Error(keptMethodMessage)

  await changeUnlockMethods(proof, removePasswordEnvelope)
}

async function changeUnlockMethods(
  proof: IdentityProof,
  change: (record: VaultRecord, key: Uint8Array) => VaultRecord | Promise<VaultRecord>,
): Promise<void> {
  const locked = watchForLock()
  const { record, session } = await unlockedRecord()

  try {
    await verifyIdentity(proof, record, session.dataKey)
    const updated = await change(record, session.dataKey)

    await inCurrentVault(record, locked, () => writeStorage('local', localKeys.vault, updated))
  } finally {
    session.dataKey.fill(0)
  }
}

// Deriving and sealing keys must never hold up a lock. Only the final check and the action it
// guards share a turn with other writes, so neither a removal nor a reset can be overwritten.
function inCurrentVault<Result>(
  record: VaultRecord,
  locked: () => boolean,
  use: () => Promise<Result>,
): Promise<Result> {
  return inSessionTurn(async () => {
    const current = await loadVaultRecord()

    requireSameSession(locked)
    if (JSON.stringify(current) !== JSON.stringify(record)) {
      throw new Error('Unlock methods changed. Try again.')
    }

    return use()
  })
}

export async function unlockWithPasskey(credentialId: string, prfOutput: string): Promise<void> {
  const locked = watchForLock()
  const record = await loadVaultRecord()

  if (!record) throw new Error('There is no vault to unlock')

  const dataKey = await withPrfBytes(prfOutput, (prfBytes) =>
    unlockWithPasskeyEnvelope(record, credentialId, prfBytes),
  )

  await publishSession(record, dataKey, locked)
}

export async function unlock(password: string): Promise<void> {
  const locked = watchForLock()
  const record = await loadVaultRecord()

  if (!record) throw new Error('There is no vault to unlock')

  const dataKey = await unlockWithPassword(record, password)

  await publishSession(record, dataKey, locked)
}

async function publishSession(
  record: VaultRecord,
  dataKey: Uint8Array,
  locked: () => boolean,
): Promise<void> {
  try {
    await inCurrentVault(record, locked, () => activateSession(dataKey))
  } finally {
    dataKey.fill(0)
  }
}

export const otherKeyMessage = "This unlock method doesn't open the vault Saffron is unlocked with"

export async function confirmIdentity(proof: IdentityProof): Promise<void> {
  await withConfirmedIdentity(proof, async () => {})
}

export async function withConfirmedIdentity<Result>(
  proof: IdentityProof,
  use: () => Promise<Result>,
): Promise<Result> {
  const locked = watchForLock()
  const { record, session } = await unlockedRecord()

  try {
    await verifyIdentity(proof, record, session.dataKey)
  } finally {
    session.dataKey.fill(0)
  }

  return inCurrentVault(record, locked, use)
}

// The proof must open the key this session holds: an envelope written into the stored record
// since the unlock opens with whatever its writer chose.
async function verifyIdentity(
  proof: IdentityProof,
  record: VaultRecord,
  sessionKey: Uint8Array,
): Promise<void> {
  const dataKey =
    'password' in proof
      ? await unlockWithPassword(record, proof.password)
      : await withPrfBytes(proof.prfOutput, (prfBytes) =>
          unlockWithPasskeyEnvelope(record, proof.credentialId, prfBytes),
        )
  const opensSession =
    dataKey.length === sessionKey.length &&
    dataKey.every((byte, position) => byte === sessionKey[position])

  dataKey.fill(0)

  if (!opensSession) throw new TamperedVaultError(otherKeyMessage)
}

// Written together so a session is never observed without its first activity timestamp.
async function activateSession(dataKey: Uint8Array): Promise<void> {
  const encoded = encodeDataKey(dataKey)

  await writeStorageEntries('session', {
    [sessionKeys.lastActivityAt]: Date.now(),
    [sessionKeys.dataKey]: encoded,
  })
  cleanupFailed = false
  cachedCryptoKey = null

  for (const listener of unlockListeners) listener()
}

// The last snapshot outlives a lock, so Home can show it while the first sync after
// unlocking runs. Everything else in session storage goes. Work that overlaps any part of a lock
// sees it (watchForLock): one under way while it runs, and one that ended since it began.
export function lock(): Promise<void> {
  locksUnderWay += 1
  cachedCryptoKey = null

  return inSessionTurn(async () => {
    try {
      await removeStorage('session', clearedOnLockKeys)
    } catch (error) {
      // Revoke the key here even if Chrome refuses to overwrite it for the next worker.
      cleanupFailed = true
      await writeStorage('session', sessionKeys.dataKey, null).catch(() => undefined)
      throw error
    } finally {
      cachedCryptoKey = null
      locksUnderWay -= 1
      lockCount += 1
      for (const listener of lockListeners) listener()
    }
  })
}

export async function requireSession(): Promise<UnlockedSession> {
  return (await unlockedRecord()).session
}

async function unlockedRecord(): Promise<{ record: VaultRecord; session: UnlockedSession }> {
  const locksBefore = lockCount
  const [encoded, record] = await Promise.all([
    readStorage<string>('session', sessionKeys.dataKey),
    loadVaultRecord(),
  ])

  if (!hasSessionKey(encoded) || !record || lockCount !== locksBefore) throw new LockedError()

  return { record, session: sessionFromStored(record.vaultId, encoded) }
}

function enroll(
  record: VaultRecord,
  dataKey: Uint8Array,
  passkey: PasskeyEnrollmentRequest,
): Promise<VaultRecord> {
  return withPrfBytes(passkey.prfOutput, (prfOutput) =>
    addPasskeyEnvelope(record, dataKey, {
      credentialId: passkey.credentialId,
      prfSalt: passkey.prfSalt,
      prfOutput,
      label: passkey.label.trim() || 'Passkey',
    }),
  )
}

// A passkey's PRF answer opens the vault, and the vault works on a copy of the bytes it is given,
// so the ones decoded here are wiped once used, whether or not they were taken.
async function withPrfBytes<Result>(
  prfOutput: string,
  use: (prfBytes: Uint8Array) => Promise<Result>,
): Promise<Result> {
  const prfBytes = base64.decode(prfOutput)

  try {
    return await use(prfBytes)
  } finally {
    prfBytes.fill(0)
  }
}

export async function recordActivity(): Promise<void> {
  await writeStorage('session', sessionKeys.lastActivityAt, Date.now())
}

// The alarm's sweep comes up to a minute after the deadline, or later when the device wakes, so
// each operation checks it first: one past it finds Saffron locked, and activity can't extend it.
// A locked Saffron runs only what its locked screens send.
export async function recordOperationActivity(operation: OperationName): Promise<void> {
  const clock = await sessionClock()

  if (clock === 'expired') await lock()
  if (clock !== 'running') {
    if (!lockedOperations.has(operation)) throw new LockedError()

    return
  }

  if (passiveOperations.has(operation)) return

  await recordActivity()
}

export async function lockIfIdle(): Promise<void> {
  if ((await sessionClock()) === 'expired') await lock()
}

// Where an unlocked Saffron is against its auto-lock deadline. One found without the time of its
// last activity has no deadline to keep, so it is past it. So is one whose stored auto-lock time
// is neither a number nor never.
async function sessionClock(): Promise<'locked' | 'running' | 'expired'> {
  // Read together, since every operation waits for this.
  const [kept, { autoLockMinutes }] = await Promise.all([
    readStorageEntries<unknown>('session', [sessionKeys.dataKey, sessionKeys.lastActivityAt]),
    loadSettings(),
  ])
  const lastActivityAt = kept[sessionKeys.lastActivityAt]

  if (!hasSessionKey(kept[sessionKeys.dataKey])) return 'locked'
  if (typeof lastActivityAt !== 'number') return 'expired'
  if (autoLockMinutes === 'never') return 'running'

  return Date.now() - lastActivityAt < autoLockMinutes * 60_000 ? 'running' : 'expired'
}
