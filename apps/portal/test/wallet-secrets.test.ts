import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PortalSession } from '../src/account/session'
import { newWalletSecret, walletIdOf } from '../src/events/wallet-keys'
import { addressSession, saffronSession } from './session-fixture'

vi.mock('../src/account/account-api', () => ({
  deleteSession: vi.fn(async () => {}),
  readWalletList: vi.fn(),
  writeWalletList: vi.fn(),
}))

// The modules read the browser's storage as they load, as after a reload.
async function loaded() {
  vi.resetModules()

  const secrets = await import('../src/account/wallet-secrets')
  const list = await import('../src/account/wallet-list')

  await list.loadWalletList(addressSession)

  return { ...secrets, ...list }
}

// The tab as it loads with this session in the browser, or with none.
async function loadedAs(session: PortalSession | null) {
  if (session) localStorage.setItem('saffron-portal-session', JSON.stringify(session))
  else localStorage.removeItem('saffron-portal-session')

  vi.resetModules()

  return import('../src/account/wallet-secrets')
}

// A signed-in tab: the modules read the stored session as they load.
beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  localStorage.setItem('saffron-portal-session', JSON.stringify(addressSession))
})

describe("a wallet's secret from its ID", () => {
  it('finds a wallet opened in this tab after a reload, before the list has it', async () => {
    const secret = newWalletSecret()
    const first = await loaded()

    expect(first.noteOpenedWallet(secret)).toBe(walletIdOf(secret))
    expect(first.walletSecret(walletIdOf(secret))).toBe(secret)

    const reloaded = await loaded()

    expect(reloaded.walletList.value).toEqual([])
    expect(reloaded.walletSecret(walletIdOf(secret))).toBe(secret)
    expect(reloaded.walletSecret(walletIdOf(newWalletSecret()))).toBeNull()
  })

  it('finds a listed wallet, and neither once it is forgotten, so only its link brings it back', async () => {
    const vault = newWalletSecret()
    const treasury = newWalletSecret()
    const first = await loaded()

    first.noteOpenedWallet(vault)
    first.noteOpenedWallet(treasury)
    await first.rememberWallet(vault, 'Vault')
    await first.leaveWallet(vault)

    expect(first.walletList.value).toEqual([])
    expect(first.walletSecret(walletIdOf(vault))).toBeNull()
    expect(first.walletSecret(walletIdOf(treasury))).toBe(treasury)
    expect((await loaded()).walletSecret(walletIdOf(vault))).toBeNull()
  })

  it('forgets the wallets opened in this tab when the account signs out', async () => {
    const secret = newWalletSecret()
    const first = await loaded()
    const { signOut } = await import('../src/account/sign-in')
    const { startSession } = await import('../src/account/session')

    startSession(addressSession)
    first.noteOpenedWallet(secret)
    await signOut(addressSession)

    expect(first.walletSecret(walletIdOf(secret))).toBeNull()
    expect((await loaded()).walletSecret(walletIdOf(secret))).toBeNull()
  })

  // Any page can send a signed-in tab to an invite link, so a wallet opened that way waits for the
  // user before the portal joins it or the list takes it.
  it('holds a wallet opened by its invite link until the user opens it, after a reload too', async () => {
    const secret = newWalletSecret()
    const first = await loaded()

    expect(first.noteInvitedWallet(secret)).toBe(walletIdOf(secret))
    expect(first.walletSecret(walletIdOf(secret))).toBe(secret)
    expect(first.awaitsInvite(secret)).toBe(true)
    expect(first.walletList.value).toEqual([])

    const reloaded = await loaded()

    expect(reloaded.awaitsInvite(secret)).toBe(true)

    reloaded.acceptInvite(secret)

    expect(reloaded.awaitsInvite(secret)).toBe(false)
    expect((await loaded()).awaitsInvite(secret)).toBe(false)
  })

  it('asks nothing for the link of a wallet already listed, or one made here', async () => {
    const listed = newWalletSecret()
    const made = newWalletSecret()
    const first = await loaded()

    await first.rememberWallet(listed, 'Vault')
    first.noteInvitedWallet(listed)
    first.noteOpenedWallet(made)

    expect(first.awaitsInvite(listed)).toBe(false)
    expect(first.awaitsInvite(made)).toBe(false)
  })

  it('forgets an invite the user turns down, and every one when the account signs out', async () => {
    const declined = newWalletSecret()
    const waiting = newWalletSecret()
    const first = await loaded()
    const { signOut } = await import('../src/account/sign-in')
    const { startSession } = await import('../src/account/session')

    startSession(addressSession)
    first.noteInvitedWallet(declined)
    first.noteInvitedWallet(waiting)
    await first.leaveWallet(declined)

    expect(first.walletSecret(walletIdOf(declined))).toBeNull()
    expect(first.awaitsInvite(declined)).toBe(false)
    expect(first.awaitsInvite(waiting)).toBe(true)

    await signOut(addressSession)

    expect((await loaded()).awaitsInvite(waiting)).toBe(false)
  })

  // The next account to sign in on the tab would otherwise open them with no asking.
  it('forgets the wallets a tab opened when the relay ends its session', async () => {
    const opened = newWalletSecret()
    const invited = newWalletSecret()
    const first = await loaded()
    const { endSession, startSession } = await import('../src/account/session')

    startSession(addressSession)
    first.noteOpenedWallet(opened)
    first.noteInvitedWallet(invited)
    endSession(addressSession)

    expect(first.walletSecret(walletIdOf(opened))).toBeNull()
    expect(first.walletSecret(walletIdOf(invited))).toBeNull()
    expect(first.awaitsInvite(invited)).toBe(false)
  })

  // A sign-in in another tab leaves this tab's session be, so two tabs never end each other's.
  it("ends the session, and forgets the wallets its tab opened, once another tab signs it out and not another's", async () => {
    const opened = newWalletSecret()
    const first = await loaded()
    const { currentSession, endRemovedSession, startSession } = await import(
      '../src/account/session'
    )

    startSession(addressSession)
    first.noteOpenedWallet(opened)
    endRemovedSession(JSON.stringify({ ...addressSession, session: 'U'.repeat(43) }))

    expect(currentSession.value).toEqual(addressSession)

    endRemovedSession(JSON.stringify(addressSession))

    expect(currentSession.value).toBeNull()
    expect(first.walletSecret(walletIdOf(opened))).toBeNull()
  })

  // A tab closed while the relay is slow would otherwise leave the session for the next to open.
  it('signs out of this browser before the relay answers, and when it never does', async () => {
    const opened = newWalletSecret()
    const first = await loaded()
    const { deleteSession } = await import('../src/account/account-api')
    const { signOut } = await import('../src/account/sign-in')
    const { currentSession, startSession } = await import('../src/account/session')

    vi.mocked(deleteSession).mockReturnValueOnce(new Promise(() => {}))
    startSession(addressSession)
    first.noteOpenedWallet(opened)
    signOut(addressSession)

    expect(currentSession.value).toBeNull()
    expect(localStorage.getItem('saffron-portal-session')).toBeNull()
    expect(first.walletSecret(walletIdOf(opened))).toBeNull()
  })

  it('keeps a late sign-out failure out of the next session', async () => {
    await loaded()
    const { deleteSession } = await import('../src/account/account-api')
    const { signOut } = await import('../src/account/sign-in')
    const { currentSession, signOutStatus, startSession } = await import('../src/account/session')

    vi.mocked(deleteSession).mockRejectedValueOnce(new Error('Offline'))
    const ending = signOut(addressSession)

    startSession(saffronSession)
    await expect(ending).rejects.toThrow('Offline')

    expect(currentSession.value).toEqual(saffronSession)
    expect(signOutStatus.value).toBeNull()
  })

  // A session that expired, or was signed out in another tab, ends with nobody to hear it.
  it('forgets the wallets a tab opened when it loads with no session', async () => {
    const secret = newWalletSecret()
    const first = await loaded()

    first.noteOpenedWallet(secret)
    first.noteInvitedWallet(secret)
    localStorage.removeItem('saffron-portal-session')

    const reloaded = await loaded()

    expect(reloaded.walletSecret(walletIdOf(secret))).toBeNull()
    expect(reloaded.awaitsInvite(secret)).toBe(false)
  })

  // Every tab shares the browser's session and keeps what it opened itself, so after a sign-out
  // and another account's sign-in in another tab, this one loads as that account.
  it('opens none of the wallets a tab opened once it loads as another account', async () => {
    const invited = newWalletSecret()
    const made = newWalletSecret()
    const tab = await loadedAs(null)
    const { startSession } = await import('../src/account/session')

    tab.noteInvitedWallet(invited)
    startSession(addressSession)
    tab.acceptInvite(invited)
    tab.noteOpenedWallet(made)

    const reloaded = await loadedAs(saffronSession)

    expect(reloaded.walletSecret(walletIdOf(invited))).toBeNull()
    expect(reloaded.walletSecret(walletIdOf(made))).toBeNull()
  })

  it('keeps a link opened before any sign-in waiting for whoever signs in next', async () => {
    const secret = newWalletSecret()

    ;(await loadedAs(null)).noteInvitedWallet(secret)

    const signedIn = await loadedAs(saffronSession)

    expect(signedIn.walletSecret(walletIdOf(secret))).toBe(secret)
    expect(signedIn.awaitsInvite(secret)).toBe(true)
  })

  it('drops an unanswered invite even when the tab cannot remove it at sign-out', async () => {
    const tab = await loadedAs(null)
    const { endSession, startSession } = await import('../src/account/session')
    const pending = tab.noteInvitedWallet(newWalletSecret())

    startSession(addressSession)
    const removal = vi.spyOn(sessionStorage, 'removeItem').mockImplementationOnce(() => {
      throw new Error('Storage unavailable')
    })

    try {
      expect(endSession(addressSession)).toEqual({ browserFailed: true, relay: null })
    } finally {
      removal.mockRestore()
    }

    startSession(saffronSession)
    expect(tab.walletSecret(pending)).toBeNull()

    const fresh = newWalletSecret()
    tab.noteInvitedWallet(fresh)
    expect(tab.awaitsInvite(fresh)).toBe(true)
    expect(tab.walletSecret(pending)).toBeNull()
  })

  it('reads none from a tab whose opened wallets are damaged', async () => {
    const secret = newWalletSecret()

    sessionStorage.setItem(
      'saffron-portal-opened-wallets',
      JSON.stringify({ account: null, opened: [secret, 7], invited: [] }),
    )

    expect((await loaded()).walletSecret(walletIdOf(secret))).toBeNull()
  })
})
