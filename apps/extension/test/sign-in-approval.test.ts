import { h } from 'preact'
import { act } from 'preact/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import type { ApprovalView } from '../src/shared/approval-types'
import { SignInApproval } from '../src/ui/pages/approve/sign-in-approval'
import { buttonNamed, click, screen, show } from './popup-render'

afterEach(async () => {
  await show(null)
})

it('shows the chosen seed’s miniscript wallets and uses that seed to sign in', async () => {
  const approve = vi.fn(async () => undefined)
  const view: Extract<ApprovalView, { kind: 'portal-sign-in' }> = {
    kind: 'portal-sign-in',
    origin: 'https://portal.example',
    signOutOthers: true,
    trusted: true,
    problem: null,
    seeds: [
      { walletId: 'first', name: 'Hot', fingerprint: '73c5da0a', miniscriptWallets: [] },
      {
        walletId: 'second',
        name: 'Imported',
        fingerprint: 'f5acc2fd',
        miniscriptWallets: [
          { walletId: 'vault', name: 'Family vault' },
          { walletId: 'savings', name: 'Savings' },
        ],
      },
    ],
  }

  await show(h(SignInApproval, { view, actions: { approve, reject: vi.fn() } }))

  expect(screen().textContent).toContain("Signing in will end this account's other sessions")
  const picker = screen().querySelector<HTMLSelectElement>('select[aria-label="Sign in as"]')
  if (!picker) throw new Error('Missing sign-in wallet picker')

  expect([...picker.options].map((option) => option.textContent)).toEqual(['Hot', 'Imported'])
  expect(screen().querySelector('[data-testid="approval-seed-fingerprint"]')?.textContent).toBe(
    '73c5da0a',
  )
  expect(screen().querySelector('[data-testid="approval-miniscript-wallets"]')?.textContent).toBe(
    'None',
  )

  await act(() => {
    picker.selectedIndex = 1
    picker.dispatchEvent(new window.Event('change', { bubbles: true }))
  })

  expect(screen().querySelector('[data-testid="approval-seed-fingerprint"]')?.textContent).toBe(
    'f5acc2fd',
  )

  const listed = screen().querySelectorAll('[data-testid="approval-miniscript-wallets"] li')
  expect([...listed].map((wallet) => wallet.textContent)).toEqual(['Family vault', 'Savings'])
  expect(approve).not.toHaveBeenCalled()

  await click(buttonNamed('Sign in'))

  expect(approve).toHaveBeenCalledExactlyOnceWith('second')
})
