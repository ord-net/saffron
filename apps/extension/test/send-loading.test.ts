import { h } from 'preact'
import { act } from 'preact/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import type { SendPreview } from '../src/shared/wallet-types'
import { PopupApp } from '../src/ui/pages/popup/popup-app'
import { appState, resetSyncTracking } from '../src/ui/stores/app'
import { currentScreen, navigate, resetTo, restoreStack } from '../src/ui/stores/navigation'
import {
  buttonLabelled,
  click,
  feeOptions,
  regtestRecipient,
  requestsFor,
  screen,
  serve,
  settle,
  show,
  walletState,
} from './popup-render'

// The step that says a send went out is the last of a send's steps to load.
vi.mock('../src/ui/pages/popup/send/sent-screen', () => {
  throw new Error('The page did not load')
})

const preview: SendPreview = {
  planId: 'plan',
  kind: 'bitcoin',
  picked: false,
  recipient: regtestRecipient,
  amount: '10000',
  fee: '141',
  feeRate: 1,
  virtualSize: 141,
  leaving: '10141',
  spendPath: null,
  inputs: [],
  outputs: [{ address: 'bcrt1qchange', value: '39859', kind: 'change', own: false }],
  warnings: [],
  recipientCheck: { kind: 'first-time' },
  needsRecipientCheck: false,
  bump: null,
}

async function showPopup() {
  const served = serve((request) => {
    if (request.operation === 'app.state') return { ok: true, result: walletState() }
    if (request.operation === 'fees.estimate') return { ok: true, result: feeOptions }
    if (request.operation === 'wallet.sync') return 'hold'

    return { ok: true, result: null }
  })

  await show(h(PopupApp, { remembers: false }))
  await settle()

  return served
}

function title(): string | undefined {
  return screen().querySelector('h1')?.textContent
}

beforeEach(() => {
  fakeBrowser.reset()
  resetSyncTracking()
  resetTo({ name: 'home' })
  appState.value = walletState()
})

afterEach(async () => {
  await show(null)
  resetTo({ name: 'home' })
})

describe("a page that can't load every step of a send", () => {
  it('opens no Send, where a send would be prepared that it could not review or see go out', async () => {
    await showPopup()
    await act(() => navigate({ name: 'send' }))
    await settle()

    expect(title()).toBe("Couldn't open this page")
    expect(screen().querySelector('form')).toBeNull()

    await click(buttonLabelled('Back'))

    expect(currentScreen.value).toEqual({ name: 'home' })
  })

  it('opens no Review it remembers, and cancels that send as Back leaves', async () => {
    restoreStack([
      { name: 'home' },
      { name: 'send' },
      { name: 'review', preview, feeOptions: null },
    ])

    const { requests } = await showPopup()

    expect(title()).toBe("Couldn't open this page")
    expect(screen().textContent).not.toContain('Confirm and send')
    expect(requestsFor(requests, 'send.cancel')).toBe(0)

    await click(buttonLabelled('Back'))
    await settle()

    expect(requestsFor(requests, 'send.cancel')).toBe(1)
    expect(currentScreen.value).toEqual({ name: 'send' })
  })
})
