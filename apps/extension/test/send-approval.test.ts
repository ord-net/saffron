import { mayHaveGoneOutMessage } from '@saffron/core'
import { h } from 'preact'
import { act } from 'preact/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import { OperationError } from '../src/messaging/client'
import type { SendPreview } from '../src/shared/wallet-types'
import type { ApprovalActions } from '../src/ui/pages/approve/approval-app'
import { SendApproval } from '../src/ui/pages/approve/send-approval'
import { buttonNamed, click, inputEvent, screen, serve, settle, show } from './popup-render'

const noAction = async () => undefined
const secret = '07'.repeat(32)
const digest = `0123abcd${'0'.repeat(52)}89ef`

function preview(fee: string, hashes: { kind: 'sha256'; digest: string }[]): SendPreview {
  return {
    planId: `plan-${fee}`,
    kind: 'bitcoin',
    picked: false,
    recipient: 'bcrt1qrecipient',
    amount: '10000',
    fee,
    feeRate: 1,
    virtualSize: Number(fee),
    leaving: String(10_000 + Number(fee)),
    spendPath: { signatureCount: 1, older: null, after: null, hashes },
    inputs: [],
    outputs: [],
    warnings: [],
    recipientCheck: { kind: 'first-time' },
    needsRecipientCheck: false,
    bump: null,
  }
}

function sendButton(): Element | undefined {
  return buttonNamed('Send')
}

async function showSend(approve: ApprovalActions['approve']) {
  await show(
    h(SendApproval, {
      view: {
        kind: 'send',
        origin: 'https://site.example',
        network: 'regtest',
        walletId: 'vault',
        walletName: 'Vault',
        sends: [
          { pathIndex: 2, preview: preview('180', [{ kind: 'sha256', digest }]) },
          { pathIndex: 3, preview: preview('150', []) },
        ],
        ledger: null,
        problem: null,
      },
      actions: { approve, reject: noAction },
    }),
  )

  return [...screen().querySelectorAll('button[aria-pressed]')]
}

beforeEach(() => {
  fakeBrowser.reset()
  serve(() => 'hold')
})

afterEach(async () => {
  await show(null)
})

describe("a miniscript wallet's send window", () => {
  it('offers each path with its fee, and asks for the chosen path’s secret', async () => {
    const approve = vi.fn(noAction)
    const choices = await showSend(approve)

    expect(choices.map((choice) => choice.getAttribute('aria-pressed'))).toEqual(['false', 'true'])
    expect(screen().textContent).not.toContain('Secret for')
    expect(screen().querySelector('dl')?.textContent).toContain('Size150 vB')

    await act(() => {
      choices[0]?.dispatchEvent(new window.Event('click'))
    })

    expect(screen().textContent).toContain('Secret for sha256(0123abcd…89ef)')
    expect(sendButton()?.hasAttribute('disabled')).toBe(true)

    const field = screen().querySelector('input')

    if (!field) throw new Error('No secret field')

    field.value = secret
    await act(() => {
      field.dispatchEvent(inputEvent())
    })

    expect(sendButton()?.hasAttribute('disabled')).toBe(false)

    await click(sendButton())

    expect(approve).toHaveBeenCalledWith('vault', {
      recipientChecked: false,
      ledger: null,
      pathIndex: 2,
      preimages: [secret],
    })
  })

  it('keeps the attempted path through an unanswered broadcast and later refusals', async () => {
    const pending = Promise.withResolvers<undefined>()
    const approve = vi
      .fn(noAction)
      .mockRejectedValueOnce(new Error('Check the recipient'))
      .mockReturnValueOnce(pending.promise)
      .mockRejectedValueOnce(new Error('The server refused this transaction'))
    const [alternative, selected] = await showSend(approve)

    await click(sendButton())
    await settle()
    expect(alternative?.hasAttribute('disabled')).toBe(false)

    await click(sendButton())
    expect(alternative?.hasAttribute('disabled')).toBe(true)
    pending.reject(new OperationError(mayHaveGoneOutMessage, 'broadcast-unknown'))
    await settle()
    expect(screen().textContent).toContain(mayHaveGoneOutMessage)
    expect(alternative?.hasAttribute('disabled')).toBe(true)
    expect(selected?.getAttribute('aria-pressed')).toBe('true')
    expect(sendButton()?.hasAttribute('disabled')).toBe(false)

    await click(alternative)
    expect(screen().querySelector('dl')?.textContent).toContain('Size150 vB')
    await click(sendButton())
    await settle()
    expect(approve).toHaveBeenLastCalledWith('vault', expect.objectContaining({ pathIndex: 3 }))
    expect(alternative?.hasAttribute('disabled')).toBe(true)
  })
})
