import { h } from 'preact'
import { act } from 'preact/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import type { SendPreview } from '../src/shared/wallet-types'
import { SendReview } from '../src/ui/components/send-review'
import { ledgerOwnOutputsMessage } from '../src/ui/format/ledger'
import { scrollToEndMessage } from '../src/ui/hooks/review-end'
import { settleMilliseconds } from '../src/ui/hooks/settled-window'
import { ReviewScreen } from '../src/ui/pages/popup/send/review-screen'
import { appState } from '../src/ui/stores/app'
import { navigate, resetTo } from '../src/ui/stores/navigation'
import {
  buttonNamed,
  click,
  noticesIn,
  positionOf,
  requestsFor,
  screen,
  serve,
  settle,
  show,
  walletState,
} from './popup-render'

const preview: SendPreview = {
  planId: 'plan',
  kind: 'bitcoin',
  picked: false,
  recipient: 'bcrt1qrecipient',
  amount: '10000',
  fee: '141',
  feeRate: 1,
  virtualSize: 141,
  leaving: '10141',
  spendPath: null,
  inputs: [],
  outputs: [],
  warnings: [],
  recipientCheck: { kind: 'first-time' },
  needsRecipientCheck: false,
  bump: null,
}

const refusal = 'Saffron could not drop this send.'

const carrier = {
  outpoint: `${'c'.repeat(64)}:0`,
  inscriptions: [{ id: `${'a'.repeat(64)}i0`, number: 7 }],
  inscriptionCount: 1,
  pendingLeaves: false,
}

function reviewArea(): Element {
  const area = screen().querySelector('main')

  if (!area) throw new Error('No scrolling area')

  return area
}

type Geometry = { scrollHeight?: number; clientHeight?: number; scrollTop?: number }

// linkedom lays nothing out, so the test gives Review's scrolling area its measures.
function measure(geometry: Geometry): void {
  Object.assign(reviewArea(), geometry)
}

async function scrollTo(scrollTop: number): Promise<void> {
  measure({ scrollTop })
  await act(() => {
    reviewArea().dispatchEvent(new window.Event('scroll'))
  })
}

async function waitFor(milliseconds: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(milliseconds)
  })
}

async function windowEvent(type: 'pointerdown' | 'pointerup' | 'blur' | 'focus'): Promise<void> {
  await act(() => {
    window.dispatchEvent(new window.Event(type))
  })
}

// Confirm acts only on a press begun once Review has been in view a moment, which this waits out.
async function showSettled(preview: SendPreview): Promise<void> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  await show(h(ReviewScreen, { preview }))
  await waitFor(settleMilliseconds)
  vi.useRealTimers()
}

function footerText(): string {
  return screen().querySelector('footer')?.textContent ?? ''
}

function activateLedgerWallet(): void {
  const state = walletState()

  appState.value = {
    ...state,
    wallets: state.wallets.map((wallet) => ({ ...wallet, kind: 'ledger' as const })),
  }
}

describe('Review screen', () => {
  beforeEach(() => {
    fakeBrowser.reset()
  })

  afterEach(async () => {
    vi.useRealTimers()
    await show(null)
    appState.value = null
    resetTo({ name: 'home' })
  })

  it('shows what a bump replaces, and the outputs it pays', async () => {
    await show(
      h(ReviewScreen, {
        preview: {
          ...preview,
          feeRate: 6,
          bump: { kind: 'cancel', txid: 'b'.repeat(64), stuckFeeRate: 1, packageFeeRate: null },
          outputs: [{ address: 'bcrt1qchange', value: '99000', kind: 'change', own: false }],
        },
      }),
    )

    expect(screen().querySelector('[data-testid="bump-summary"]')?.textContent).toBe(
      'Replaces the send paying 1 sat/vB with one paying 6 sat/vB.',
    )
    expect(screen().querySelector('[aria-label="Outputs"]')?.textContent).toContain(
      'Change: 0.00099 BTC',
    )
    expect(screen().querySelector('[data-testid="recipient-note"]')).toBeNull()
    expect(buttonNamed('Back')).toBeDefined()
    expect(buttonNamed('Cancel')).toBeUndefined()
  })

  it('names an output back to the wallet, which a Ledger shows as a payment', async () => {
    activateLedgerWallet()
    await show(
      h(ReviewScreen, {
        preview: {
          ...preview,
          bump: { kind: 'speed-up', txid: 'b'.repeat(64), stuckFeeRate: 1, packageFeeRate: null },
          outputs: [
            { address: 'bcrt1pordinals', value: '10000', kind: 'recipient', own: true },
            { address: 'bcrt1qchange', value: '89000', kind: 'change', own: false },
          ],
        },
      }),
    )

    expect(screen().querySelector('[aria-label="Outputs"]')?.textContent).toContain(
      'To your address: 0.0001 BTC',
    )
    expect(screen().textContent).toContain(ledgerOwnOutputsMessage)
  })

  it('rates a replaced child together with the transaction it pays for', async () => {
    await show(
      h(ReviewScreen, {
        preview: {
          ...preview,
          feeRate: 30,
          bump: { kind: 'speed-up', txid: 'b'.repeat(64), stuckFeeRate: 4, packageFeeRate: 12 },
        },
      }),
    )

    expect(screen().querySelector('[data-testid="bump-summary"]')?.textContent).toBe(
      'Replaces the transaction paying 4 sat/vB with one paying 12 sat/vB, each together with the transaction it pays for.',
    )
  })

  it('has no Back while the send goes out, as Cancel is off', async () => {
    const backArrow = () => screen().querySelector('header button[aria-label="Back"]')

    serve(() => 'hold')
    navigate({ name: 'send' })
    await showSettled(preview)

    expect(backArrow()).not.toBeNull()

    await click(buttonNamed('Confirm and send'))

    expect(backArrow()).toBeNull()
    expect(buttonNamed('Cancel')?.hasAttribute('disabled')).toBe(true)
  })

  it('shows why a send could not be cancelled', async () => {
    serve(() => ({ ok: false, error: refusal }))
    await show(h(ReviewScreen, { preview }))
    await click(buttonNamed('Cancel'))
    await settle()

    expect(screen().querySelector('[role="alert"]')?.textContent).toBe(refusal)
  })

  it('sends only once a lookalike recipient is checked, and says it was', async () => {
    const { requests } = serve(() => ({ ok: true, result: { txid: 'a'.repeat(64) } }))

    await showSettled({
      ...preview,
      recipientCheck: { kind: 'lookalike', similar: 'bcrt1qrecipxxxent', similarIsOwn: false },
      needsRecipientCheck: true,
    })

    expect(screen().querySelector('[data-testid="recipient-note"]')?.textContent).toContain(
      'Looks like an address you sent to',
    )
    expect(screen().textContent).toContain('bcrt1qrecipxxxent')
    expect(buttonNamed('Confirm and send')?.hasAttribute('disabled')).toBe(true)

    const checkbox = screen().querySelector('input[type="checkbox"]') as HTMLInputElement | null

    if (!checkbox) throw new Error('No checkbox')

    await act(() => {
      checkbox.checked = true
      checkbox.dispatchEvent(new window.Event('change'))
    })
    await click(buttonNamed('Confirm and send'))
    await settle()

    expect(requests.map((request) => request.payload)).toEqual([
      { planId: 'plan', recipientChecked: true, signatures: null },
    ])
  })

  it('says when bitcoin is going to your own ordinals address', async () => {
    serve(() => ({ ok: true, result: null }))
    await show(
      h(ReviewScreen, {
        preview: {
          ...preview,
          recipientCheck: { kind: 'own', lane: 'ordinals' },
          needsRecipientCheck: true,
        },
      }),
    )

    expect(screen().querySelector('[data-testid="recipient-note"]')?.textContent).toContain(
      'Your protected address, where Saffron never spends bitcoin by default.',
    )
  })

  it('warns of each pending coin whose SATS leave the wallet, in a bump too', async () => {
    const coin = { ...carrier, inscriptions: [], inscriptionCount: 0 }
    const leaving = { ...coin, pendingLeaves: true }
    const warning = (count: string, them: string) =>
      `This send spends ${count}. Inscriptions on ${them}, if any, may go to the recipient or to the fee.`

    await show(h(ReviewScreen, { preview: { ...preview, picked: true, inputs: [coin] } }))

    expect(screen().textContent).not.toContain('pending')

    await show(h(ReviewScreen, { preview: { ...preview, picked: true, inputs: [leaving] } }))

    expect(screen().textContent).toContain(warning('a pending coin', 'it'))

    const second = { ...leaving, outpoint: `${'e'.repeat(64)}:1` }
    const bump = {
      kind: 'speed-up' as const,
      txid: 'f'.repeat(64),
      stuckFeeRate: 1,
      packageFeeRate: 2,
    }

    await show(h(ReviewScreen, { preview: { ...preview, bump, inputs: [leaving, second, coin] } }))

    expect(screen().textContent).toContain(warning('2 pending coins', 'them'))
  })

  describe('a coin carrying inscriptions', () => {
    function notices(): string[] {
      return noticesIn(screen()).map((notice) => notice.textContent ?? '')
    }

    it('names one inscription as one', async () => {
      await show(h(ReviewScreen, { preview: { ...preview, picked: true, inputs: [carrier] } }))

      expect(notices()).toContain(
        'This send spends coins you picked that carry inscription aaaaaaaa…. It may end up with the recipient.',
      )
    })

    it('speaks of several inscriptions as several', async () => {
      const several = {
        ...carrier,
        inscriptions: [
          { id: `${'a'.repeat(64)}i0`, number: 7 },
          { id: `${'b'.repeat(64)}i0`, number: 8 },
        ],
        inscriptionCount: 5,
      }

      await show(h(ReviewScreen, { preview: { ...preview, picked: true, inputs: [several] } }))

      expect(notices()).toContain(
        'This send spends coins you picked that carry inscriptions aaaaaaaa…, bbbbbbbb… and 3 more. They may end up with the recipient.',
      )
    })

    it('is named in a speed up, which pays the same recipient, and not in a cancel', async () => {
      const bump = { txid: 'b'.repeat(64), stuckFeeRate: 1, packageFeeRate: null }
      const inputs = [carrier]

      await show(
        h(ReviewScreen, { preview: { ...preview, inputs, bump: { ...bump, kind: 'speed-up' } } }),
      )

      expect(notices()).toContain(
        'This send spends a coin carrying inscription aaaaaaaa…. It may end up with the recipient.',
      )

      await show(
        h(ReviewScreen, {
          preview: {
            ...preview,
            inputs,
            bump: { ...bump, kind: 'cancel' },
            outputs: [{ address: 'bcrt1pordinals', value: '10000', kind: 'recipient', own: true }],
          },
        }),
      )

      expect(notices().join(' ')).not.toContain('end up with the recipient')
      expect(notices().join(' ')).toContain('Returns a coin that may carry inscriptions, or')
    })
  })

  // The table is a screen tall, so a warning after it would start below the fold.
  it('says what a send does to inscriptions and timelocked change before what it costs', async () => {
    const sends: [SendPreview, number][] = [
      [
        {
          ...preview,
          spendPath: { signatureCount: 1, older: 144, after: null, hashes: [] },
          inputs: [carrier],
          outputs: [{ address: 'bcrt1qchange', value: '5000', kind: 'change', own: false }],
          warnings: [{ outpoint: carrier.outpoint, inscriptionCount: 1, outcome: 'burned-as-fee' }],
        },
        4,
      ],
      [{ ...preview, kind: 'inscription', amount: '50000', inputs: [carrier] }, 3],
      [
        {
          ...preview,
          inputs: [carrier],
          bump: { kind: 'cancel', txid: 'b'.repeat(64), stuckFeeRate: 1, packageFeeRate: null },
          outputs: [{ address: 'bcrt1pordinals', value: '10000', kind: 'recipient', own: true }],
        },
        1,
      ],
    ]

    for (const [send, count] of sends) {
      await show(h(ReviewScreen, { preview: send }))

      const table = positionOf(reviewArea().querySelector('dl'))
      const notices = noticesIn(reviewArea())

      expect(notices).toHaveLength(count)

      for (const notice of notices) expect(positionOf(notice)).toBeLessThan(table)
    }
  })

  describe('the end of the review', () => {
    function confirmButton(): Element | undefined {
      return buttonNamed('Confirm and send')
    }

    async function releaseAndClickConfirm(): Promise<void> {
      await windowEvent('pointerup')
      await click(confirmButton())
      await waitFor(0)
    }

    // Saffron sends only what Review showed, and a long recipient note or many warnings fit no
    // order on one screen.
    it('sends only while the end of the review is on screen, and says to scroll until then', async () => {
      const { requests } = serve(() => ({ ok: true, result: { txid: 'a'.repeat(64) } }))

      await showSettled(preview)
      measure({ scrollHeight: 900, clientHeight: 480 })
      await scrollTo(0)

      expect(confirmButton()?.getAttribute('aria-disabled')).toBe('true')
      expect(footerText()).toContain(scrollToEndMessage('send'))

      await click(confirmButton())
      await scrollTo(400)
      await click(confirmButton())
      await settle()
      expect(requestsFor(requests, 'send.confirm')).toBe(0)

      await scrollTo(419)

      expect(confirmButton()?.getAttribute('aria-disabled')).toBe('false')
      expect(footerText()).not.toContain(scrollToEndMessage('send'))

      await click(confirmButton())
      await settle()
      expect(requests.map((request) => request.payload)).toEqual([
        { planId: 'plan', recipientChecked: false, signatures: null },
      ])
    })

    it('measures as Confirm is pressed, so a review that grew since refuses it', async () => {
      const { requests } = serve(() => ({ ok: true, result: { txid: 'a'.repeat(64) } }))

      await showSettled(preview)
      measure({ scrollHeight: 900, clientHeight: 480 })
      await scrollTo(420)
      measure({ scrollHeight: 1_200 })
      await click(confirmButton())
      await settle()

      expect(requestsFor(requests, 'send.confirm')).toBe(0)
      expect(footerText()).toContain(scrollToEndMessage('send'))
    })

    it('holds a Ledger back too, saying to scroll to the end to sign', async () => {
      const { requests } = serve(() => ({ ok: false, error: refusal }))

      activateLedgerWallet()
      await showSettled(preview)
      measure({ scrollHeight: 900, clientHeight: 480 })
      await scrollTo(0)
      await click(buttonNamed('Sign on Ledger'))
      await settle()

      expect(requests).toEqual([])
      expect(footerText()).toContain(scrollToEndMessage('sign'))
    })

    // A review that fits puts Confirm where the form's Review button was.
    it('refuses a Confirm pressed before Review has been in view a moment, as the second click of a double-click is', async () => {
      const { requests } = serve(() => ({ ok: true, result: { txid: 'a'.repeat(64) } }))

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await show(h(ReviewScreen, { preview }))

      expect(confirmButton()?.getAttribute('aria-disabled')).toBe('true')

      await click(confirmButton())
      await waitFor(settleMilliseconds - 1)
      await click(confirmButton())

      expect(requestsFor(requests, 'send.confirm')).toBe(0)

      await waitFor(1)

      expect(confirmButton()?.getAttribute('aria-disabled')).toBe('false')

      await click(confirmButton())
      vi.useRealTimers()
      await settle()

      expect(requestsFor(requests, 'send.confirm')).toBe(1)
    })

    it('refuses a press held from the opening wait across a loss of focus', async () => {
      const { requests } = serve(() => 'hold')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await show(h(ReviewScreen, { preview }))
      await windowEvent('pointerdown')
      await windowEvent('blur')
      await windowEvent('focus')
      await waitFor(settleMilliseconds)
      expect(confirmButton()?.getAttribute('aria-disabled')).toBe('false')

      await releaseAndClickConfirm()
      expect(requestsFor(requests, 'send.confirm')).toBe(0)

      await windowEvent('pointerdown')
      await releaseAndClickConfirm()
      expect(requestsFor(requests, 'send.confirm')).toBe(1)
    })

    it('starts a fresh confirmation wait if the window moved before the press', async () => {
      const { requests } = serve(() => 'hold')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await show(h(ReviewScreen, { preview }))
      await waitFor(settleMilliseconds)

      const original = window.screenX
      try {
        Object.assign(window, { screenX: original + 40 })
        await windowEvent('pointerdown')
        await releaseAndClickConfirm()
        expect(requestsFor(requests, 'send.confirm')).toBe(0)
        await waitFor(settleMilliseconds - 1)
        expect(confirmButton()?.getAttribute('aria-disabled')).toBe('true')

        await waitFor(1)
        await windowEvent('pointerdown')
        await releaseAndClickConfirm()
        expect(requestsFor(requests, 'send.confirm')).toBe(1)
      } finally {
        Object.assign(window, { screenX: original })
      }
    })

    it('cancels at any scroll', async () => {
      const { requests } = serve(() => ({ ok: true, result: null }))

      await show(h(ReviewScreen, { preview }))
      measure({ scrollHeight: 900, clientHeight: 480 })
      await scrollTo(0)
      await click(buttonNamed('Cancel'))
      await settle()

      expect(requestsFor(requests, 'send.cancel')).toBe(1)
    })
  })

  it('shows the miniscript spend path and its timelock', async () => {
    serve(() => ({ ok: true, result: null }))
    await show(
      h(ReviewScreen, {
        preview: {
          ...preview,
          spendPath: { signatureCount: 2, older: 10, after: null, hashes: [] },
        },
      }),
    )

    expect(screen().textContent).toContain('Spend with2 of your keys, after 10 blocks per coin')
  })

  it('shows relative fee warnings against live estimates using packageFeeRate for bumps', async () => {
    const live = { slow: 4, normal: 8, fast: 10, estimated: true }
    const renderReview = (changes: Partial<SendPreview>, feeOptions = live) =>
      show(
        h(SendReview, {
          preview: { ...preview, ...changes },
          recipientChecked: false,
          onRecipientChecked: () => undefined,
          feeOptions,
        }),
      )

    await renderReview({ feeRate: 120 })
    expect(screen().querySelector('[role="alert"]')?.textContent).toContain('10× the fast estimate')

    await renderReview({
      feeRate: 120,
      bump: { kind: 'child', txid: 'b'.repeat(64), stuckFeeRate: 1, packageFeeRate: 10 },
    })
    expect(screen().querySelector('[role="alert"]')).toBeNull()

    await renderReview({ feeRate: 120 }, { ...live, estimated: false })
    expect(screen().querySelector('[role="alert"]')).toBeNull()
  })
})
