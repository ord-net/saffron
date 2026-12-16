import type { ProposalDraftHandoff, SaffronProvider } from '@saffron/provider'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  endSession,
  requireStillSignedIn,
  signedInSession,
  signInFirstMessage,
  startSession,
} from '../src/account/session'
import { requireSaffron } from '../src/saffron'
import {
  clearProposalDraft,
  dismissDraftRefusal,
  draftFieldsFor,
  draftRefusalFor,
  holdsPaymentFor,
  keepDraftFields,
  moveDraftHandoff,
  pendingDraftHandoffFor,
  proposalDraftFor,
  redeemDraftHandoff,
  rememberDraftHandoff,
  rememberProposalDraft,
} from '../src/spend/handoff-draft'
import type { ProposalFields } from '../src/spend/proposal-fields'
import { saffronSession } from './session-fixture'

vi.mock('../src/saffron', () => ({ requireSaffron: vi.fn() }))

const walletId = 'AAAAAAAAAAAAAAAAAAAAAA'
const built = { network: 'regtest' as const, descriptor: 'wsh(multi(2,tpubA,tpubB))#abcdefgh' }
const draft: ProposalDraftHandoff = {
  kind: 'bitcoin',
  recipient: 'bcrt1qexample',
  amount: '0.1',
  sendMax: false,
  pathIndex: 0,
  fee: 'normal',
  lockedOutpoints: [],
}
const changed: ProposalFields = {
  kind: 'bitcoin',
  recipient: 'bcrt1qchanged',
  amount: '0.2',
  sendMax: false,
  inscription: null,
  fee: 'fast',
  pathIndex: 1,
}

beforeEach(() => {
  vi.clearAllMocks()
  clearProposalDraft(walletId)
})

describe('a spend draft handed over from Saffron', () => {
  it('gives a form that opens again while Saffron is asked the same answer', async () => {
    let answer: (value: { draft: ProposalDraftHandoff }) => void = () => {}
    const openMiniscriptDraft = vi.fn(
      () =>
        new Promise<{ draft: ProposalDraftHandoff }>((resolve) => {
          answer = resolve
        }),
    )

    vi.mocked(requireSaffron).mockReturnValue({ openMiniscriptDraft } as unknown as SaffronProvider)
    rememberDraftHandoff(walletId, 'handoff')

    const first = redeemDraftHandoff(walletId, built)

    expect(pendingDraftHandoffFor(walletId)).toBe('handoff')

    const second = redeemDraftHandoff(walletId, built)

    answer({ draft })
    await Promise.all([first, second])

    expect(openMiniscriptDraft).toHaveBeenCalledTimes(1)
    // Saffron hands the draft to no other wallet than the one the page built.
    expect(openMiniscriptDraft).toHaveBeenCalledWith({ handoff: 'handoff', ...built })
    expect(proposalDraftFor(walletId)).toEqual(draft)
    expect(pendingDraftHandoffFor(walletId)).toBeNull()
  })

  // The page was left while Saffron was asked, and a form opened later starts empty.
  it('keeps no draft that arrives after it was dropped', async () => {
    let answer: (value: { draft: ProposalDraftHandoff }) => void = () => {}
    const openMiniscriptDraft = vi.fn(
      () =>
        new Promise<{ draft: ProposalDraftHandoff }>((resolve) => {
          answer = resolve
        }),
    )

    vi.mocked(requireSaffron).mockReturnValue({ openMiniscriptDraft } as unknown as SaffronProvider)
    rememberDraftHandoff(walletId, 'handoff')

    const asked = redeemDraftHandoff(walletId, built)

    clearProposalDraft(walletId)
    answer({ draft })
    await asked

    expect(proposalDraftFor(walletId)).toBeNull()

    await redeemDraftHandoff(walletId, built)

    expect(proposalDraftFor(walletId)).toBeNull()
    expect(openMiniscriptDraft).toHaveBeenCalledTimes(1)
  })

  // The form closes when a read of the chain fails, and the one that opens after it must still say
  // that nothing of the payment arrived.
  it('stops asking once Saffron refuses the handoff, and keeps why until it is dismissed', async () => {
    const openMiniscriptDraft = vi.fn(async () => {
      throw new Error('This link to open a wallet has expired.')
    })

    vi.mocked(requireSaffron).mockReturnValue({ openMiniscriptDraft } as unknown as SaffronProvider)
    rememberDraftHandoff(walletId, 'handoff')

    await redeemDraftHandoff(walletId, built)

    expect(draftRefusalFor(walletId)).toBe('This link to open a wallet has expired.')
    expect(pendingDraftHandoffFor(walletId)).toBeNull()

    await redeemDraftHandoff(walletId, built)

    expect(openMiniscriptDraft).toHaveBeenCalledTimes(1)
    expect(draftRefusalFor(walletId)).toContain('expired')

    dismissDraftRefusal(walletId)

    expect(draftRefusalFor(walletId)).toBeNull()
  })

  it('keeps no refusal that arrives after the page was left, or past it', async () => {
    let refuse: (reason: Error) => void = () => {}
    const openMiniscriptDraft = vi.fn(
      () =>
        new Promise<{ draft: ProposalDraftHandoff }>((_resolve, reject) => {
          refuse = reject
        }),
    )

    vi.mocked(requireSaffron).mockReturnValue({ openMiniscriptDraft } as unknown as SaffronProvider)
    rememberDraftHandoff(walletId, 'handoff')

    const asked = redeemDraftHandoff(walletId, built)

    clearProposalDraft(walletId)
    refuse(new Error('This link to open a wallet has expired.'))
    await asked

    expect(draftRefusalFor(walletId)).toBeNull()

    rememberDraftHandoff(walletId, 'second')
    openMiniscriptDraft.mockRejectedValueOnce(new Error('This wallet is at another portal.'))
    await redeemDraftHandoff(walletId, built)
    clearProposalDraft(walletId)

    expect(draftRefusalFor(walletId)).toBeNull()
  })

  // The member changed the recipient, and the form closed under them: the one that opens next
  // mustn't bring back the recipient they replaced.
  it("keeps what the member changed the draft's form to, as long as the draft", () => {
    keepDraftFields(walletId, changed)
    expect(draftFieldsFor(walletId)).toBeNull()

    rememberProposalDraft(walletId, draft)
    expect(draftFieldsFor(walletId)).toBeNull()

    keepDraftFields(walletId, changed)
    expect(draftFieldsFor(walletId)).toEqual(changed)
    expect(proposalDraftFor(walletId)).toEqual(draft)

    clearProposalDraft(walletId)
    expect(draftFieldsFor(walletId)).toBeNull()

    rememberProposalDraft(walletId, draft)
    keepDraftFields(walletId, changed)
    rememberProposalDraft(walletId, { ...draft, amount: '0.3' })
    expect(draftFieldsFor(walletId)).toBeNull()
  })

  // What a form's history entry is marked a payment's by, and what a later visit to it looks for.
  it('holds a payment from its handoff until its draft or its refusal is dropped', async () => {
    const openMiniscriptDraft = vi.fn().mockRejectedValue(new Error('Expired'))

    vi.mocked(requireSaffron).mockReturnValue({ openMiniscriptDraft } as unknown as SaffronProvider)
    expect(holdsPaymentFor(walletId)).toBe(false)

    rememberDraftHandoff(walletId, 'handoff')
    expect(holdsPaymentFor(walletId)).toBe(true)

    await redeemDraftHandoff(walletId, built)
    expect(pendingDraftHandoffFor(walletId)).toBeNull()
    expect(holdsPaymentFor(walletId)).toBe(true)

    dismissDraftRefusal(walletId)
    expect(holdsPaymentFor(walletId)).toBe(false)

    rememberProposalDraft(walletId, draft)
    expect(holdsPaymentFor(walletId)).toBe(true)

    clearProposalDraft(walletId)
    expect(holdsPaymentFor(walletId)).toBe(false)
  })

  it('follows a wallet shared from the page of one invite link to the link it is set up at', () => {
    const other = 'BBBBBBBBBBBBBBBBBBBBBB'

    rememberDraftHandoff(walletId, 'handoff')
    moveDraftHandoff(walletId, walletId)
    expect(pendingDraftHandoffFor(walletId)).toBe('handoff')

    moveDraftHandoff(walletId, other)
    expect(pendingDraftHandoffFor(walletId)).toBeNull()
    expect(pendingDraftHandoffFor(other)).toBe('handoff')

    // A page with nothing handed to it takes nothing from the wallet's own.
    moveDraftHandoff(walletId, other)
    expect(pendingDraftHandoffFor(other)).toBe('handoff')
    clearProposalDraft(other)
  })

  it('goes with the session, so the next account in this tab reads none of it', () => {
    startSession(saffronSession)
    rememberProposalDraft(walletId, draft)
    keepDraftFields(walletId, changed)
    rememberDraftHandoff(walletId, 'handoff')

    endSession(saffronSession)

    expect(proposalDraftFor(walletId)).toBeNull()
    expect(draftFieldsFor(walletId)).toBeNull()
    expect(pendingDraftHandoffFor(walletId)).toBeNull()
  })

  it('clears a draft if work finishes after expiry before the timer runs', () => {
    startSession(saffronSession)
    rememberProposalDraft(walletId, draft)
    keepDraftFields(walletId, changed)

    vi.useFakeTimers({ toFake: ['Date'], now: saffronSession.expiresAt })
    try {
      expect(() => requireStillSignedIn(saffronSession)).toThrow(signInFirstMessage)
      expect(signedInSession).toThrow(signInFirstMessage)
      expect(proposalDraftFor(walletId)).toBeNull()
      expect(draftFieldsFor(walletId)).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})
