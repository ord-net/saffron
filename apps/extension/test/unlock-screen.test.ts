import { h } from 'preact'
import { act } from 'preact/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import { settleMilliseconds } from '../src/ui/hooks/settled-window'
import { UnlockScreen } from '../src/ui/pages/popup/unlock-screen'
import * as webauthn from '../src/ui/passkeys/webauthn'
import * as app from '../src/ui/stores/app'
import { appState, clearUnlockedState, refreshAppState } from '../src/ui/stores/app'
import {
  buttonNamed,
  click,
  fieldLabelled,
  focusedDuring,
  remoteWalletState,
  requestsFor,
  screen,
  serve,
  settle,
  show,
  showBeforeAFrame,
  submitEvent,
  typeInto,
  walletState,
} from './popup-render'

const locked = {
  ...walletState(),
  vault: { exists: true, unlocked: false, hasPassword: true, passkeys: [] },
}

function resetButton(): Element | undefined {
  return [...(screen().querySelector('dialog')?.querySelectorAll('button') ?? [])].find(
    (button) => button.textContent === 'Reset',
  )
}

// linkedom runs a button's listener again when its click bubbles to the dialog's own listener, so
// this click doesn't bubble.
async function pressReset(): Promise<void> {
  const button = resetButton()

  if (!button) throw new Error('No Reset to click')

  await act(() => {
    button.dispatchEvent(new window.Event('click'))
  })
}

async function waitFor(milliseconds: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(milliseconds)
  })
}

describe('the unlock screen as it shows', () => {
  beforeEach(() => {
    fakeBrowser.reset()
    appState.value = locked
  })

  afterEach(async () => {
    vi.useRealTimers()
    await show(null)
    vi.restoreAllMocks()
    Reflect.deleteProperty(document, 'hasFocus')
  })

  function offerPasskey() {
    vi.spyOn(app, 'takePasskeyPrompt').mockReturnValueOnce(true)
    vi.spyOn(webauthn, 'passkeysSupported').mockReturnValue(true)
    const prompt = vi.spyOn(webauthn, 'evaluatePasskey').mockRejectedValue(new Error('Dismissed'))
    const passkeys = [{ credentialId: 'id', prfSalt: 'salt', label: 'Key', createdAt: 1 }]
    appState.value = { ...locked, vault: { ...locked.vault, passkeys } }

    return { prompt, passkeys }
  }

  it('starts the automatic passkey prompt before the first frame when focused', async () => {
    vi.useFakeTimers()
    document.hasFocus = () => true
    const { prompt, passkeys } = offerPasskey()

    await showBeforeAFrame(h(UnlockScreen, { offersReset: true }))
    expect(prompt).toHaveBeenCalledExactlyOnceWith(passkeys)
    expect(screen().textContent).not.toContain('Dismissed')
  })

  it('asks once on first focus when the screen mounted without it', async () => {
    document.hasFocus = () => false
    const { prompt, passkeys } = offerPasskey()

    await show(h(UnlockScreen, { offersReset: true }))
    expect(prompt).not.toHaveBeenCalled()

    document.hasFocus = () => true
    await act(() => {
      window.dispatchEvent(new window.Event('focus'))
      window.dispatchEvent(new window.Event('focus'))
    })
    expect(prompt).toHaveBeenCalledExactlyOnceWith(passkeys)
    expect(screen().textContent).not.toContain('Dismissed')
  })

  it('cancels the pending prompt if the unlock screen closes before focus', async () => {
    document.hasFocus = () => false
    const { prompt } = offerPasskey()

    await show(h(UnlockScreen, { offersReset: true }))
    await show(null)
    document.hasFocus = () => true
    window.dispatchEvent(new window.Event('focus'))
    expect(prompt).not.toHaveBeenCalled()
  })

  it('takes the keyboard for the password before a frame is drawn, so keys typed at once land in it', async () => {
    vi.useFakeTimers()

    const focused = await focusedDuring(() =>
      showBeforeAFrame(h(UnlockScreen, { offersReset: true })),
    )

    expect(focused).toEqual([fieldLabelled('Password')])
  })
})

describe('resetting from the unlock screen', () => {
  beforeEach(() => {
    fakeBrowser.reset()
    appState.value = locked
  })

  afterEach(async () => {
    vi.useRealTimers()
    await show(null)
  })

  // Any other extension can open Saffron's popup page in a window it places, with no permission,
  // so "Forgot your password?" and Reset could be the two clicks of a page's lure, and Reset
  // removes every wallet.
  it('refuses a Reset pressed before its sheet has been open a moment, as the second click of a double-click is', async () => {
    const { requests } = serve((request) => ({
      ok: true,
      result: request.operation === 'app.state' ? locked : null,
    }))

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await show(h(UnlockScreen, { offersReset: true }))
    await click(buttonNamed('Forgot your password?'))

    expect(screen().querySelector('dialog')?.textContent).toContain(
      'permanently deletes all saved contacts',
    )
    expect(resetButton()?.getAttribute('aria-disabled')).toBe('true')

    await pressReset()
    await waitFor(settleMilliseconds - 1)
    await pressReset()

    expect(requestsFor(requests, 'vault.reset')).toBe(0)

    await waitFor(1)

    expect(resetButton()?.getAttribute('aria-disabled')).toBe('false')

    await pressReset()
    vi.useRealTimers()
    await settle()

    expect(requestsFor(requests, 'vault.reset')).toBe(1)
  })

  it('waits again each time the sheet opens', async () => {
    const { requests } = serve(() => ({ ok: true, result: null }))

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await show(h(UnlockScreen, { offersReset: true }))
    await click(buttonNamed('Forgot your password?'))
    await waitFor(settleMilliseconds)
    await click(buttonNamed('Cancel'))
    await click(buttonNamed('Forgot your password?'))
    await pressReset()

    expect(resetButton()?.getAttribute('aria-disabled')).toBe('true')
    expect(requestsFor(requests, 'vault.reset')).toBe(0)
  })

  it('re-enables Unlock when an in-flight unlock is superseded by a lock', async () => {
    const lockedRemote = {
      ...remoteWalletState(),
      vault: { exists: true, unlocked: false, hasPassword: true, passkeys: [] },
      wallets: [],
      activeWalletId: null,
    }
    const { held, requests } = serve((request) => {
      if (request.operation === 'app.state') return { ok: true, result: lockedRemote }
      if (request.operation === 'vault.unlock') return 'hold'

      return { ok: true, result: null }
    })

    await show(h(UnlockScreen, { offersReset: true }))
    await typeInto(fieldLabelled('Password'), 'correct horse battery')
    await act(() => {
      screen().querySelector('form')?.dispatchEvent(submitEvent())
    })
    await settle()

    expect((buttonNamed('Unlock') as HTMLButtonElement | undefined)?.disabled).toBe(true)

    clearUnlockedState()
    await refreshAppState()
    held[0]?.respond({ ok: true, result: remoteWalletState() })
    await settle()

    expect((buttonNamed('Unlock') as HTMLButtonElement | undefined)?.disabled).toBe(false)

    await act(() => {
      screen().querySelector('form')?.dispatchEvent(submitEvent())
    })
    await settle()

    expect(requestsFor(requests, 'vault.unlock')).toBe(2)
  })

  it('still reports a wrong-password error if a passive focus refresh runs during unlock', async () => {
    const lockedRemote = {
      ...remoteWalletState(),
      vault: { exists: true, unlocked: false, hasPassword: true, passkeys: [] },
      wallets: [],
      activeWalletId: null,
    }
    const { held } = serve((request) => {
      if (request.operation === 'app.state') return { ok: true, result: lockedRemote }
      if (request.operation === 'vault.unlock') return 'hold'

      return { ok: true, result: null }
    })

    await show(h(UnlockScreen, { offersReset: true }))
    await typeInto(fieldLabelled('Password'), 'wrong password')
    await act(() => {
      screen().querySelector('form')?.dispatchEvent(submitEvent())
    })
    await settle()

    await refreshAppState()
    held[0]?.respond({ ok: false, error: 'Wrong password' })
    await settle()

    expect(screen().textContent).toContain('Wrong password')
    expect((buttonNamed('Unlock') as HTMLButtonElement | undefined)?.disabled).toBe(false)
  })
})
