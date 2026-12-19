import { h } from 'preact'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import type { ApprovalOutput, ApprovalView } from '../src/shared/approval-types'
import { firstOutputCount, outputBatchSize } from '../src/ui/hooks/first-rows'
import type { ApprovalActions } from '../src/ui/pages/approve/approval-app'
import { BroadcastApproval } from '../src/ui/pages/approve/broadcast-approval'
import { TransactionApproval } from '../src/ui/pages/approve/transaction-approval'
import { WalletApproval } from '../src/ui/pages/approve/wallet-approval'
import { buttonNamed, click, noticesIn, positionOf, screen, serve, show } from './popup-render'

const recipient = 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080'
const outputCount = firstOutputCount + 40
const actions: ApprovalActions = {
  approve: async () => undefined,
  reject: async () => undefined,
}

function outputRows(): Element[] {
  return [...screen().querySelectorAll('ul li')]
}

beforeEach(() => {
  fakeBrowser.reset()
  serve(() => 'hold')
})

afterEach(async () => {
  await show(null)
})

// A site picks how many outputs its transaction has, so a window draws the first of them, after
// what the transaction costs and every warning.
describe('a window listing outputs a site sized', () => {
  it("says a broadcast spends the wallet's coins before the outputs, and draws the first", async () => {
    const lostId = `${'cd'.repeat(32)}i0`
    const sentId = `${'ab'.repeat(32)}i0`
    const view: Extract<ApprovalView, { kind: 'broadcast' }> = {
      kind: 'broadcast',
      origin: 'https://site.example',
      network: 'regtest',
      walletId: 'first',
      walletName: 'first',
      txid: 'ab'.repeat(32),
      outputs: Array.from({ length: outputCount }, () => ({
        address: recipient,
        script: null,
        value: '546',
        own: 'change',
      })),
      spendsOwn: true,
      fee: { amount: '999000', rate: 9000.5 },
      inscriptionWarnings: [],
      inscriptionTransfers: [
        {
          input: 0,
          address: null,
          message: "Input 0's inscriptions would be lost to the fee",
          inscriptions: [{ id: lostId, number: 41 }],
          inscriptionCount: 2,
        },
        {
          input: 1,
          address: recipient,
          message:
            'Your inscription on input 1 goes to one of your payment addresses, where it can go out with a payment',
          inscriptions: [{ id: sentId, number: 42 }],
          inscriptionCount: 1,
        },
      ],
      problem: null,
    }

    view.outputs[1] = {
      address: null,
      script: { hex: '6a01ab', data: true },
      value: '0',
      own: null,
    }
    await show(h(BroadcastApproval, { view, actions }))

    const [warning, inscriptionWarning, sentWarning] = noticesIn(screen())
    const feeAlert = screen().querySelector('[role="alert"]')

    const fee = screen().querySelector('[data-testid="approval-broadcast-fee"]')
    expect(fee?.textContent).toBe('0.00999 BTC, 9,000.5 sat/vB')
    expect(positionOf(fee)).toBeLessThan(positionOf(outputRows()[0]))
    expect(feeAlert?.textContent).toBe(
      'Fee rate of 9,001 sat/vB is above Saffron’s limit of 5,000 sat/vB for sending.',
    )
    expect(positionOf(feeAlert)).toBeLessThan(positionOf(outputRows()[0]))
    expect(warning?.textContent).toBe('It spends coins of first.')
    expect(positionOf(warning)).toBeLessThan(positionOf(outputRows()[0]))
    expect(inscriptionWarning?.textContent).toContain(
      "Input 0's inscriptions would be lost to the fee",
    )
    expect(inscriptionWarning?.textContent).toContain('2 inscriptions')
    expect(inscriptionWarning?.textContent).toContain(`Inscription #41${lostId}`)
    expect(inscriptionWarning?.textContent).toContain('1 more inscription not shown')
    expect(positionOf(inscriptionWarning)).toBeLessThan(positionOf(outputRows()[0]))
    expect(sentWarning?.textContent).toContain('where it can go out with a payment')
    expect(sentWarning?.textContent).toContain(recipient)
    expect(sentWarning?.textContent).toContain(`Inscription #42${sentId}`)
    expect(positionOf(sentWarning)).toBeLessThan(positionOf(outputRows()[0]))
    expect(outputRows()).toHaveLength(firstOutputCount)
    expect(outputRows()[0]?.textContent).toContain('This wallet')
    expect(outputRows()[1]?.textContent).toContain('6a01ab')

    await click(buttonNamed(`Show all ${outputCount}`))

    expect(outputRows()).toHaveLength(outputCount)
  })

  it('expands large output lists in batches, resets for a new transaction, and stays quiet at 5,000 sat/vB', async () => {
    const total = firstOutputCount + outputBatchSize * 2 + 10
    const broadcastOf = (txid: string): Extract<ApprovalView, { kind: 'broadcast' }> => ({
      kind: 'broadcast',
      origin: 'https://site.example',
      network: 'regtest',
      walletId: 'first',
      walletName: 'first',
      txid,
      outputs: Array.from({ length: total }, () => ({
        address: recipient,
        script: null,
        value: '546',
        own: null,
      })),
      spendsOwn: false,
      fee: { amount: '500000', rate: 5_000 },
      inscriptionWarnings: [],
      inscriptionTransfers: [],
      problem: null,
    })

    await show(h(BroadcastApproval, { view: broadcastOf('11'.repeat(32)), actions }))

    expect(screen().querySelector('[role="alert"]')).toBeNull()
    expect(outputRows()).toHaveLength(firstOutputCount)

    await click(buttonNamed(`Show ${outputBatchSize} more (${total - firstOutputCount} left)`))
    expect(outputRows()).toHaveLength(firstOutputCount + outputBatchSize)

    await click(
      buttonNamed(
        `Show ${outputBatchSize} more (${total - firstOutputCount - outputBatchSize} left)`,
      ),
    )
    expect(outputRows()).toHaveLength(firstOutputCount + outputBatchSize * 2)

    await click(buttonNamed(`Show all ${total}`))
    expect(outputRows()).toHaveLength(total)

    await show(h(BroadcastApproval, { view: broadcastOf('22'.repeat(32)), actions }))
    expect(outputRows()).toHaveLength(firstOutputCount)
  })

  it("shows a miniscript transaction's cost and warnings before the outputs, and draws the first", async () => {
    const outputs: ApprovalOutput[] = Array.from({ length: outputCount }, () => ({
      address: recipient,
      value: '546',
      kind: 'recipient',
      returns: 'ordinals',
    }))
    const view: Extract<ApprovalView, { kind: 'miniscript-transaction' }> = {
      kind: 'miniscript-transaction',
      origin: 'https://portal.example',
      network: 'regtest',
      txid: 'cd'.repeat(32),
      problem: null,
      transaction: {
        walletName: 'Vault',
        seedName: 'first',
        parentWalletId: 'first',
        keys: [{ position: 0, expression: 'key', name: 'Key A' }],
        path: { signers: [{ threshold: 1, keys: [0] }], older: 144, after: null, hashLocks: 0 },
        signingKeys: [0],
        contactWarnings: [],
        outputs,
        fee: '200',
        feeRate: 1,
        leaving: '1200',
        inscriptions: [],
        inscriptionCount: 0,
        replaces: ['12'.repeat(32)],
        drops: ['34'.repeat(32)],
      },
    }

    await show(h(TransactionApproval, { view, actions }))

    const firstOutput = positionOf(outputRows()[0])
    const before = noticesIn(screen()).filter((notice) => positionOf(notice) < firstOutput)

    expect(positionOf(screen().querySelector('[data-testid="approval-leaving"]'))).toBeLessThan(
      firstOutput,
    )
    expect(before.map((notice) => notice.textContent?.split(/[ .:]/)[0])).toEqual([
      'Replaces',
      'Also',
      'This',
      'Pays',
    ])
    expect(outputRows()).toHaveLength(firstOutputCount)

    await click(buttonNamed(`Show all ${outputCount}`))

    expect(outputRows()).toHaveLength(outputCount)
  })
})

// Whoever writes a wallet picks how many keys and paths it has.
describe('a wallet to add', () => {
  it('warns of a key that spends alone and a path this Saffron completes alone before the keys', async () => {
    const view: Extract<ApprovalView, { kind: 'miniscript-wallet' }> = {
      kind: 'miniscript-wallet',
      origin: 'https://portal.example',
      network: 'regtest',
      name: 'Vault',
      existing: false,
      movesFrom: null,
      backupDownload: null,
      parents: [{ walletId: 'first', name: 'first', localKeys: [0, 1] }],
      keys: Array.from({ length: 20 }, (_, position) => ({
        position,
        expression: `key${position}`,
        name: `Key${position}`,
      })),
      heldKeys: [0, 1],
      paths: Array.from({ length: 32 }, (_, index) => ({
        signers: [{ threshold: 2, keys: [0, 1] }],
        older: 1_000 + index,
        after: null,
        hashLocks: 0,
      })),
      heldPaths: [0],
      soloKeys: [{ position: 19, paths: [{ older: 1, after: null, hashLocks: 0 }] }],
      addresses: { ordinals: recipient, payment: recipient },
      problem: null,
    }

    await show(h(WalletApproval, { view, actions }))

    const firstKey = positionOf(screen().querySelector('[data-testid="review-key"]'))
    const before = noticesIn(screen()).filter((notice) => positionOf(notice) < firstKey)

    expect(before.map((notice) => notice.textContent)).toEqual([
      "This Saffron doesn't hold the key named Key19, which can spend alone 1 block after each coin confirms.",
      expect.stringContaining('This Saffron alone can spend along: Key0 (yours) and Key1 (yours)'),
    ])
  })
})
