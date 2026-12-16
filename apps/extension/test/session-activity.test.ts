import { encodeDataKey, prfSaltLength } from '@saffron/vault'
import { base64 } from '@scure/base'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import { handlers } from '../src/background/handlers'
import { createRouter } from '../src/background/router'
import { clearClipboardAlarm } from '../src/background/services/clipboard'
import {
  LockedError,
  lock,
  lockIfIdle,
  onLock,
  recordActivity,
  recordOperationActivity,
  requireSession,
} from '../src/background/services/session'
import {
  defaultAutoLockMinutes,
  loadSettings,
  setAutoLockMinutes,
} from '../src/background/services/settings'
import { requireActiveWallet } from '../src/background/services/wallets'
import {
  messageVersion,
  type OperationMap,
  type OperationName,
  type OperationResponse,
} from '../src/messaging/operations'
import { clearedOnLockKeys, localKeys, sessionKeys, survivesLock } from '../src/shared/storage-keys'
import { mnemonic, restartServiceWorker, startWallet, vaultPassword } from './service-setup'

const sessionStart = Date.UTC(2026, 9, 30, 12)
const autoLockDeadline = sessionStart + defaultAutoLockMinutes * 60_000
const pastAutoLock = autoLockDeadline + 60_000

const lockedAnswer = { ok: false, error: 'Saffron is locked', code: 'locked' }

const popup = { id: 'saffron', url: 'chrome-extension://saffron/popup.html' }
const router = createRouter(handlers, {
  extensionId: 'saffron',
  extensionOrigin: 'chrome-extension://saffron/',
  beforeOperation: recordOperationActivity,
})

function route<Name extends OperationName>(
  operation: Name,
  payload: OperationMap[Name]['request'],
): Promise<OperationResponse> {
  return new Promise((resolve) => {
    router({ version: messageVersion, operation, payload }, popup, resolve)
  })
}

// A session as unlocking leaves it, with no vault behind it: the time of its first activity, then
// the key.
async function startSession(): Promise<void> {
  await recordActivity()
  await fakeBrowser.storage.session.set({
    [sessionKeys.dataKey]: encodeDataKey(new Uint8Array(32)),
  })
}

async function unlocked(): Promise<boolean> {
  const stored = await fakeBrowser.storage.session.get(sessionKeys.dataKey)

  return stored[sessionKeys.dataKey] !== undefined
}

describe('auto-lock activity', () => {
  beforeEach(async () => {
    fakeBrowser.reset()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(sessionStart)
    await startSession()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it.each<OperationName>([
    'app.state',
    'wallet.sync',
    'wallet.addressScanState',
    'wallet.receiveAddresses',
    'wallet.details',
    'chain.health',
    'fees.estimate',
    'inscription.setStalled',
    'send.maximumBitcoin',
    'send.readAhead',
  ])('does not keep the wallet unlocked for %s', async (operation) => {
    vi.setSystemTime(autoLockDeadline - 60_000)
    await recordOperationActivity(operation)
    vi.setSystemTime(pastAutoLock)
    await lockIfIdle()

    expect(await unlocked()).toBe(false)
  })

  it.each<OperationName>([
    'session.touch',
    'send.prepareBitcoin',
    'wallet.select',
    'wallet.newReceiveAddress',
    'wallet.issueReceiveAddress',
    'wallet.newOrdinalsAddress',
    'wallet.chooseOrdinalsAddress',
    'wallet.removeOrdinalsAddress',
    'wallet.scanMoreAddresses',
  ])('keeps the wallet unlocked after %s', async (operation) => {
    vi.setSystemTime(autoLockDeadline - 60_000)
    await recordOperationActivity(operation)
    vi.setSystemTime(pastAutoLock)
    await lockIfIdle()

    expect(await unlocked()).toBe(true)
  })
})

describe('operations past the auto-lock deadline', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(sessionStart)
    await startWallet()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('locks for an operation that comes past the deadline before the sweep, and refuses it as locked', async () => {
    const { id } = await requireActiveWallet()
    const lockListener = vi.fn()

    onLock(lockListener)
    vi.setSystemTime(pastAutoLock)

    expect(await route('wallet.rename', { walletId: id, name: 'Late' })).toEqual(lockedAnswer)
    expect(await unlocked()).toBe(false)
    expect(lockListener).toHaveBeenCalledOnce()
  })

  it('changes no setting for an operation that comes past the deadline', async () => {
    vi.setSystemTime(pastAutoLock)

    expect(await route('settings.setAutoLock', { minutes: 'never' })).toEqual(lockedAnswer)
    expect((await loadSettings()).autoLockMinutes).toBe(defaultAutoLockMinutes)
    expect(await unlocked()).toBe(false)
  })

  it('serves no passive operation from a session past its deadline', async () => {
    vi.setSystemTime(pastAutoLock)

    expect(await route('app.state', null)).toMatchObject({
      ok: true,
      result: { vault: { unlocked: false }, wallets: [] },
    })
    expect(await unlocked()).toBe(false)
  })

  it('locks a session that lost the time of its last activity', async () => {
    await fakeBrowser.storage.session.remove(sessionKeys.lastActivityAt)

    expect(await route('app.state', null)).toMatchObject({
      ok: true,
      result: { vault: { unlocked: false } },
    })
    expect(await unlocked()).toBe(false)
  })

  it('keeps no time of activity while locked', async () => {
    await lock()
    await recordOperationActivity('session.touch')

    expect(await fakeBrowser.storage.session.get(sessionKeys.lastActivityAt)).toEqual({})
  })

  it('puts the deadline off for an operation just inside it', async () => {
    const { id } = await requireActiveWallet()

    vi.setSystemTime(autoLockDeadline - 1_000)

    expect(await route('wallet.rename', { walletId: id, name: 'In time' })).toEqual({
      ok: true,
      result: null,
    })

    vi.setSystemTime(pastAutoLock)

    expect(await route('app.state', null)).toMatchObject({
      ok: true,
      result: { vault: { unlocked: true } },
    })
    expect(await unlocked()).toBe(true)
  })

  it('keeps a session whose auto-lock is never, however long nothing is done', async () => {
    await setAutoLockMinutes('never')
    vi.setSystemTime(pastAutoLock + 30 * 24 * 60 * 60_000)
    await lockIfIdle()

    expect(await route('app.state', null)).toMatchObject({
      ok: true,
      result: { vault: { unlocked: true } },
    })
    expect(await unlocked()).toBe(true)
  })

  it('locks a session whose auto-lock is never once it lost the time of its last activity', async () => {
    await setAutoLockMinutes('never')
    await fakeBrowser.storage.session.remove(sessionKeys.lastActivityAt)
    await lockIfIdle()

    expect(await unlocked()).toBe(false)
  })

  it('locks a session whose stored auto-lock time is neither a number nor never', async () => {
    await fakeBrowser.storage.local.set({
      [localKeys.settings]: { ...(await loadSettings()), autoLockMinutes: 'soon' },
    })
    await lockIfIdle()

    expect(await unlocked()).toBe(false)
  })

  it('takes only the auto-lock times it offers', async () => {
    await expect(route('settings.setAutoLock', { minutes: 0 as never })).resolves.toMatchObject({
      ok: false,
      error: 'Choose one of the offered auto-lock times',
    })
    await expect(route('settings.setAutoLock', { minutes: 'never' })).resolves.toEqual({
      ok: true,
      result: null,
    })
  })
})

describe('when Chrome refuses to remove the session on lock', () => {
  beforeEach(async () => {
    await startWallet()
    vi.spyOn(fakeBrowser.storage.session, 'remove').mockRejectedValueOnce(
      new Error('Cannot remove'),
    )
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('leaves no usable key for a restarted service worker', async () => {
    await expect(lock()).rejects.toThrow('Cannot remove')
    await restartServiceWorker()
    const worker = await import('../src/background/services/session')
    await expect(worker.recordOperationActivity('settings.setAutoLock')).rejects.toThrow(
      worker.LockedError,
    )
    expect((await worker.vaultStatus()).unlocked).toBe(false)
    await expect(worker.requireSession()).rejects.toThrow(worker.LockedError)
  })

  it('requires a fresh unlock even if Chrome also refuses to overwrite the key', async () => {
    const locked = vi.fn()
    onLock(locked)
    vi.spyOn(fakeBrowser.storage.session, 'set').mockRejectedValueOnce(new Error('Cannot write'))
    await expect(lock()).rejects.toThrow('Cannot remove')
    expect(await route('app.state', null)).toMatchObject({
      ok: true,
      result: { vault: { unlocked: false }, wallets: [] },
    })
    expect(locked).toHaveBeenCalledOnce()
    await expect(requireSession()).rejects.toThrow(LockedError)
    expect(await route('settings.setAutoLock', { minutes: 'never' })).toEqual(lockedAnswer)
    expect(await route('vault.unlock', { password: vaultPassword })).toMatchObject({
      ok: true,
      result: { vault: { unlocked: true } },
    })
  })
})

describe('operations while Saffron is locked', () => {
  const passkey = {
    credentialId: 'phone',
    prfSalt: base64.encode(new Uint8Array(prfSaltLength)),
    prfOutput: base64.encode(new Uint8Array(32).fill(7)),
    label: 'Phone',
  }

  beforeEach(async () => {
    await startWallet()
    await lock()
  })

  // Their services ask for no session, so only the router stands between a locked Saffron and them.
  it('refuses what no locked screen sends', async () => {
    const opened = vi.spyOn(fakeBrowser.tabs, 'create')

    expect(await route('settings.setAutoLock', { minutes: 'never' })).toEqual(lockedAnswer)
    expect(await route('settings.setCollections', { enabled: false })).toEqual(lockedAnswer)
    expect(await route('wallet.cachedTotals', null)).toEqual(lockedAnswer)
    expect(await route('portal.openNew', null)).toEqual(lockedAnswer)
    expect(await route('chain.health', null)).toEqual(lockedAnswer)
    expect(await route('fees.estimate', null)).toEqual(lockedAnswer)
    expect(await route('send.cancel', null)).toEqual(lockedAnswer)

    expect(await loadSettings()).toMatchObject({
      autoLockMinutes: defaultAutoLockMinutes,
      collections: true,
    })
    expect(opened).not.toHaveBeenCalled()

    opened.mockRestore()
  })

  it("takes a No to a site's request from a window that hasn't heard of the lock", async () => {
    expect(await route('approval.reject', { requestId: 'ended', pauseSite: false })).toMatchObject({
      ok: false,
      error: 'This request is no longer waiting. Try again from the site.',
    })
  })

  it('answers the unlock screen', async () => {
    expect(await route('app.state', null)).toMatchObject({
      ok: true,
      result: { vault: { exists: true, unlocked: false } },
    })
    expect(await route('session.touch', null)).toEqual({ ok: true, result: null })
    expect(await route('vault.lock', null)).toEqual({ ok: true, result: null })
    expect(await route('vault.unlock', { password: vaultPassword })).toMatchObject({
      ok: true,
      result: { vault: { unlocked: true } },
    })
  })

  it('resets from the unlock screen, and answers onboarding up to the vault it makes', async () => {
    expect(await route('vault.reset', null)).toEqual({ ok: true, result: null })
    expect(await route('app.state', null)).toMatchObject({
      ok: true,
      result: { vault: { exists: false } },
    })
    expect(await route('wallet.generateMnemonic', { wordCount: 12 })).toMatchObject({ ok: true })
    expect(await route('wallet.validateImport', { mnemonic })).toEqual({ ok: true, result: null })
    expect(await route('clipboard.clearLater', null)).toEqual({ ok: true, result: null })
    await fakeBrowser.alarms.clear(clearClipboardAlarm)

    expect(await route('vault.create', { password: vaultPassword })).toEqual({
      ok: true,
      result: null,
    })
    expect(await route('wallet.addMnemonic', { name: '', mnemonic, passphrase: '' })).toMatchObject(
      { ok: true },
    )
  })

  it('makes a vault with a passkey, and unlocks it with one', async () => {
    await route('vault.reset', null)

    expect(await route('vault.createWithPasskey', passkey)).toEqual({ ok: true, result: null })

    await lock()

    expect(
      await route('vault.unlockWithPasskey', {
        credentialId: passkey.credentialId,
        prfOutput: passkey.prfOutput,
      }),
    ).toMatchObject({ ok: true, result: { vault: { unlocked: true } } })
  })

  it('clears or explicitly keeps every session storage key on lock', () => {
    const cleared = new Set(clearedOnLockKeys)

    for (const [name, entry] of Object.entries(sessionKeys)) {
      const sample =
        typeof entry === 'string'
          ? entry
          : (entry as (first: string, second: string) => string)('wallet', 'regtest')

      expect(cleared.has(sample) || survivesLock(sample), name).toBe(true)
      expect(cleared.has(sample) && survivesLock(sample), name).toBe(false)
    }
  })
})
