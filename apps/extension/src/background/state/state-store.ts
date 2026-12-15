import { openJson, type SealedBox, sealJson } from '@saffron/vault'
import { localKeys } from '../../shared/storage-keys'
import type { WalletNetwork } from '../../shared/wallet-types'
import {
  inSessionTurn,
  LockedError,
  onLock,
  requireSameSession,
  requireSession,
  sessionSealKey,
  type UnlockedSession,
  watchForLock,
} from '../services/session'
import { readStorage, removeStorage, writeStorage } from '../storage/extension-storage'
import { restoreDerivedAddresses } from './derived-addresses'
import { parseWalletSecret, parseWalletState } from './stored-state'
import {
  type AccountState,
  accountStateFor,
  accountStateKey,
  emptyWalletState,
  hasWallet,
  type WalletSecret,
  type WalletState,
} from './wallet-state'

type StateUpdate<Result> = { state: WalletState; result: Result; unchanged?: boolean }

const statePurpose = 'wallet-state'

let cachedState: WalletState | null = null
let pendingUpdate: Promise<unknown> = Promise.resolve()

onLock(() => {
  cachedState = null
})

export function hasCachedWalletState(): boolean {
  return cachedState !== null
}

export async function loadWalletState(
  knownSession?: UnlockedSession,
  preloadedSealed?: SealedBox | null,
): Promise<WalletState> {
  const lockedSince = watchForLock()
  const session = knownSession ?? (await requireSession())

  if (cachedState) return cachedState

  const [stored] = await Promise.all([
    readWalletState(session, preloadedSealed),
    restoreDerivedAddresses(session, lockedSince),
  ])

  // A lock while this read was under way ended the session it read under, and after a reset the
  // state it read is the erased vault's, so it is neither kept nor handed on.
  if (lockedSince()) throw new LockedError()

  // A write that landed while this read was under way cached a newer state than the one it read.
  cachedState ??= stored

  return cachedState
}

async function readWalletState(
  session: UnlockedSession,
  preloadedSealed?: SealedBox | null,
): Promise<WalletState> {
  const sealed =
    preloadedSealed !== undefined
      ? preloadedSealed
      : await readStorage<SealedBox>('local', localKeys.walletState)
  return sealed
    ? parseWalletState(
        await openJson<unknown>(
          await sessionSealKey(session),
          session.vaultId,
          statePurpose,
          sealed,
        ),
      )
    : emptyWalletState()
}

// Resolves once every state write queued so far has landed or failed.
export function stateUpdatesSettled(): Promise<unknown> {
  return pendingUpdate
}

export function updateWalletState<Result>(
  update: (state: WalletState) => StateUpdate<Result>,
): Promise<Result> {
  const next = pendingUpdate.then(async () => {
    const session = await requireSession()
    const { state, result, unchanged } = update(structuredClone(await loadWalletState(session)))

    if (unchanged) return result

    const sealed = await sealJson(
      await sessionSealKey(session),
      session.vaultId,
      statePurpose,
      state,
    )

    await writeStorage('local', localKeys.walletState, sealed)
    cachedState = state

    return result
  })

  pendingUpdate = next.catch(() => undefined)

  return next
}

// A wallet removed meanwhile keeps no account state.
export function updateAccountState(
  walletId: string,
  network: WalletNetwork,
  update: (current: AccountState, state: WalletState) => AccountState,
): Promise<AccountState> {
  return updateWalletState((state) => {
    const current = accountStateFor(state, walletId, network)

    if (!hasWallet(state, walletId)) return { state, result: current, unchanged: true }

    const next = update(current, state)

    if (next === current || JSON.stringify(next) === JSON.stringify(current)) {
      return { state, result: current, unchanged: true }
    }

    state.accountStates[accountStateKey(walletId, network)] = next

    return { state, result: next }
  })
}

export async function saveWalletSecret(
  walletId: string,
  secret: WalletSecret,
  lockedSince: () => boolean,
): Promise<void> {
  const session = await requireSession()
  const sealed = await sealJson(
    await sessionSealKey(session),
    session.vaultId,
    secretPurpose(walletId),
    secret,
  )

  // A reset waits for a write already under way, but needn't wait for the sealing.
  await inSessionTurn(() => {
    requireSameSession(lockedSince)

    return writeStorage('local', localKeys.walletSecret(walletId), sealed)
  })
}

export async function loadWalletSecret(walletId: string): Promise<WalletSecret> {
  const lockedSince = watchForLock()
  const session = await requireSession()
  const sealed = await readStorage<SealedBox>('local', localKeys.walletSecret(walletId))

  if (!sealed) throw new Error('This wallet has no stored key')

  const secret = parseWalletSecret(
    await openJson<unknown>(
      await sessionSealKey(session),
      session.vaultId,
      secretPurpose(walletId),
      sealed,
    ),
  )

  // A lock while this read was under way ended the session it read under, so the key is handed to
  // nobody.
  if (lockedSince()) throw new LockedError()

  return secret
}

export async function removeWalletSecret(walletId: string): Promise<void> {
  await removeStorage('local', localKeys.walletSecret(walletId))
}

function secretPurpose(walletId: string): string {
  return `wallet-secret:${walletId}`
}
