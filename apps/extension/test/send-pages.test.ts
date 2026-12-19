import { type ComponentChild, h } from 'preact'
import { act } from 'preact/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import type { OperationRequest, OperationResponse } from '../src/messaging/operations'
import type { SendPreview } from '../src/shared/wallet-types'
import { PopupApp } from '../src/ui/pages/popup/popup-app'
import { ReviewScreen } from '../src/ui/pages/popup/send/review-screen'
import { SendScreen } from '../src/ui/pages/popup/send/send-screen'
import { appState, resetSyncTracking } from '../src/ui/stores/app'
import { forgetFeeEstimates } from '../src/ui/stores/fee-estimates'
import {
  currentScreen,
  navigate,
  resetTo,
  restoreStack,
  screenStack,
} from '../src/ui/stores/navigation'
import { bitcoinDraftKey, clearSendDrafts, updateDraft } from '../src/ui/stores/send-draft'
import {
  buttonNamed,
  click,
  feeOptions,
  fieldLabelled,
  nameRecipient,
  regtestRecipient,
  requestsFor,
  screen,
  serve,
  settle,
  show,
  submitEvent,
  typeInto,
  walletSnapshot,
  walletState,
} from './popup-render'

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

type Backend = (request: OperationRequest) => OperationResponse | 'hold' | undefined

function backend(special: Backend = () => undefined) {
  return serve((request) => {
    const answer = special(request)

    if (answer) return answer
    if (request.operation === 'app.state') return { ok: true, result: walletState() }
    if (request.operation === 'fees.estimate') return { ok: true, result: feeOptions }
    if (request.operation === 'wallet.sync') return 'hold'

    return { ok: true, result: null }
  })
}

async function showPopup(special?: Backend) {
  const served = backend(special)

  await show(h(PopupApp, { remembers: false }))
  await settle()

  return served
}

async function showAlone(view: ComponentChild, special?: Backend) {
  const served = backend(special)

  await show(view)
  await settle()

  return served
}

function title(): string | undefined {
  return screen().querySelector('h1')?.textContent
}

function backButton(): Element | undefined {
  return screen().querySelector('header button[aria-label="Back"]') ?? undefined
}

// Home stays on the page behind the screens opened from it, hidden.
function homeShows(): boolean {
  const balance = screen().querySelector('[data-testid="total-balance"]')

  return balance !== null && balance.closest('[hidden]') === null
}

function facts(): string[] {
  return [...screen().querySelectorAll('dl dt')].map((name) => name.textContent ?? '')
}

beforeEach(() => {
  fakeBrowser.reset()
  resetSyncTracking()
  resetTo({ name: 'home' })
  appState.value = walletState()
})

afterEach(async () => {
  await show(null)
  clearSendDrafts()
  resetTo({ name: 'home' })
})

describe('a send on a page of its own', () => {
  it('takes the place of the page it was opened from, with no dialog over it', async () => {
    await showPopup()

    expect(homeShows()).toBe(true)

    await act(() => navigate({ name: 'send' }))
    await settle()

    expect(title()).toBe('Send bitcoin')
    expect(screen().querySelector('dialog')).toBeNull()
    expect(homeShows()).toBe(false)

    await click(backButton())

    expect(currentScreen.value).toEqual({ name: 'home' })
    expect(homeShows()).toBe(true)
  })

  it('goes back to the page it was opened from, not always Home', async () => {
    restoreStack([
      { name: 'home' },
      { name: 'inscription', inscriptionId: 'i0' },
      { name: 'send-inscription', inscriptionId: 'i0' },
    ])
    await showPopup()
    await vi.waitFor(() => expect(backButton()).toBeDefined())
    await click(backButton())

    expect(screenStack.value).toEqual([
      { name: 'home' },
      { name: 'inscription', inscriptionId: 'i0' },
    ])
  })

  it('leaves the filled form with Back', async () => {
    await showPopup()
    await act(() => navigate({ name: 'send' }))
    await settle()
    await nameRecipient()

    expect(fieldLabelled('Amount')).toBeDefined()

    await click(backButton())

    expect(currentScreen.value).toEqual({ name: 'home' })
  })

  it('opens no Review for a send the user left while it was being prepared', async () => {
    const { held } = await showPopup((request) =>
      request.operation === 'send.prepareBitcoin' ? 'hold' : undefined,
    )

    await act(() => navigate({ name: 'send' }))
    await settle()
    await nameRecipient()
    await typeInto(fieldLabelled('Amount'), '0.001')
    await settle()
    await act(() => {
      screen().querySelector('form')?.dispatchEvent(submitEvent())
    })
    await click(backButton())

    expect(currentScreen.value).toEqual({ name: 'home' })

    await act(() => {
      held
        .find(({ request }) => request.operation === 'send.prepareBitcoin')
        ?.respond({ ok: true, result: preview })
    })
    await settle()

    expect(currentScreen.value).toEqual({ name: 'home' })
    expect(title()).not.toBe('Review')
  })

  it('keeps the rates Send read with its Review, in a popup that opens again on it', async () => {
    const warning = 'more than 10× the fast estimate'

    await showPopup((request) =>
      request.operation === 'send.prepareBitcoin'
        ? { ok: true, result: { ...preview, feeRate: 120 } }
        : undefined,
    )
    await act(() => navigate({ name: 'send' }))
    await settle()
    await nameRecipient()
    await typeInto(fieldLabelled('Amount'), '0.001')
    await settle()
    await act(() => {
      screen().querySelector('form')?.dispatchEvent(submitEvent())
    })
    await settle()

    expect(title()).toBe('Review')
    expect(screen().textContent).toContain(warning)

    // The popup closes, and the page that opens again on Review holds no rates in its memory.
    const kept = JSON.parse(JSON.stringify(screenStack.value))

    await show(null)
    forgetFeeEstimates()
    restoreStack(kept)
    await show(h(PopupApp, { remembers: false }))
    await settle()

    expect(title()).toBe('Review')
    expect(screen().textContent).toContain(warning)
  })

  it('syncs Home again as the user comes back to it', async () => {
    const { requests, held } = await showPopup()
    const syncs = () => requestsFor(requests, 'wallet.sync')

    await act(() => {
      held
        .find(({ request }) => request.operation === 'wallet.sync')
        ?.respond({ ok: true, result: walletSnapshot({ syncedAt: 2 }) })
    })
    await settle()

    expect(syncs()).toBe(1)

    await act(() => navigate({ name: 'review', preview, feeOptions: null }))
    await settle()

    expect(syncs()).toBe(1)

    await click(backButton())
    await settle()

    expect(currentScreen.value).toEqual({ name: 'home' })
    expect(syncs()).toBe(2)
  })

  it('has no way back from a send that is out, only Done, and syncs as it opens', async () => {
    restoreStack([
      { name: 'home' },
      { name: 'send' },
      { name: 'sent', txid: 'f'.repeat(64), title: 'Bitcoin sent' },
    ])
    const { requests } = await showPopup()

    await vi.waitFor(() => expect(title()).toBe('Bitcoin sent'))
    expect(backButton()).toBeUndefined()
    expect(requestsFor(requests, 'wallet.sync')).toBe(1)
  })

  it('opens Home on the sync the sent page made, and syncs again from Done', async () => {
    restoreStack([{ name: 'home' }, { name: 'sent', txid: 'f'.repeat(64), title: 'Bitcoin sent' }])
    const { requests } = await showPopup((request) =>
      request.operation === 'wallet.sync'
        ? { ok: true, result: walletSnapshot({ syncedAt: 2 }) }
        : undefined,
    )

    await vi.waitFor(() => expect(title()).toBe('Bitcoin sent'))
    await settle()

    expect(appState.value?.snapshot?.syncedAt).toBe(2)
    expect(requestsFor(requests, 'wallet.sync')).toBe(1)

    await click(buttonNamed('Done'))
    await settle()

    expect(screenStack.value).toEqual([{ name: 'home' }])
    expect(requestsFor(requests, 'wallet.sync')).toBe(2)
  })

  it('syncs again once a sync still under way at Done has ended', async () => {
    restoreStack([{ name: 'home' }, { name: 'sent', txid: 'f'.repeat(64), title: 'Bitcoin sent' }])
    const { requests, held } = await showPopup()

    await vi.waitFor(() => expect(title()).toBe('Bitcoin sent'))
    await click(buttonNamed('Done'))
    await settle()

    expect(screenStack.value).toEqual([{ name: 'home' }])
    expect(requestsFor(requests, 'wallet.sync')).toBe(1)

    held[0]?.respond({ ok: true, result: walletSnapshot({ syncedAt: 2 }) })
    await settle()

    expect(requestsFor(requests, 'wallet.sync')).toBe(2)
  })

  it('syncs again once a sync begun before the send, still under way at Done, has ended', async () => {
    const { requests, held } = await showPopup()

    await act(() => navigate({ name: 'sent', txid: 'f'.repeat(64), title: 'Bitcoin sent' }))
    await vi.waitFor(() => expect(title()).toBe('Bitcoin sent'))
    await click(buttonNamed('Done'))
    await settle()

    expect(requestsFor(requests, 'wallet.sync')).toBe(1)

    held[0]?.respond({ ok: true, result: walletSnapshot({ syncedAt: 2 }) })
    await settle()

    expect(requestsFor(requests, 'wallet.sync')).toBe(2)
  })
})

describe('the bitcoin send form', () => {
  beforeEach(() => navigate({ name: 'send' }))

  it('keeps the amount, recipient and fee on one page while the destination changes', async () => {
    const { requests } = await showAlone(h(SendScreen, {}))

    await typeInto(fieldLabelled('Amount'), '0.001')
    expect(buttonNamed('Review')?.hasAttribute('disabled')).toBe(true)
    await typeInto(fieldLabelled('Recipient'), regtestRecipient)
    await settle()

    expect(fieldLabelled('Recipient')?.value).toBe(regtestRecipient)
    expect(fieldLabelled('Amount')?.value).toBe('0.001')
    expect(buttonNamed('Review')?.hasAttribute('disabled')).toBe(false)
    const fast = [...screen().querySelectorAll('button')].find((button) =>
      button.textContent?.startsWith('Fast'),
    )
    expect(fast).toBeDefined()

    await typeInto(fieldLabelled('Recipient'), regtestRecipient.slice(0, -1))
    await act(() => {
      screen().querySelector('form')?.dispatchEvent(submitEvent())
    })
    expect(buttonNamed('Review')?.hasAttribute('disabled')).toBe(true)
    expect(requestsFor(requests, 'send.prepareBitcoin')).toBe(0)
    expect(fieldLabelled('Amount')?.value).toBe('0.001')
  })

  it('shows a network address error on leaving the field and clears it on correction', async () => {
    await showAlone(h(SendScreen, {}))

    const recipient = fieldLabelled('Recipient')
    await typeInto(recipient, 'bcrt1qhalf')
    expect(recipient?.getAttribute('aria-invalid')).toBe('false')
    await act(() => {
      recipient?.dispatchEvent(new window.Event('blur'))
    })
    expect(recipient?.getAttribute('aria-invalid')).toBe('true')
    expect(screen().textContent).toContain('Not a valid Bitcoin address')
    await typeInto(recipient, regtestRecipient)
    expect(recipient?.getAttribute('aria-invalid')).toBe('false')
  })

  it('restores both fields from an existing draft', async () => {
    updateDraft(bitcoinDraftKey, { recipient: regtestRecipient, amount: '0.5' })
    await showAlone(h(SendScreen, {}))

    expect(fieldLabelled('Recipient')?.value).toBe(regtestRecipient)
    expect(fieldLabelled('Amount')?.value).toBe('0.5')
  })
})

describe('Review on its page', () => {
  it('shows the fee, inputs, change and total as soon as Review opens', async () => {
    await showAlone(h(ReviewScreen, { preview }))

    expect(facts()).toEqual(['Network fee', 'Inputs', 'Change', 'Total'])
    expect(screen().textContent).toContain('141 SATS1 sat/vB')
    expect(buttonNamed('Details')).toBeUndefined()
  })

  it('labels inputs the user picked and omits Change when there is none', async () => {
    await showAlone(h(ReviewScreen, { preview: { ...preview, picked: true, outputs: [] } }))

    expect(facts()).toEqual(['Network fee', 'Inputs', 'Total'])
    expect(screen().textContent).toContain('picked by you')
  })

  it('cancels the send once on Back, however often it is pressed', async () => {
    const { requests, held } = await showPopup((request) =>
      request.operation === 'send.cancel' ? 'hold' : undefined,
    )

    await act(() => navigate({ name: 'send' }))
    await act(() => navigate({ name: 'review', preview, feeOptions: null }))
    await settle()

    expect(title()).toBe('Review')

    await click(backButton())
    await click(backButton())
    await click(buttonNamed('Cancel'))

    expect(requestsFor(requests, 'send.cancel')).toBe(1)
    expect(currentScreen.value.name).toBe('review')

    await act(() => {
      held
        .find(({ request }) => request.operation === 'send.cancel')
        ?.respond({ ok: true, result: null })
    })
    await settle()

    expect(currentScreen.value.name).toBe('send')
    expect(title()).toBe('Send bitcoin')
  })
})
