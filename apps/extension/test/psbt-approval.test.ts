import { maximumInscriptionsPerCoin, type WalletLayout } from '@saffron/core'
import { h } from 'preact'
import { act } from 'preact/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import type {
  ApprovalPsbt,
  ApprovalView,
  LedgerPsbtApproval,
  LedgerSignatures,
} from '../src/shared/approval-types'
import { firstOutputCount } from '../src/ui/hooks/first-rows'
import { signPsbtsOnLedger } from '../src/ui/ledger/ledger-device'
import type { ApprovalActions } from '../src/ui/pages/approve/approval-app'
import { eagerApprovalThumbnails } from '../src/ui/pages/approve/approval-inscriptions'
import { MarketApproval } from '../src/ui/pages/approve/market-approval'
import { PsbtApproval } from '../src/ui/pages/approve/psbt-approval'
import {
  buttonNamed,
  click,
  mountBelowTheFold,
  noticesIn,
  positionOf,
  screen,
  serve,
  show,
} from './popup-render'

vi.mock('../src/ui/ledger/ledger-device', () => ({ signPsbtsOnLedger: vi.fn() }))

const noAction = async () => undefined
const listed = `${'ab'.repeat(32)}i0`
const buyer = 'bcrt1p7d86ep54kqwzyke26cz6uux398tmweaf0valsqtc3aukp22wvzsq7aanpq'
const leavingWarning = 'Your inscription on input 0 goes to someone else'
const unindexedNotice = "ord hasn't indexed input 1's coin yet, so its inscriptions aren't shown"
const ledgerKeys = {
  fingerprint: '00000000',
  ordinalsExtendedPublicKey: '',
  paymentExtendedPublicKey: '',
}

function listing(
  overrides: Partial<ApprovalPsbt['listings'][number]> = {},
): ApprovalPsbt['listings'][number] {
  return {
    outpoint: `${'ab'.repeat(32)}:0`,
    value: '100000000',
    inscriptions: [],
    inscriptionCount: 0,
    payment: { address: buyer, value: '546', own: null },
    ...overrides,
  }
}

function listingPsbt(
  listings: ApprovalPsbt['listings'],
  ownNotices: string[] = [],
  dangerNotices: string[] = [],
): ApprovalPsbt {
  return {
    txid: 'cd'.repeat(32),
    commitment: 'listing',
    sharesInput: false,
    inputs: [],
    outputs: [],
    listings,
    fee: null,
    feeRate: null,
    leaving: null,
    atRiskInscriptions: [],
    leavingInscriptions: [],
    possibleParents: [],
    unprotectedInscriptions: [],
    ownNotices,
    dangerNotices,
    otherNotices: [],
  }
}

function wholePsbt(txid: string, outputCount: number): ApprovalPsbt {
  return {
    txid,
    commitment: 'whole',
    sharesInput: false,
    inputs: [
      {
        index: 0,
        outpoint: `${'ab'.repeat(32)}:0`,
        value: '100000',
        address: buyer,
        own: true,
        signs: true,
        inscriptions: [],
        inscriptionCount: 0,
      },
      {
        index: 1,
        outpoint: `${'ba'.repeat(32)}:0`,
        value: '1000',
        address: buyer,
        own: false,
        signs: false,
        inscriptions: null,
        inscriptionCount: 0,
      },
    ],
    outputs: Array.from({ length: outputCount }, (_, index) => ({
      index,
      address: buyer,
      script: null,
      value: '546',
      own: null,
      inscriptions: [],
      inscriptionCount: 0,
    })),
    listings: [],
    fee: '1000',
    feeRate: 2,
    leaving: '50000',
    atRiskInscriptions: [],
    leavingInscriptions: [],
    possibleParents: [],
    unprotectedInscriptions: [],
    ownNotices: [leavingWarning],
    dangerNotices: [],
    otherNotices: [unindexedNotice],
  }
}

// One that moves only the given amount, with nothing to warn of.
function harmlessPsbt(txid: string, outputCount: number, leaving: string): ApprovalPsbt {
  return {
    ...wholePsbt(txid, outputCount),
    leaving,
    ownNotices: [],
    otherNotices: [],
  }
}

async function showPsbts(
  psbts: ApprovalPsbt[],
  ledger: LedgerPsbtApproval | null = null,
  approve: ApprovalActions['approve'] = noAction,
  layout: WalletLayout = 'lanes',
): Promise<void> {
  await show(
    h(PsbtApproval, {
      view: {
        kind: 'sign-psbt',
        origin: 'https://site.example',
        network: 'regtest',
        walletId: 'first',
        walletName: 'first',
        layout,
        psbts,
        broadcasts: false,
        ledger,
        problem: null,
      },
      actions: { approve, reject: noAction },
    }),
  )
}

async function showListings(
  listings: ApprovalPsbt['listings'],
  ownNotices: string[] = [],
  ledger: LedgerPsbtApproval | null = null,
  approve: ApprovalActions['approve'] = noAction,
  layout: WalletLayout = 'lanes',
): Promise<void> {
  await showPsbts([listingPsbt(listings, ownNotices)], ledger, approve, layout)
}

function textOf(testId: string): string {
  return [...screen().querySelectorAll(`[data-testid="${testId}"]`)]
    .map((element) => element.textContent ?? '')
    .join(' | ')
}

beforeEach(() => {
  fakeBrowser.reset()
  serve(() => 'hold')
})

afterEach(async () => {
  await show(null)
})

describe('a listing’s window', () => {
  it('shows what the coin holds and who the payment pays', async () => {
    await showListings([
      listing(),
      listing({
        outpoint: `${'ab'.repeat(32)}:1`,
        value: '10000',
        inscriptions: [{ id: listed, number: 512 }],
        inscriptionCount: 25,
        payment: { address: buyer, value: '50000', own: 'receive' },
      }),
    ])

    expect(textOf('approval-listing')).toBe(
      `A coin1 BTC | A coin with these 25 inscriptions0.0001 BTCInscription #512${listed}24 more inscriptions not shown`,
    )
    expect(textOf('approval-listing-payment')).toContain('Someone else0.00000546 BTC')
    expect(textOf('approval-listing-payment')).toContain('Your payment address0.0005 BTC')
    expect(textOf('approval-wallet')).toBe('first')
  })

  it('shows the independently payable listing alongside a mixed PSBT’s proposed payment', async () => {
    const payment = wholePsbt('cd'.repeat(32), 2)
    await showPsbts([
      {
        ...payment,
        commitment: 'partial',
        inputs: payment.inputs.map((input) => ({
          ...input,
          signs: true,
          own: true,
          inscriptions: input.index === 0 ? [listed] : [],
          inscriptionCount: input.index === 0 ? 1 : 0,
        })),
        listings: [
          listing({
            value: '100000',
            inscriptions: [{ id: listed, number: 512 }],
            inscriptionCount: 1,
          }),
        ],
      },
    ])

    expect(textOf('approval-listing')).toContain(`Inscription #512${listed}`)
    expect(textOf('approval-listing-payment')).toContain(`Someone else0.00000546 BTC${buyer}`)
    expect(screen().textContent).toContain('even if the other proposed payments never happen')
    expect(textOf('approval-outputs')).toContain('Output 1')
  })

  // An inscription sent to the wallet can be made so its ID starts as a valuable one's does, and a
  // site that asks to list the first can hand over a PSBT that lists the second.
  it('names a listed inscription by its number and its whole ID, not by how the ID starts', async () => {
    const valuable = { id: `${'ab'.repeat(4)}${'11'.repeat(28)}i0`, number: 512 }
    const planted = { id: `${'ab'.repeat(4)}${'22'.repeat(28)}i0`, number: 98_000_000 }
    const listingOf = (inscription: typeof valuable) =>
      listing({ value: '546', inscriptions: [inscription], inscriptionCount: 1 })

    await showListings([listingOf(valuable)])

    const shownForValuable = textOf('approval-listing')

    await showListings([listingOf(planted)])

    expect(shownForValuable).toBe(
      `A coin with this inscription0.00000546 BTCInscription #512${valuable.id}`,
    )
    expect(textOf('approval-listing')).toBe(
      `A coin with this inscription0.00000546 BTCInscription #98000000${planted.id}`,
    )
  })

  it("calls a payment to the protected address so, and a single-address wallet's its address", async () => {
    const paidHome = listing({ payment: { address: buyer, value: '546', own: 'ordinals' } })

    await showListings([paidHome])
    expect(textOf('approval-listing-payment')).toContain('Your protected address')

    await showListings([paidHome], [], null, noAction, 'single-address')
    expect(textOf('approval-listing-payment')).toContain('Your address0.00000546 BTC')
    expect(textOf('approval-listing-payment')).not.toContain('protected')
  })

  // A site sizes the list, so the warnings can't sit below it.
  it('warns of a payment to someone else before the coins', async () => {
    await showPsbts([listingPsbt([listing()], ['The payment for input 0 goes to someone else'])])

    const warnings = noticesIn(screen())
    const listed = screen().querySelector('[data-testid="approval-listing"]')

    expect(warnings.map((warning) => warning.textContent)).toEqual([
      'The payment for input 0 goes to someone else',
    ])
    for (const warning of warnings) expect(positionOf(warning)).toBeLessThan(positionOf(listed))
    expect(screen().querySelector('[data-testid="approval-summary"]')).toBeNull()
  })

  // The Bitcoin app's setting holds for every listing in the request.
  it('says once, before the PSBTs, that a Ledger signs a listing only with Sighash types', async () => {
    const ledger = {
      network: 'regtest' as const,
      keys: ledgerKeys,
      psbts: [0, 1].map(() => ({ psbtBase64: '', lanes: ['ordinals' as const] })),
    }

    await showPsbts([listingPsbt([listing()]), listingPsbt([listing()])], ledger)

    const [said, ...again] = noticesIn(screen()).filter((notice) =>
      notice.textContent?.includes('Sighash types'),
    )

    expect(again).toEqual([])
    expect(positionOf(said)).toBeLessThan(
      positionOf(screen().querySelector('[data-testid="approval-psbt"]')),
    )
  })
})

it('shows mutable outputs as proposed and leaves an unknown fee unquoted', async () => {
  const warning = 'Input 0 (NONE). Its recipient and amount can change.'
  await showPsbts([
    {
      ...wholePsbt('ef'.repeat(32), 1),
      commitment: 'partial',
      ownNotices: [warning],
      fee: null,
      feeRate: null,
      leaving: null,
    },
  ])
  expect(noticesIn(screen())[0]?.textContent).toContain(warning)
  expect(screen().textContent).toContain('Input 0 · 0.001 BTC')
  expect(screen().textContent).toContain('Proposed outputs')
  expect(screen().textContent).toContain('Output 0')
  expect(screen().textContent).not.toContain('Fee')
})

describe('a whole transaction’s window', () => {
  // A site sizes a PSBT's outputs, up to thousands, and a request holds up to 20 PSBTs: a long list
  // must not push a PSBT's cost and warnings, or the next PSBT's, out of reach of Approve.
  it('shows costs and warnings before the outputs and bounds lists in chained input details', async () => {
    const outputCount = firstOutputCount + 40
    const parent = wholePsbt('ef'.repeat(32), outputCount)
    const child = wholePsbt('fe'.repeat(32), 2)
    const ids = Array.from(
      { length: maximumInscriptionsPerCoin + 1 },
      (_, i) => `${parent.txid}i${i}`,
    )
    child.batchInputSources = [{ psbt: 1, outputs: 1 }]
    child.inputs = child.inputs.map((input) =>
      input.own
        ? input
        : {
            ...input,
            outpoint: `${parent.txid}:1`,
            inscriptions: ids,
            inscriptionCount: ids.length + 3,
          },
    )
    await showPsbts([parent, child])

    const [crowded, short] = screen().querySelectorAll('[data-testid="approval-psbt"]')
    const outputsOf = (psbt: Element | undefined) =>
      psbt?.querySelector('[data-testid="approval-outputs"]')

    for (const psbt of [crowded, short] as Element[]) {
      const outputs = positionOf(outputsOf(psbt))
      const warnings = noticesIn(psbt)

      expect(positionOf(psbt.querySelector('[data-testid="approval-leaving"]'))).toBeLessThan(
        outputs,
      )
      expect(warnings.map((warning) => warning.textContent)).toEqual([
        leavingWarning,
        unindexedNotice,
      ])
      for (const warning of warnings) expect(positionOf(warning)).toBeLessThan(outputs)
    }

    expect(outputsOf(crowded)?.querySelectorAll('li')).toHaveLength(firstOutputCount)
    expect(outputsOf(short)?.querySelectorAll('li')).toHaveLength(2)
    const details = short?.querySelector('details')
    expect(details?.textContent).toContain('1 output from PSBT 1')
    expect(details?.textContent).toContain(ids[maximumInscriptionsPerCoin - 1])
    expect(details?.textContent).not.toContain(ids[maximumInscriptionsPerCoin])
    expect(details?.textContent).toContain('4 more inscriptions not shown')

    await click(buttonNamed(`Show all ${outputCount}`))

    expect(outputsOf(crowded)?.querySelectorAll('li')).toHaveLength(outputCount)
    expect(buttonNamed(`Show all ${outputCount}`)).toBeUndefined()
  })
})

describe("the wallet's own inscriptions going to someone else", () => {
  const valuable = { id: `${'ab'.repeat(4)}${'11'.repeat(28)}i0`, number: 512 }
  const leaving = [{ input: 1, inscriptions: [valuable], inscriptionCount: 1 }]
  const named = `Inscription #512${valuable.id}`

  // An output lists the first 20 inscriptions to land on it, and a site orders the inputs, so
  // the output's list may hold none of the wallet's own.
  it('names each by its number and whole ID before the outputs, by its input', async () => {
    await showPsbts([{ ...wholePsbt('ef'.repeat(32), 2), leavingInscriptions: leaving }])

    const names = screen().querySelector('[data-testid="approval-leaving-inscriptions"]')

    expect(names?.textContent).toBe(`Input 1${named}`)
    expect(positionOf(names)).toBeLessThan(
      positionOf(screen().querySelector('[data-testid="approval-outputs"]')),
    )
  })

  it('names outgoing inscriptions and inscriptions at risk before a batch and by input', async () => {
    await showPsbts([
      {
        ...harmlessPsbt('ef'.repeat(32), firstOutputCount, '1000'),
        ownNotices: ["Input 1's inscription would be split across outputs"],
        atRiskInscriptions: leaving,
      },
      {
        ...wholePsbt('fe'.repeat(32), 2),
        commitment: 'partial',
        leavingInscriptions: leaving.map((coin) => ({ ...coin, proposedOutput: 0 })),
      },
    ])

    const [riskInAll, riskInPsbt] = screen().querySelectorAll(
      '[data-testid="approval-at-risk-inscriptions"]',
    )
    expect(riskInAll?.textContent).toBe(`PSBT 1, input 1${named}`)
    expect(riskInPsbt?.textContent).toBe(`Input 1${named}`)
    const [inAll, ofItsPsbt] = screen().querySelectorAll(
      '[data-testid="approval-leaving-inscriptions"]',
    )

    expect(inAll?.textContent).toBe(`PSBT 2, input 1 → proposed output 0${named}`)
    expect(ofItsPsbt?.textContent).toBe(`Input 1 → proposed output 0${named}`)
    expect(positionOf(inAll)).toBeLessThan(
      positionOf(screen().querySelector('[data-testid="approval-outputs"] li')),
    )
  })
})

describe("the wallet's own inscriptions that inputs it doesn't sign can give children", () => {
  const parent = { id: `${'cd'.repeat(4)}${'22'.repeat(28)}i0`, number: 7 }
  const possibleParents = [{ input: 0, inscriptions: [parent], inscriptionCount: 1 }]
  const named = `Inscription #7${parent.id}`
  const names = () => screen().querySelectorAll('[data-testid="approval-possible-parents"]')

  // The inscription stays in the wallet, so only its output's row would name it, and a site
  // picks that row's place and what else lands there.
  it('names each by its number and whole ID before the outputs, by its input', async () => {
    await showPsbts([{ ...wholePsbt('ef'.repeat(32), firstOutputCount + 5), possibleParents }])

    const [ofItsPsbt] = names()

    expect(ofItsPsbt?.textContent).toBe(`Input 0${named}`)
    expect(ofItsPsbt?.parentElement?.textContent).toContain(
      'Yours, that can get child inscriptions',
    )
    expect(positionOf(ofItsPsbt)).toBeLessThan(
      positionOf(screen().querySelector('[data-testid="approval-outputs"]')),
    )
  })

  it('names them before the first of several PSBTs too, by their PSBT', async () => {
    await showPsbts([
      harmlessPsbt('ef'.repeat(32), firstOutputCount, '1000'),
      { ...wholePsbt('fe'.repeat(32), 2), possibleParents },
    ])

    const [inAll, ofItsPsbt] = names()

    expect(inAll?.textContent).toBe(`PSBT 2, input 0${named}`)
    expect(ofItsPsbt?.textContent).toBe(`Input 0${named}`)
    expect(positionOf(inAll)).toBeLessThan(
      positionOf(screen().querySelector('[data-testid="approval-outputs"] li')),
    )
  })

  it('shows no such list for a PSBT with none', async () => {
    await showPsbts([wholePsbt('ef'.repeat(32), 2)])

    expect(names()).toHaveLength(0)
  })
})

describe("the wallet's own inscriptions going to its payment addresses", () => {
  const moved = { id: `${'ef'.repeat(4)}${'33'.repeat(28)}i0`, number: 9 }
  const unprotectedInscriptions = [{ input: 0, inscriptions: [moved], inscriptionCount: 1 }]
  const named = `Inscription #9${moved.id}`
  const names = () => screen().querySelectorAll('[data-testid="approval-unprotected-inscriptions"]')

  // The inscription stays in the wallet, so only its output's row would name it, and a site
  // picks that row's place: past the first 10, it is folded away.
  it('names each by its number and whole ID before the outputs, by its input', async () => {
    await showPsbts([
      { ...wholePsbt('ef'.repeat(32), firstOutputCount + 5), unprotectedInscriptions },
    ])

    const [ofItsPsbt] = names()

    expect(ofItsPsbt?.textContent).toBe(`Input 0${named}`)
    expect(ofItsPsbt?.parentElement?.textContent).toContain(
      'Yours, going to one of your payment addresses',
    )
    expect(positionOf(ofItsPsbt)).toBeLessThan(
      positionOf(screen().querySelector('[data-testid="approval-outputs"]')),
    )
  })

  it('names them before the first of several PSBTs too, by their PSBT', async () => {
    await showPsbts([
      harmlessPsbt('ef'.repeat(32), firstOutputCount, '1000'),
      { ...wholePsbt('fe'.repeat(32), 2), unprotectedInscriptions },
    ])

    const [inAll, ofItsPsbt] = names()

    expect(inAll?.textContent).toBe(`PSBT 2, input 0${named}`)
    expect(ofItsPsbt?.textContent).toBe(`Input 0${named}`)
    expect(positionOf(inAll)).toBeLessThan(
      positionOf(screen().querySelector('[data-testid="approval-outputs"] li')),
    )
  })

  it('shows no such list for a PSBT with none', async () => {
    await showPsbts([wholePsbt('ef'.repeat(32), 2)])

    expect(names()).toHaveLength(0)
  })
})

describe('an output with no address', () => {
  // A site writes any script there, and the signature covers every byte of it.
  it('shows every byte of its script, and says when it only writes data', async () => {
    const psbt = harmlessPsbt('ef'.repeat(32), 3, '1000')
    const scripts = [null, { hex: '6a03010203', data: true }, { hex: '51', data: false }]

    await showPsbts([
      {
        ...psbt,
        outputs: psbt.outputs.map((output, position) => {
          const script = scripts[position] ?? null

          return { ...output, address: script ? null : output.address, script }
        }),
      },
    ])

    const rows = [...screen().querySelectorAll('[data-testid="approval-outputs"] li')]

    expect(rows.map((row) => row.querySelector('[data-testid="approval-output-script"]'))).toEqual([
      null,
      expect.anything(),
      expect.anything(),
    ])
    expect(textOf('approval-output-script')).toBe(
      'Writes this data on chain (OP_RETURN)6a03010203 | Pays this script51',
    )
  })
})

describe('a window of several PSBTs', () => {
  // A request holds up to 20 PSBTs, each sending up to the outputs drawn first, so harmless ones
  // ahead of one that drains the wallet would keep its cost and warning far from Approve.
  it('shows what leaves in all and every warning about the wallet’s coins before the first PSBT', async () => {
    const harmless = Array.from({ length: 19 }, (_, position) =>
      harmlessPsbt('ef'.repeat(32), firstOutputCount, position === 0 ? '-50000' : '1000'),
    )

    await showPsbts([...harmless, wholePsbt('fe'.repeat(32), 2)])

    const firstOutput = positionOf(screen().querySelector('[data-testid="approval-outputs"] li'))
    const before = noticesIn(screen()).filter((notice) => positionOf(notice) < firstOutput)

    expect(before.map((notice) => notice.textContent)).toEqual([`PSBT 20: ${leavingWarning}`])
    expect(textOf('approval-summary-leaving')).toBe('0.00068 BTC')
    expect(
      positionOf(screen().querySelector('[data-testid="approval-summary-leaving"]')),
    ).toBeLessThan(firstOutput)
    expect(screen().querySelectorAll('[data-testid="approval-psbt"]')).toHaveLength(20)
  })

  it('repeats a warning about a coin of another of the user’s wallets before the first PSBT', async () => {
    const warning =
      'Input 1 is a coin of Savings, not signed here; this would complete any listing Savings signed for it'

    await showPsbts([
      harmlessPsbt('ef'.repeat(32), 2, '1000'),
      { ...harmlessPsbt('fe'.repeat(32), 2, '1000'), ownNotices: [warning] },
    ])

    const [first] = noticesIn(screen())
    const firstOutput = positionOf(screen().querySelector('[data-testid="approval-outputs"] li'))

    expect(first?.textContent).toBe(`PSBT 2: ${warning}`)
    expect(positionOf(first)).toBeLessThan(firstOutput)
  })

  it('shows numbered amounts when a batch includes partial signatures', async () => {
    const partial = {
      ...harmlessPsbt('ab'.repeat(32), 2, '250000'),
      commitment: 'partial' as const,
    }
    await showPsbts([
      harmlessPsbt('ef'.repeat(32), 2, '100000'),
      partial,
      { ...partial, txid: 'cd'.repeat(32), leaving: '-200000' },
      { ...partial, txid: 'ba'.repeat(32), fee: null, feeRate: null, leaving: null },
    ])

    const summary = screen().querySelector('[data-testid="approval-summary"]')
    expect(summary?.querySelector('[data-testid="approval-summary-leaving"]')).toBeNull()
    const rows = summary?.querySelectorAll('li')
    expect(Array.from(rows ?? [], (row) => row.textContent)).toEqual([
      'PSBT 1−0.001 BTC',
      'PSBT 2 (proposed)−0.0025 BTC',
      'PSBT 3 (proposed)+0.002 BTC',
      'PSBT 4 (proposed)Spend unknown',
    ])
  })

  it('shows each conflicting whole payment with its amount and peer warning', async () => {
    const whole = { ...harmlessPsbt('ca'.repeat(32), 1, '50000'), sharesInput: true }
    await showPsbts([
      { ...whole, ownNotices: ['Conflicts with PSBT 2. Each shared coin can be spent only once.'] },
      {
        ...whole,
        txid: 'ac'.repeat(32),
        ownNotices: ['Conflicts with PSBT 1. Each shared coin can be spent only once.'],
      },
    ])

    const summary = screen().querySelector('[data-testid="approval-summary"]')
    expect(summary?.querySelector('[data-testid="approval-summary-leaving"]')).toBeNull()
    expect(Array.from(summary?.querySelectorAll('li') ?? [], (row) => row.textContent)).toEqual([
      'PSBT 1−0.0005 BTC',
      'PSBT 2−0.0005 BTC',
    ])
    expect(summary?.textContent).toContain(
      'PSBT 1: Conflicts with PSBT 2. Each shared coin can be spent only once.',
    )
    expect(summary?.textContent).toContain(
      'PSBT 2: Conflicts with PSBT 1. Each shared coin can be spent only once.',
    )
  })

  // A listing that pays the wallet's own address warns of nothing, however little it asks.
  it('names every listing, with its price, before the first PSBT', async () => {
    const harmless = Array.from({ length: 19 }, () =>
      harmlessPsbt('ef'.repeat(32), firstOutputCount, '1000'),
    )
    const cheap = listing({
      inscriptionCount: 1,
      payment: { address: buyer, value: '600', own: 'receive' },
    })

    await showPsbts([...harmless, listingPsbt([cheap])])

    const listings = screen().querySelector('[data-testid="approval-summary-listings"]')
    const firstOutput = positionOf(screen().querySelector('[data-testid="approval-outputs"] li'))

    expect(listings?.textContent).toContain('PSBT 20 lists a coin with 1 inscription')
    expect(listings?.textContent).toContain('for 0.000006 BTC')
    expect(positionOf(listings)).toBeLessThan(firstOutput)
  })

  // A site sizes the listings too, and one row reads like the next unless it says which coin it
  // lists and who is paid, so the warnings come before them all.
  it('warns before the listings, and says which coin each lists and who is paid', async () => {
    const fair = Array.from({ length: 19 }, () =>
      listingPsbt([listing({ payment: { address: buyer, value: '50000', own: 'receive' } })]),
    )
    const warning = 'The payment for input 0 goes to someone else'
    const taken = listingPsbt(
      [listing({ inscriptions: [{ id: listed, number: 512 }], inscriptionCount: 1 })],
      [warning],
    )

    await showPsbts([...fair, taken])

    const listings = screen().querySelector('[data-testid="approval-summary-listings"]')
    const rows = [...(listings?.querySelectorAll('li') ?? [])]
    const [first] = noticesIn(screen())

    expect(first?.textContent).toBe(`PSBT 20: ${warning}`)
    expect(positionOf(first)).toBeLessThan(positionOf(listings))
    expect(rows).toHaveLength(20)
    expect(rows[0]?.textContent).toContain('PSBT 1 lists a coin of 1 BTC')
    expect(rows[0]?.textContent).toContain('Your payment address')
    expect(rows[19]?.textContent).toContain('Inscription #512')
    expect(rows[19]?.textContent).toContain('Someone else')
  })
})

describe('a Ledger wallet’s window', () => {
  it('signs on the Ledger, saying which pass it is on, then approves with the signatures', async () => {
    const passDone = Promise.withResolvers<void>()
    const approved = Promise.withResolvers<void>()
    const signatures: LedgerSignatures = { kind: 'psbts', psbts: [[]] }
    const approve = vi.fn(async () => approved.resolve())

    vi.mocked(signPsbtsOnLedger).mockImplementation(async (_approval, passStarted) => {
      passStarted(0, 'ordinals', 0, 1)
      await passDone.promise

      return signatures
    })

    await showListings(
      [listing()],
      [],
      { network: 'regtest', keys: ledgerKeys, psbts: [{ psbtBase64: '', lanes: ['ordinals'] }] },
      approve,
    )
    await click(buttonNamed('Sign on Ledger'))

    expect(screen().textContent).toContain('Check the PSBT on your Ledger and approve it')
    expect(approve).not.toHaveBeenCalled()

    await act(async () => {
      passDone.resolve()
      await approved.promise
    })

    expect(approve).toHaveBeenCalledWith('first', { ledger: signatures })
    expect(screen().textContent).not.toContain('Check the PSBT on your Ledger')
  })

  it('starts the device only while the end of the request is on screen', async () => {
    vi.mocked(signPsbtsOnLedger).mockReset()
    vi.mocked(signPsbtsOnLedger).mockResolvedValue({ kind: 'psbts', psbts: [[]] })

    await showListings([listing()], [], {
      network: 'regtest',
      keys: ledgerKeys,
      psbts: [{ psbtBase64: '', lanes: ['ordinals'] }],
    })

    const area = screen().querySelector('main')

    if (!area) throw new Error('No scrolling area')

    // linkedom lays nothing out, so the request is given a height past its window's.
    Object.assign(area, { scrollHeight: 2_000, clientHeight: 500, scrollTop: 0 })
    await click(buttonNamed('Sign on Ledger'))
    expect(signPsbtsOnLedger).not.toHaveBeenCalled()

    Object.assign(area, { scrollTop: 1_500 })
    await act(() => {
      area.dispatchEvent(new window.Event('scroll'))
    })
    await click(buttonNamed('Sign on Ledger'))
    expect(signPsbtsOnLedger).toHaveBeenCalledTimes(1)
  })
})

describe('market package reviews', () => {
  const inscriptions = Array.from({ length: maximumInscriptionsPerCoin + 1 }, (_, index) => ({
    id: `${'ab'.repeat(32)}i${index}`,
    number: index,
  }))
  const asset = { ...listing(), inscriptions, address: buyer, sellingWallet: 'Other wallet' }
  const outputs = wholePsbt('txid', firstOutputCount + 1).outputs
  const view: Extract<ApprovalView, { kind: 'market-package' }> = {
    kind: 'market-package',
    operation: 'purchase',
    warnings: ['Settlement has a high fee.'],
    origin: 'https://market.example',
    network: 'regtest',
    walletId: 'first',
    walletName: 'first',
    assets: [asset],
    outputs,
    payouts: [{ address: buyer, value: '50000' }],
    fee: '1000',
    feeRate: 2,
    leaving: '50000',
    walletsPastRestoreWindow: [
      { id: 'first', name: 'Buyer' },
      { id: 'second', name: 'Royalties' },
    ],
    problem: null,
  }
  const showMarket = (changes: Partial<typeof view> = {}) =>
    show(
      h(MarketApproval, {
        view: { ...view, ...changes },
        actions: { approve: noAction, reject: noAction },
      }),
    )
  const section = (name: string) =>
    [...screen().querySelectorAll('h2')].find((h) => h.textContent === name)?.parentElement

  it('puts cost and warnings first and keeps every inscription and output available', async () => {
    const first = outputs[0] as (typeof outputs)[number]
    await showMarket({
      outputs: [
        { ...first, address: null, script: { hex: '6a01ab', data: true } },
        { ...first, own: 'ordinals' },
        ...outputs.slice(2),
      ],
    })
    const assets = section('Inscriptions to receive')
    const payments = section('Purchase outputs')
    const notices = noticesIn(screen())
    for (const warning of [
      'Settlement has a high fee.',
      'Restoring Buyer may miss a payment',
      'Restoring Royalties may miss a payment',
      'Other wallet',
    ]) {
      expect(
        positionOf(notices.find((notice) => notice.textContent?.includes(warning))),
      ).toBeLessThan(positionOf(assets))
    }
    expect(positionOf(section('Wallet spend'))).toBeLessThan(positionOf(assets))
    expect(positionOf(section('Network fee'))).toBeLessThan(positionOf(payments))
    const lastId = inscriptions.at(-1)?.id as string
    expect(assets?.textContent).not.toContain(lastId)
    await click(buttonNamed(`Show all ${inscriptions.length}`))
    expect(assets?.textContent).toContain(lastId)
    const rows = () => [...(payments?.querySelectorAll('li') ?? [])]
    expect(rows()).toHaveLength(firstOutputCount)
    expect(rows()[0]?.textContent).toContain('6a01ab')
    expect(rows()[1]?.textContent).toContain('Your protected address')
    await click(buttonNamed(`Show all ${outputs.length}`))
    expect(rows()).toHaveLength(outputs.length)
  })

  it('shows lot and multi-listing layouts cleanly without recovery noise, with expandable payout addresses', async () => {
    const firstCoin = {
      ...asset,
      sellingWallet: null,
      value: '330',
      inscriptions: [{ id: listed, number: 11339403 }],
    }
    const secondId = `${'ef'.repeat(32)}i0`
    const secondCoin = {
      ...asset,
      outpoint: `${'cd'.repeat(32)}:0`,
      sellingWallet: null,
      value: '330',
      inscriptions: [{ id: secondId, number: 11339408 }],
    }
    const secondAddress = 'bcrt1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'

    // Lot listing (single payout for multiple coins)
    await showMarket({ operation: 'listing', assets: [firstCoin, secondCoin] })
    const lotAssets = section('Included inscriptions')
    expect(screen().querySelector('h1')?.textContent).toBe('List 2 inscriptions as a lot')
    expect(positionOf(section('Lot price'))).toBeLessThan(positionOf(lotAssets))
    expect(section('Network fee')).toBeUndefined()
    expect(lotAssets?.textContent).not.toContain(firstCoin.outpoint)
    expect(noticesIn(screen()).map((notice) => notice.textContent)).toEqual([
      'Settlement has a high fee.',
    ])
    expect(screen().querySelector('button[aria-label="Copy payout address"]')).not.toBeNull()

    // Independent multiple listings (one unified card + collapsible payout addresses)
    await showMarket({
      operation: 'listing',
      assets: [firstCoin, secondCoin],
      payouts: [
        { address: buyer, value: '99000330' },
        { address: secondAddress, value: '99000330' },
      ],
    })
    const listingsSection = section('Listings')
    expect(screen().querySelector('h1')?.textContent).toBe('List 2 inscriptions')
    expect(positionOf(section('Total'))).toBeLessThan(positionOf(listingsSection))
    expect(screen().textContent).toContain('1.9800066 BTC')
    expect(screen().textContent).toContain('2 listings')
    expect(screen().textContent).toContain('Sign 2 listings')
    expect(screen().textContent).not.toContain('Seller payout')
    expect(screen().textContent).not.toContain('Payout if all listings sell')
    expect(screen().textContent).not.toContain('share one recovery')
    expect(screen().textContent).not.toContain('recovery window')
    expect(listingsSection?.textContent).toContain('#11339403')
    expect(listingsSection?.textContent).toContain('#11339408')
    expect(listingsSection?.textContent).toContain('0.9900033 BTC')
    expect(listingsSection?.textContent).toContain('330 SATS')
    expect(listingsSection?.textContent).not.toContain('postage')
    expect(listingsSection?.textContent).toContain(listed)
    expect(listingsSection?.textContent).toContain(secondId)
    // Real warnings stay above the list
    const realWarning = noticesIn(screen()).find((notice) =>
      notice.textContent?.includes('Settlement has a high fee.'),
    )
    expect(positionOf(realWarning)).toBeLessThan(positionOf(listingsSection))
    // Payout addresses are hidden until expanded, then revealed with copy actions
    expect(screen().querySelectorAll('button[aria-label="Copy payout address"]')).toHaveLength(0)
    await click(buttonNamed('Addresses'))
    expect(screen().querySelectorAll('button[aria-label="Copy payout address"]')).toHaveLength(2)
    expect(screen().textContent).toContain('Listing 1 · #11339403')
    expect(screen().textContent).toContain('Listing 2 · #11339408')
    await click(buttonNamed('Hide'))
    expect(screen().querySelectorAll('button[aria-label="Copy payout address"]')).toHaveLength(0)

    // Multi-inscription coin in a batch listing labels its drawer entry by count, not just the first item
    const bundledCoin = {
      ...firstCoin,
      inscriptions: [
        { id: listed, number: 11339403 },
        { id: secondId, number: 11339408 },
      ],
    }
    await showMarket({
      operation: 'listing',
      assets: [bundledCoin, secondCoin],
      payouts: [
        { address: buyer, value: '15000000' },
        { address: secondAddress, value: '8500000' },
      ],
    })
    expect(section('Listings')?.textContent).toContain('2 inscriptions on one coin')
    await click(buttonNamed('Addresses'))
    expect(screen().textContent).toContain('Listing 1 · 2 inscriptions')
    expect(screen().textContent).toContain('Listing 2 · #11339408')
  })

  it('shows a preview, copy actions, and a continuous inscription ID on a single listing', async () => {
    const single = {
      ...asset,
      sellingWallet: null,
      value: '330',
      inscriptions: [
        {
          id: listed,
          number: 74007124,
          contentType: 'text/html',
          contentUrl: `http://ord/content/${listed}`,
        },
      ],
    }

    await showMarket({ operation: 'listing', warnings: [], assets: [single] })

    expect(textOf('approval-wallet')).toBe('first')
    expect(screen().querySelector('h1')?.textContent).toBe('List inscription')
    expect(section('Listing price')).not.toBeUndefined()
    expect(screen().querySelector('button[aria-label="Copy payout address"]')).not.toBeNull()
    expect(screen().querySelector('button[aria-label="Copy inscription ID"]')).not.toBeNull()
    expect(section('Inscription')?.textContent).toContain('Inscription #74007124')
    expect(section('Inscription')?.textContent).toContain('330 SATS')
    expect(section('Inscription')?.textContent).toContain(listed)
    expect(section('Inscription')?.textContent).toContain('HTML')
    expect(section('Inscription')?.textContent).not.toContain(single.outpoint)
    expect(noticesIn(screen())).toHaveLength(0)
  })

  it('eagerly frames only the first four listing thumbnails and leaves the rest lazy', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => new Promise<Response>(() => undefined))

    mountBelowTheFold(true)

    try {
      const assets = Array.from({ length: eagerApprovalThumbnails + 2 }, (_, index) => {
        const id = `${index.toString(16).padStart(64, '0')}i0`

        return {
          ...asset,
          outpoint: `${index.toString(16).padStart(64, '0')}:0`,
          sellingWallet: null,
          value: '546',
          inscriptions: [
            {
              id,
              number: index + 1,
              contentType: 'image/png',
              contentUrl: `http://ord/content/${id}`,
            },
          ],
        }
      })

      await showMarket({
        operation: 'listing',
        warnings: [],
        assets,
        payouts: assets.map(() => ({ address: buyer, value: '10000' })),
      })

      expect(screen().querySelectorAll('iframe')).toHaveLength(eagerApprovalThumbnails)
    } finally {
      mountBelowTheFold(false)
      fetchSpy.mockRestore()
    }
  })

  it('shows the Listing header badge when every PSBT in a direct request is a listing', async () => {
    await showListings([listing()])

    expect(textOf('approval-wallet')).toBe('first')
    expect(screen().textContent).toContain('Listing')
  })
  it('renders dangerNotices as alerts in both the batch summary and the PSBT card', async () => {
    const danger = 'The payment for input 0 goes to someone else'

    await showPsbts([
      harmlessPsbt('ef'.repeat(32), 1, '1000'),
      listingPsbt([listing()], [danger, 'Caution'], [danger]),
    ])

    expect([...screen().querySelectorAll('[role="alert"]')].map((el) => el.textContent)).toEqual([
      `PSBT 2: ${danger}`,
      danger,
    ])
    expect(noticesIn(screen()).map((el) => el.textContent)).toEqual(['PSBT 2: Caution', 'Caution'])
  })
})
