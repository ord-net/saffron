import { h } from 'preact'
import { act } from 'preact/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import type { OperationResponse } from '../src/messaging/operations'
import { sessionKeys } from '../src/shared/storage-keys'
import type { AppState } from '../src/shared/wallet-types'
import { HomeScreen } from '../src/ui/pages/popup/home/home-screen'
import { PopupApp } from '../src/ui/pages/popup/popup-app'
import { appState, resetSyncTracking } from '../src/ui/stores/app'
import { navigate, resetTo } from '../src/ui/stores/navigation'
import {
  bitcoinDraftKey,
  clearSendDrafts,
  sendDrafts,
  updateDraft,
} from '../src/ui/stores/send-draft'
import { surface } from '../src/ui/stores/surface'
import {
  buttonNamed,
  click,
  type HeldRequest,
  menuItemNamed,
  screen,
  serve,
  settle,
  show,
  walletState,
} from './popup-render'

const lockRefusal = 'Saffron could not lock. Reload Saffron and try again.'

function alerts(): string[] {
  return [...screen().querySelectorAll('[role="alert"]')].map((alert) => alert.textContent ?? '')
}

function lockedState(): AppState {
  const state = walletState()

  return { ...state, vault: { ...state.vault, unlocked: false } }
}

async function showPopup(lockAnswer: OperationResponse | 'hold'): Promise<HeldRequest[]> {
  let locked = false

  const { held } = serve((request) => {
    if (request.operation === 'app.state') {
      return { ok: true, result: locked ? lockedState() : walletState() }
    }

    if (request.operation !== 'vault.lock') return 'hold'

    locked = lockAnswer !== 'hold' && lockAnswer.ok

    return lockAnswer
  })

  await show(h(PopupApp, { remembers: true }))
  await settle()

  return held
}

async function draftASend(): Promise<void> {
  await act(() => navigate({ name: 'send' }))
  await act(() => updateDraft(bitcoinDraftKey, { recipient: 'bcrt1qrecipient' }))
}

async function pressLockShortcut(): Promise<void> {
  await act(() => {
    document.dispatchEvent(Object.assign(new window.Event('keydown'), { key: 'l', metaKey: true }))
  })
  await settle()
}

async function pressHomeLock(): Promise<void> {
  await click(screen().querySelector('button[aria-label="Lock"]') ?? undefined)
  await settle()
}

async function pressLockNow(): Promise<void> {
  await act(() => navigate({ name: 'settings' }))
  await vi.waitFor(() => expect(buttonNamed('Lock now')).toBeDefined())
  await click(buttonNamed('Lock now'))
  await settle()
}

// Chrome gives the toolbar's popup and the side panel no tab, and a page in a tab its own.
function openOutsideTabs(): void {
  vi.spyOn(fakeBrowser.tabs, 'getCurrent').mockResolvedValue(undefined)
}

async function openInTab(): Promise<void> {
  await fakeBrowser.tabs.create({ url: 'popup.html', active: true })
}

describe('locking from the popup', () => {
  beforeEach(() => {
    fakeBrowser.reset()
    resetSyncTracking()
    resetTo({ name: 'home' })
    appState.value = walletState()
  })

  afterEach(async () => {
    await show(null)
    clearSendDrafts()
    surface.value = 'popup'
    vi.restoreAllMocks()
  })

  it("shows why Home's Lock failed", async () => {
    await showPopup({ ok: false, error: lockRefusal })
    await pressHomeLock()

    expect(alerts()).toContain(lockRefusal)
  })

  it("shows why Settings' Lock now failed", async () => {
    await showPopup({ ok: false, error: lockRefusal })
    await pressLockNow()

    expect(alerts()).toContain(lockRefusal)
  })

  it('shows why the Cmd+L shortcut failed on Send, and keeps the draft', async () => {
    await showPopup({ ok: false, error: lockRefusal })
    await draftASend()
    await pressLockShortcut()

    expect(alerts()).toContain(lockRefusal)
    expect(sendDrafts.value[bitcoinDraftKey]?.recipient).toBe('bcrt1qrecipient')
  })

  it('clears the drafts only once the lock succeeded', async () => {
    const held = await showPopup('hold')

    await draftASend()
    await pressLockShortcut()

    expect(sendDrafts.value[bitcoinDraftKey]?.recipient).toBe('bcrt1qrecipient')

    held
      .find(({ request }) => request.operation === 'vault.lock')
      ?.respond({ ok: true, result: null })
    await settle()

    expect(sendDrafts.value).toEqual({})
    expect(alerts()).not.toContain(lockRefusal)
  })

  it('shows the cleanup error on Unlock when Chrome only cleared the key', async () => {
    let locked = false
    const { held } = serve(({ operation }) =>
      operation === 'app.state'
        ? { ok: true, result: locked ? lockedState() : walletState() }
        : 'hold',
    )
    await fakeBrowser.storage.session.set({ [sessionKeys.dataKey]: 'key' })
    await show(h(PopupApp, { remembers: true }))
    await settle()
    await pressLockNow()

    locked = true
    await fakeBrowser.storage.session.set({ [sessionKeys.dataKey]: null })
    held
      .find(({ request }) => request.operation === 'vault.lock')
      ?.respond({
        ok: false,
        error: 'Cannot remove session data',
      })
    await settle()

    expect(buttonNamed('Unlock')).toBeDefined()
    expect(alerts().join(' ')).toContain('Cannot remove session data')
  })

  it.each([
    ["Home's Lock", pressHomeLock],
    ["Settings' Lock now", pressLockNow],
    ['the Cmd+L shortcut', pressLockShortcut],
  ])("closes the toolbar's popup once %s locked", async (_name, pressLock) => {
    const closed = vi.spyOn(window, 'close')

    openOutsideTabs()
    await showPopup({ ok: true, result: null })
    await pressLock()

    expect(closed).toHaveBeenCalled()
  })

  it("keeps the toolbar's popup open when the lock failed", async () => {
    const closed = vi.spyOn(window, 'close')

    openOutsideTabs()
    await showPopup({ ok: false, error: lockRefusal })
    await pressHomeLock()

    expect(closed).not.toHaveBeenCalled()
    expect(alerts()).toContain(lockRefusal)
  })

  it('keeps the side panel open, at the unlock screen', async () => {
    const closed = vi.spyOn(window, 'close')

    openOutsideTabs()
    surface.value = 'side-panel'
    await showPopup({ ok: true, result: null })
    await pressHomeLock()

    expect(closed).not.toHaveBeenCalled()
    expect(buttonNamed('Unlock')).toBeDefined()
  })

  it("keeps the popup's page in a tab open, at the unlock screen", async () => {
    const closed = vi.spyOn(window, 'close')

    await openInTab()
    await showPopup({ ok: true, result: null })
    await pressHomeLock()

    expect(closed).not.toHaveBeenCalled()
    expect(buttonNamed('Unlock')).toBeDefined()
  })
})

describe('opening the side panel', () => {
  beforeEach(() => {
    fakeBrowser.reset()
    resetSyncTracking()
    appState.value = walletState()
    surface.value = 'popup'
  })

  afterEach(async () => {
    await show(null)
  })

  it('says why Chrome could not open it', async () => {
    serve(() => 'hold')
    await show(h(HomeScreen, {}))
    await click(menuItemNamed('More', 'Open in side panel'))
    await settle()

    expect(alerts()).toContain("Saffron couldn't find its window")
  })
})
