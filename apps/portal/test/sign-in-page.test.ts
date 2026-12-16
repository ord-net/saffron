import { parseSignInText } from '@saffron/core'
import type { SaffronProvider } from '@saffron/provider'
import { parseHTML } from 'linkedom'
import { h, render } from 'preact'
import { act } from 'preact/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { saffronInBrowser } from '../src/saffron'
import { SignInPage } from '../src/ui/pages/sign-in-page'

vi.mock('../src/saffron', () => ({
  saffronInBrowser: vi.fn(),
  requireSaffron: vi.fn(),
}))

const { window, document } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>',
)

Object.assign(globalThis, {
  window,
  document,
  location: { origin: 'https://portal.saffron.money' },
})

const fakeSaffron = { isSaffron: true } as unknown as SaffronProvider

function root(): Element {
  const container = document.querySelector('#root')

  if (!container) throw new Error('The test document has no root')

  return container
}

async function showSignIn(): Promise<void> {
  await act(() => {
    render(h(SignInPage, {}), root())
  })
}

function actionButtons(): HTMLButtonElement[] {
  return [...root().querySelectorAll('main button')] as HTMLButtonElement[]
}

describe('the portal sign-in page', () => {
  beforeEach(() => {
    vi.mocked(saffronInBrowser).mockReturnValue(null)
    vi.stubGlobal('navigator', { hid: {} })
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    await act(() => {
      render(null, root())
    })
  })

  it('leads with Saffron when installed and hides the install note', async () => {
    vi.mocked(saffronInBrowser).mockReturnValue(fakeSaffron)
    await showSignIn()

    const buttons = actionButtons()

    expect(buttons.map((button) => button.textContent)).toEqual([
      'Sign in with Saffron',
      'Sign in with Ledger',
      'Sign with another wallet',
    ])
    expect(buttons[0]?.className).toContain('bg-accent')
    expect(buttons[1]?.className).not.toContain('bg-accent')
    expect(buttons[2]?.className).not.toContain('bg-accent')
    expect(root().textContent).not.toContain('Add Saffron to this browser')
  })

  it('promotes Ledger to primary when Saffron is absent and notes how to add Saffron', async () => {
    await showSignIn()

    const buttons = actionButtons()

    expect(buttons.map((button) => button.textContent)).toEqual([
      'Sign in with Ledger',
      'Sign with another wallet',
    ])
    expect(buttons[0]?.className).toContain('bg-accent')
    expect(buttons[1]?.className).not.toContain('bg-accent')
    expect(root().textContent).toContain('Add Saffron to this browser to sign in with it.')
  })

  it('promotes Sign with another wallet to primary when no browser signer is available', async () => {
    vi.stubGlobal('navigator', {})
    await showSignIn()

    const buttons = actionButtons()

    expect(buttons.map((button) => button.textContent)).toEqual(['Sign with another wallet'])
    expect(buttons[0]?.className).toContain('bg-accent')
  })

  it.each([false, true])(
    'keeps the sign-out choice (%s) when refreshing manual sign-in text',
    async (signOutOthers) => {
      await showSignIn()

      if (signOutOthers) {
        await act(() => {
          root().querySelector('input[type="checkbox"]')?.dispatchEvent(new window.Event('change'))
        })
      }

      const manual = actionButtons().find(
        (button) => button.textContent === 'Sign with another wallet',
      )

      await act(() => {
        manual?.click()
      })

      const initialText = root().querySelector('[data-testid="sign-in-text"]')?.textContent ?? ''

      expect(initialText).toContain('Portal: https://portal.saffron.money')
      expect(parseSignInText(initialText)?.signOutOthers).toBe(signOutOthers)
      expect(actionButtons().map((button) => button.textContent)).not.toContain(
        'Sign in with Ledger',
      )

      const refresh = actionButtons().find((button) => button.textContent === 'New text')

      await act(() => {
        refresh?.click()
      })

      const refreshed = root().querySelector('[data-testid="sign-in-text"]')?.textContent ?? ''
      expect(refreshed).not.toBe(initialText)
      expect(parseSignInText(refreshed)?.signOutOthers).toBe(signOutOthers)

      const back = root().querySelector('button[aria-label="Back"]') as HTMLButtonElement | null

      await act(() => {
        back?.click()
      })

      expect(root().querySelector('[data-testid="sign-in-text"]')).toBeNull()
      expect(actionButtons().map((button) => button.textContent)).toEqual([
        'Sign in with Ledger',
        'Sign with another wallet',
      ])
    },
  )
})
