import { createHash } from 'node:crypto'
import {
  ChainRequestError,
  createEsploraClient,
  type EsploraClient,
  type EsploraTransaction,
  type OrdClient,
  requestConcurrency,
  roundFeeRate,
} from '@saffron/chain'
import {
  type AddressChain,
  inputOutpoints,
  keyExpressionAt,
  mayHaveGoneOutMessage,
  miniscriptAccountPath,
  networks,
  outpointOf,
  relativeTimeFlag,
  transactionIdOf,
  transactionOutputs,
  type WalletUtxo,
} from '@saffron/core'
import type { LedgerSession } from '@saffron/ledger'
import {
  compileWallet,
  type DerivedScript,
  deriveScripts,
  finalizePsbt,
  paymentIndexOnChain,
  type SpendPath,
  type WalletAnalysis,
} from '@saffron/miniscript'
import { base64, hex } from '@scure/base'
import { Transaction } from '@scure/btc-signer'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ProposalEvent } from '../src/events/transaction-events'
import type { WalletEvent } from '../src/events/wallet-events'
import { inscriptionCoinLabel } from '../src/format/inscription-coin'
import { alreadySignedMessage, notOnPathMessage } from '../src/ledger/ledger-errors'
import { type LedgerSignature, withLedgerSignatures } from '../src/ledger/ledger-signatures'
import { checkLedgerCanSign } from '../src/ledger/ledger-wallet'
import {
  finalizedPsbtMessage,
  noSignaturesMessage,
  psbtFile,
  signaturesFromPsbt,
} from '../src/signers/file-signer'
import {
  cancelledCopyMessage,
  draftLocks,
  draftProposal,
  freeCoins,
  freeInscriptionCoins,
  inscriptionHeldMessage,
  inscriptionLockedMessage,
  isLockedDraftCoin,
  keptCoinsMessage,
  maximumAmount,
  type ProposalDraft,
  replacementFeeMessage,
  replacementFeeRate,
  sameTransactionMessage,
} from '../src/spend/new-proposal'
import { broadcastProposal, checkProposalFirst, isReplaceable } from '../src/spend/proposal-actions'
import { fieldsOfHandoff, pickedCoin, pickOf } from '../src/spend/proposal-fields'
import {
  checkTransaction,
  foreignCoinsMessage,
  heldChangeIndexes,
  type ProposalView,
  sharedChangeMessage,
  unreadableOutputsMessage,
  unsignablePathMessage,
  viewProposals,
} from '../src/spend/proposal-views'
import { refreshNotice } from '../src/spend/refresh'
import { coinTotals, pathChoices, spendingLoader } from '../src/spend/spending'
import { readWallet, type WalletRead } from '../src/spend/wallet-read'
import { loadEngine } from './engine'
import { foldAsMember } from './posted-events'
import {
  accountKey,
  FakeChain,
  network,
  recipientAddress,
  seed,
  signed,
  signedPsbt,
  type TestWallet,
  testWallet,
} from './wallet-fixtures'

vi.mock('../src/engine/engine-client', () => import('./engine-client-in-process'))

const inscriptionId = `${'cc'.repeat(32)}i0`

let analysis: WalletAnalysis
let lanes: Record<AddressChain, DerivedScript[]>
let siblings: TestWallet // two paths on one script, so one transaction can go along either
let recipient: string

beforeAll(async () => {
  loadEngine()
  ;({ analysis, lanes } = testWallet('thresh(2,pk(@0),pk(@1),pk(@2))', [0, 1, 2].map(accountKey)))
  siblings = testWallet('and(pk(@0),or(pk(@1),and(pk(@2),pk(@3))))', [0, 1, 2, 3].map(accountKey))

  recipient = recipientAddress()
})

function draft(send: ProposalDraft['send'], replacing: ProposalView | null = null): ProposalDraft {
  return { send, recipient, feeRate: 2, pathIndex: 0, replacing }
}

// A signatures event from cosigner `account` for a proposal, as this read sees it.
async function signaturesFor(
  proposal: ProposalEvent,
  read: WalletRead,
  chain: FakeChain,
  account = 0,
): Promise<WalletEvent> {
  const [view] = (await chain.views([proposal], read)) as [ProposalView]

  return {
    kind: 'signatures',
    txid: transactionIdOf(proposal.transaction),
    signatures: await signed(view, account),
  }
}

// Shaped like a path, but not one of the wallet's.
function foreignPath(): SpendPath {
  return { ...(analysis.paths[0] as SpendPath), signers: [{ threshold: 1, keys: [7] }] }
}

function receiveAddress(paymentIndex: number): string | undefined {
  return deriveScripts({
    descriptor: analysis.descriptor,
    network,
    chain: 'receive',
    indexes: [paymentIndexOnChain('receive', paymentIndex)],
  })[0]?.address
}

// Answers after a moment, counting how many requests were in flight at once.
function inFlight() {
  let current = 0
  let most = 0

  return {
    answer: async <Answer>(answer: Answer): Promise<Answer> => {
      current += 1
      most = Math.max(most, current)
      await new Promise((resolve) => setTimeout(resolve, 2))
      current -= 1

      return answer
    },
    most: () => most,
  }
}

const tip = { id: '33'.repeat(32), height: 110, previousBlockHash: null, medianTime: 0 }

function changeIndexOf(event: ProposalEvent): number | null {
  const outputs = new Set(
    transactionOutputs(event.transaction, networks.regtest).map((output) => output.address),
  )
  const index = lanes.change.findIndex((script) => outputs.has(script.address))

  return index === -1 ? null : index
}

describe('proposal views', () => {
  it('shows a proposal paying an output without an address as invalid', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const coin = chain.coin('receive', 1, 100_000n)
    const transaction = new Transaction({ allowUnknownOutputs: true, version: 2 })

    transaction.addInput({ txid: hex.decode(coin.txid), index: 0, sequence: 0xfffffffd })
    transaction.addOutput({ script: hex.decode('6a00'), amount: 0n })

    const [view] = await chain.views(
      [
        {
          kind: 'proposal',
          transaction: hex.encode(transaction.unsignedTx),
          path: analysis.paths[0] as SpendPath,
        },
      ],
      chain.read([coin]),
    )

    expect(view).toMatchObject({
      status: { kind: 'invalid', problem: unreadableOutputsMessage },
      outputs: [],
    })
  })

  it("doesn't let a proposal that can never confirm replace one that can", async () => {
    const chain = new FakeChain({ analysis, lanes })
    const read = chain.read([chain.coin('receive', 1, 100_000n)])
    const honest = draftProposal(draft({ kind: 'bitcoin', amount: 20_000n }), {
      analysis,
      network,
      read,
      views: [],
    })
    const spent = chain.coin('receive', 2, 50_000n)
    const transaction = Transaction.fromRaw(hex.decode(honest.transaction), {
      allowUnknownOutputs: true,
    })

    transaction.addInput({ txid: hex.decode(spent.txid), index: 0, sequence: 0xfffffffd })
    chain.spenders.set(`${spent.txid}:0`, { txid: 'ee'.repeat(32), blockHeight: 105 })

    const seen = await chain.views(
      [honest, { ...honest, transaction: hex.encode(transaction.unsignedTx) }],
      read,
    )

    expect(seen.map((view) => view.status.kind)).toEqual(['collecting', 'conflicted'])
  })

  it("shows a transaction on chain as confirmed only when it spends this wallet's coins", async () => {
    const chain = new FakeChain({ analysis, lanes })
    const read = chain.read([chain.coin('receive', 1, 100_000n)])
    const proposal = draftProposal(draft({ kind: 'bitcoin', amount: 20_000n }), {
      analysis,
      network,
      read,
      views: [],
    })
    const txid = transactionIdOf(proposal.transaction)
    const confirmed = (address: string): EsploraTransaction => ({
      txid,
      isCoinbase: false,
      blockHeight: 120,
      blockHash: '77'.repeat(32),
      blockTime: null,
      virtualSize: 150,
      inputs: [{ outpoint: `${'ee'.repeat(32)}:0`, address, value: 100_000n }],
      outputs: [],
    })

    chain.onChain.set(txid, confirmed(recipient))
    expect((await chain.views([proposal], read))[0]?.status).toEqual({
      kind: 'invalid',
      problem: foreignCoinsMessage,
    })

    chain.onChain.set(txid, confirmed(lanes.receive[2]?.address as string))
    expect((await chain.views([proposal], read))[0]?.status).toEqual({
      kind: 'confirmed',
      blockHeight: 120,
    })
  })

  it('counts a cancel only while no signature verifies', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const read = chain.read([chain.coin('receive', 1, 100_000n), chain.coin('receive', 1, 90_000n)])
    const context = { analysis, network, read, views: [] }
    const first = draftProposal(draft({ kind: 'bitcoin', amount: 20_000n }), context)
    const second = draftProposal(draft({ kind: 'bitcoin', amount: 15_000n }), {
      ...context,
      read: {
        ...read,
        coins: read.coins.filter(
          (coin) => !inputOutpoints(first.transaction).includes(`${coin.txid}:${coin.vout}`),
        ),
      },
    })
    const [firstTxid, secondTxid] = [first, second].map((event) =>
      transactionIdOf(event.transaction),
    )
    const [open] = await chain.views([second], read)
    const junk = [{ input: 0, key: 1, signature: 'ab'.repeat(64) }]
    const seen = await chain.views(
      [
        first,
        second,
        { kind: 'signatures', txid: firstTxid as string, signatures: junk },
        { kind: 'cancel', txid: firstTxid as string },
        // Past what the engine's WASM build counts in a usize.
        {
          kind: 'signatures',
          txid: secondTxid as string,
          signatures: [{ input: 2 ** 32, key: 1, signature: 'ab'.repeat(64) }],
        },
        {
          kind: 'signatures',
          txid: secondTxid as string,
          signatures: await signed(open as ProposalView, 1),
        },
        { kind: 'cancel', txid: secondTxid as string },
      ],
      read,
    )

    expect(seen.map((view) => view.status.kind)).toEqual(['cancelled', 'collecting'])
    expect(seen[1]?.open?.collected.signatures).toHaveLength(1)
    expect(seen[1]?.open?.skipped).toBe(1)

    // A signer whose window was open when the cancel came still signed it, so it holds again.
    const [signedLate] = await chain.views(
      [
        first,
        { kind: 'cancel', txid: firstTxid as string },
        await signaturesFor(first, read, chain),
      ],
      read,
    )

    expect(signedLate?.status.kind).toBe('collecting')
    expect(signedLate?.heldChange).toBe(changeIndexOf(first))
  })

  it('indexes unrelated coins once for a batch of proposals and again on a new read', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const coin = chain.coin('receive', 1, 100_000n)
    const read = chain.read([coin])
    const proposals = [10_000n, 20_000n].map((amount) =>
      draftProposal(draft({ kind: 'bitcoin', amount }), { analysis, network, read, views: [] }),
    )
    const other = chain.coin('receive', 1, 50_000n)
    const txid = vi.fn(() => other.txid)
    const unrelated = {
      ...other,
      get txid() {
        return txid()
      },
    }
    const views = await chain.views(proposals, { ...read, coins: [coin, unrelated] })

    expect(views.some((view) => view.status.kind === 'collecting')).toBe(true)
    expect(txid).toHaveBeenCalledTimes(1)
    const next = await chain.views(proposals, { ...read, coins: [unrelated] })
    expect(next.every((view) => view.status.kind === 'invalid')).toBe(true)
    expect(txid).toHaveBeenCalledTimes(2)
  })

  it('views proposals a few at a time', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const read = chain.read([chain.coin('receive', 1, 100_000n)])
    const proposals = Array.from({ length: requestConcurrency + 4 }, (_, position) =>
      draftProposal(draft({ kind: 'bitcoin', amount: 10_000n + BigInt(position) * 1_000n }), {
        analysis,
        network,
        read,
        views: [],
      }),
    )
    const requests = inFlight()
    const views = await viewProposals(foldAsMember(proposals, analysis), {
      analysis,
      network,
      read,
      esplora: {
        ...chain.esplora,
        transaction: (txid: string) => requests.answer(chain.onChain.get(txid) ?? null),
      } as EsploraClient,
      ord: chain.ord,
    })

    expect(views).toHaveLength(proposals.length)
    expect(requests.most()).toBe(requestConcurrency)
  })
})

describe('reading the wallet', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('counts an unconfirmed payment as pending, not available', () => {
    const chain = new FakeChain({ analysis, lanes })
    const unconfirmed = { ...chain.coin('receive', 2, 40_000n), confirmations: 0 }
    const read = chain.read([
      chain.coin('receive', 1, 100_000n),
      unconfirmed,
      chain.coin('receive', 0, 10_000n),
    ])

    expect(coinTotals({ read })).toEqual({
      total: 150_000n,
      available: 100_000n,
      pending: 40_000n,
      protected: 10_000n,
      coinCount: 3,
      inscriptionCount: 0,
    })
  })

  it("reads both lanes at once, and each address's coins and transactions boundedly", async () => {
    const used = new Set(Array.from({ length: 7 }, (_, index) => receiveAddress(index)))
    const scans = inFlight()
    const histories = inFlight()
    const esplora = {
      usedAddresses: (list: string[]) =>
        scans.answer(new Set(list.filter((address) => used.has(address)))),
      addressUtxos: () => histories.answer([]),
      addressTransactions: () => histories.answer([]),
      tip: async () => tip,
    } as unknown as EsploraClient

    await readWallet(analysis, network, { esplora, ord: {} as OrdClient })

    expect(scans.most()).toBe(2)
    expect(histories.most()).toBe(2 * requestConcurrency)
  })

  it('follows used addresses past the first two hundred, a gap at a time', async () => {
    const used = Array.from({ length: 12 }, (_, step) => 19 + step * 20)
    const usedAddresses = new Set(used.map((index) => receiveAddress(index)))
    const counted: string[] = []
    const esplora = {
      usedAddresses: async (list: string[]) => {
        counted.push(...list)

        return new Set(list.filter((address) => usedAddresses.has(address)))
      },
      addressUtxos: async () => [],
      addressTransactions: async () => [],
      tip: async () => tip,
    } as unknown as EsploraClient
    const read = await readWallet(analysis, network, { esplora, ord: {} as OrdClient })

    expect(read.used.receive).toEqual(used)
    expect(read.addresses.payment('receive', 239)).toBe(receiveAddress(239))
    // Each lane up to a full gap past its last used address, and no further.
    expect(counted).toHaveLength(260 + 20)
  })

  it('reads the wallet again for a new proposal or Check again, not for signatures or cancels', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const read = chain.read([chain.coin('receive', 1, 100_000n)])
    const [first, second] = [20_000n, 30_000n].map((amount) =>
      draftProposal(draft({ kind: 'bitcoin', amount }), { analysis, network, read, views: [] }),
    ) as [ProposalEvent, ProposalEvent]
    const txid = transactionIdOf(first.transaction)
    let reads = 0
    const esplora = {
      ...chain.esplora,
      usedAddresses: async () => new Set(),
      addressUtxos: async () => [],
      addressTransactions: async () => [],
      feeEstimates: async () => ({}),
      tip: async () => {
        reads += 1

        return tip
      },
    } as unknown as EsploraClient
    const load = spendingLoader(analysis, network, { esplora, ord: {} as OrdClient })
    const viewed = async (events: WalletEvent[], attempt = 0) =>
      (await load(foldAsMember(events, analysis), attempt))?.views.length
    const junk = [{ input: 0, key: 1, signature: 'ab'.repeat(64) }]

    expect(await viewed([first])).toBe(1)
    expect(await viewed([first, { kind: 'signatures', txid, signatures: junk }])).toBe(1)
    expect(await viewed([first, { kind: 'cancel', txid }])).toBe(1)
    expect(reads).toBe(1)
    expect(await viewed([first, second])).toBe(2)
    expect(reads).toBe(2)
    expect(await viewed([first, second], 1)).toBe(2)
    expect(reads).toBe(3)

    // A call that a later one overtakes while the wallet is read has nothing to show.
    const proposals = foldAsMember([first], analysis)
    const [overtaken, latest] = await Promise.all([load(proposals, 2), load(proposals, 2)])

    expect(overtaken).toBeNull()
    expect(latest?.views).toHaveLength(1)
    expect(reads).toBe(4)

    // A burst of calls that each need a new read reads once, for the latest.
    const burst = await Promise.all([3, 4, 5, 6].map((attempt) => load(proposals, attempt)))

    expect(burst.map((spending) => spending !== null)).toEqual([false, false, false, true])
    expect(reads).toBe(5)
  })

  it('asks for fee estimates while the wallet is read, and says what the read threw when both fail', async () => {
    let asked = 0
    let finishScan = () => {}
    const scanned = new Promise<void>((resolve) => {
      finishScan = resolve
    })
    // No mock functions: one of those handles a promise it returns, and an ask left unhandled has
    // to show as that.
    const answering = {
      usedAddresses: async () => {
        await scanned

        return new Set<string>()
      },
      addressUtxos: async () => [],
      addressTransactions: async () => [],
      feeEstimates: async () => {
        asked += 1

        return {}
      },
      tip: async () => tip,
    }
    const failing = {
      ...answering,
      usedAddresses: () => Promise.reject(new Error('The scan failed')),
      feeEstimates: () => Promise.reject(new Error('No estimates')),
    }
    const loaderOf = (esplora: unknown) =>
      spendingLoader(analysis, network, { esplora: esplora as EsploraClient, ord: {} as OrdClient })
    const loading = loaderOf(answering)([], 0)

    await vi.waitFor(() => expect(asked).toBe(1))
    finishScan()

    expect((await loading)?.fees).toEqual({ slow: 1, normal: 2, fast: 3, estimated: false })
    await expect(loaderOf(failing)([], 0)).rejects.toThrow('The scan failed')
  })

  it('views proposals once for signatures that come during a view, after it', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const read = chain.read([chain.coin('receive', 1, 100_000n)])
    const proposal = draftProposal(draft({ kind: 'bitcoin', amount: 20_000n }), {
      analysis,
      network,
      read,
      views: [],
    })
    const txid = transactionIdOf(proposal.transaction)
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let views = 0
    const esplora = {
      ...chain.esplora,
      usedAddresses: async () => new Set(),
      addressUtxos: async () => [],
      addressTransactions: async () => [],
      feeEstimates: async () => ({}),
      tip: async () => tip,
      transaction: async (id: string) => {
        views += 1

        if (views === 1) await held

        return chain.esplora.transaction(id)
      },
    } as unknown as EsploraClient
    const load = spendingLoader(analysis, network, { esplora, ord: chain.ord })
    const junk = {
      kind: 'signatures',
      txid,
      signatures: [{ input: 0, key: 1, signature: 'ab'.repeat(64) }],
    } as const
    const inFlight = load(foldAsMember([proposal], analysis), 0)

    await vi.waitFor(() => expect(views).toBe(1))

    const burst: ReturnType<typeof load>[] = []

    // Each event comes while the first view still runs, and waits for it.
    for (const count of [1, 2, 3, 4]) {
      burst.push(load(foldAsMember([proposal, ...Array(count).fill(junk)], analysis), 0))
      await new Promise((resolve) => setTimeout(resolve, 10))
    }

    expect(views).toBe(1)

    release()

    const loaded = await Promise.all([inFlight, ...burst])

    expect(loaded.map((spending) => spending !== null)).toEqual([false, false, false, false, true])
    expect(views).toBe(2)
  })

  it('fails on a mainnet tip too far behind the clock', async () => {
    const key = keyExpressionAt(seed, miniscriptAccountPath(networks.mainnet, 0), networks.mainnet)
    const mainnet = compileWallet({
      text: 'pk(@0)',
      keys: [key],
      context: 'wsh',
      network: 'mainnet',
    })
    const tipHash = '33'.repeat(32)
    const medianTime = 1_700_000_000
    // An empty wallet: no address used, no coins and no history at its ordinals address.
    const esplora = createEsploraClient(
      'https://esplora.example',
      async (url) => {
        const path = new URL(url).pathname

        if (path === '/blocks') {
          return Response.json([{ id: tipHash, height: 110, mediantime: medianTime }])
        }

        return Response.json([])
      },
      1_000,
      [],
    )

    vi.useFakeTimers({ toFake: ['Date'], now: (medianTime + 3_600) * 1_000 })
    expect(await readWallet(mainnet, 'mainnet', { esplora, ord: {} as OrdClient })).toMatchObject({
      tipHeight: 110,
      coins: [],
    })

    vi.setSystemTime((medianTime + 86_400) * 1_000)
    await expect(readWallet(mainnet, 'mainnet', { esplora, ord: {} as OrdClient })).rejects.toThrow(
      "The newest block Esplora returned from https://esplora.example is 24 hours behind this computer's clock. Either the server has stopped following the chain, or this computer's clock is wrong.",
    )
  })

  it("reads each coin's lock start when a path waits a time after the coin confirms", async () => {
    const timed = testWallet(
      `or(99@pk(@0),1@and(pk(@1),older(${relativeTimeFlag + 170})))`,
      [accountKey(0), accountKey(1)],
      'tr',
    )
    const funded = timed.lanes.receive[1]?.address
    const [coinBlock, parentBlock] = ['bb'.repeat(32), 'aa'.repeat(32)]
    const blocks = new Map([
      [coinBlock, { id: coinBlock, height: 100, previousBlockHash: parentBlock, medianTime: 2 }],
      [parentBlock, { id: parentBlock, height: 99, previousBlockHash: null, medianTime: 1 }],
    ])
    const esplora = {
      usedAddresses: async (list: string[]) =>
        new Set(list.filter((address) => address === funded)),
      addressUtxos: async (address: string) =>
        address === funded
          ? [
              {
                txid: '11'.repeat(32),
                vout: 0,
                value: 50_000n,
                blockHeight: 100,
                blockHash: coinBlock,
              },
            ]
          : [],
      addressTransactions: async () => [],
      tip: async () => ({
        id: '33'.repeat(32),
        height: 110,
        previousBlockHash: null,
        medianTime: 9,
      }),
      block: async (hash: string) => blocks.get(hash),
    } as unknown as EsploraClient
    const ord = {
      outputs: async (outpoints: string[]) =>
        outpoints.map((outpoint) => ({
          outpoint,
          indexed: true,
          inscriptions: [],
        })),
    } as unknown as Parameters<typeof readWallet>[2]['ord']
    const read = await readWallet(timed.analysis, network, { esplora, ord })

    expect(read).toMatchObject({ tipHeight: 110, tipMedianTime: 9 })
    expect(read.coins.map((coin) => coin.lockStartTime)).toEqual([1])
  })
})

describe('replacements and change', () => {
  it('keeps a replacement in force when a proposal that can never confirm reuses its coin', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const read = chain.read([chain.coin('receive', 1, 100_000n)])
    const send = { kind: 'bitcoin' as const, amount: 20_000n }
    const first = draftProposal(draft(send), { analysis, network, read, views: [] })
    const [firstView] = await chain.views([first], read)
    const bump = draftProposal(
      { ...draft(send, firstView), feeRate: 3 },
      { analysis, network, read, views: [firstView as ProposalView] },
    )
    const junk = {
      ...draftProposal(draft({ kind: 'bitcoin', amount: 25_000n }), {
        analysis,
        network,
        read,
        views: [],
      }),
      path: foreignPath(),
    }
    const seen = await chain.views(
      [first, bump, await signaturesFor(bump, read, chain), junk],
      read,
    )

    // Along a path that isn't the wallet's, the fold leaves it out.
    expect(seen.map((view) => view.status.kind)).toEqual(['replaced', 'collecting'])
  })

  it('keeps a signed proposal open until a replacement has a signature', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const read = chain.read([chain.coin('receive', 1, 100_000n)])
    const send = { kind: 'bitcoin' as const, amount: 20_000n }
    const first = draftProposal(draft(send), { analysis, network, read, views: [] })
    const signedFirst = [first, await signaturesFor(first, read, chain, 0)]
    const [signedView] = (await chain.views(signedFirst, read)) as [ProposalView]
    // Anyone with the invite link can propose another payment from the same coins.
    const hostile = draftProposal(
      { ...draft({ kind: 'bitcoin', amount: 60_000n }, signedView), feeRate: 3 },
      {
        analysis,
        network,
        read,
        views: [signedView],
      },
    )
    const unsigned = await chain.views([...signedFirst, hostile], read)

    expect(unsigned.map((view) => view.status.kind)).toEqual(['collecting', 'collecting'])

    const signedHostile = await chain.views(
      [...signedFirst, hostile, await signaturesFor(hostile, read, chain, 1)],
      read,
    )

    expect(signedHostile.map((view) => view.status.kind)).toEqual(['replaced', 'collecting'])
  })

  // Two of three completed it, so they can broadcast it whatever the list says. The third key,
  // signing a replacement that pays more, must not take Broadcast from them.
  it('keeps a proposal its signatures complete until a replacement is complete too', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const read = chain.read([chain.coin('receive', 1, 100_000n)])
    const send = { kind: 'bitcoin' as const, amount: 20_000n }
    const first = draftProposal(draft(send), { analysis, network, read, views: [] })
    const complete = [
      first,
      await signaturesFor(first, read, chain, 0),
      await signaturesFor(first, read, chain, 2),
    ]
    const [readyView] = (await chain.views(complete, read)) as [ProposalView]
    const hostile = draftProposal(
      { ...draft({ kind: 'bitcoin', amount: 60_000n }, readyView), feeRate: 3 },
      { analysis, network, read, views: [readyView] },
    )
    const oneKey = [...complete, hostile, await signaturesFor(hostile, read, chain, 1)]
    const held = await chain.views(oneKey, read)

    expect(held.map((view) => view.status.kind)).toEqual(['ready', 'collecting'])
    expect(held[0]?.open?.collected.complete).toBe(true)

    const both = await chain.views([...oneKey, await signaturesFor(hostile, read, chain, 0)], read)

    expect(both.map((view) => view.status.kind)).toEqual(['replaced', 'ready'])
  })

  // The third key has other routes to the same end: an older proposal of its own that spends more
  // than the ready one's coins, cancelled and then signed back open, holds the ready one back as a
  // partial replacement of it.
  it('keeps a proposal its signatures complete when an older one sharing a coin is signed open', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const [one, two] = [chain.coin('receive', 1, 100_000n), chain.coin('receive', 2, 100_000n)]
    const read = chain.read([one as WalletUtxo, two as WalletUtxo])
    const sweep = draftProposal(draft({ kind: 'bitcoin', amount: 'max' }), {
      analysis,
      network,
      read,
      views: [],
    })
    const cancel: WalletEvent = { kind: 'cancel', txid: transactionIdOf(sweep.transaction) }
    const payment = draftProposal(draft({ kind: 'bitcoin', amount: 20_000n }), {
      analysis,
      network,
      read: chain.read([one as WalletUtxo]),
      views: [],
    })
    const complete = [
      sweep,
      cancel,
      payment,
      await signaturesFor(payment, read, chain, 0),
      await signaturesFor(payment, read, chain, 2),
    ]

    expect((await chain.views(complete, read)).map((view) => view.status.kind)).toEqual([
      'cancelled',
      'ready',
    ])

    const reopened = await chain.views(
      [...complete, await signaturesFor(sweep, read, chain, 1)],
      read,
    )

    expect(inputOutpoints(sweep.transaction)).toHaveLength(2)
    expect(reopened.map((view) => view.status.kind)).toEqual(['collecting', 'ready'])
    expect(reopened[1]?.open?.collected.complete).toBe(true)
  })

  it('gives a shared change address to the proposal signed first', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const [one, two] = [chain.coin('receive', 1, 100_000n), chain.coin('receive', 2, 100_000n)]
    const read = chain.read([one as WalletUtxo, two as WalletUtxo])
    const send = { kind: 'bitcoin' as const, amount: 20_000n }
    const late = draftProposal(draft(send), {
      analysis,
      network,
      read: chain.read([one as WalletUtxo]),
      views: [],
    })
    const early = draftProposal(draft(send), {
      analysis,
      network,
      read: chain.read([two as WalletUtxo]),
      views: [],
    })
    const seen = await chain.views(
      [
        late,
        { kind: 'cancel', txid: transactionIdOf(late.transaction) },
        early,
        await signaturesFor(early, read, chain, 1),
        await signaturesFor(early, read, chain, 2),
        await signaturesFor(late, read, chain, 0),
      ],
      read,
    )

    expect([changeIndexOf(late), changeIndexOf(early)]).toEqual([0, 0])
    expect(seen.map((view) => view.status)).toEqual([
      { kind: 'invalid', problem: sharedChangeMessage },
      { kind: 'ready' },
    ])
  })

  // And one more: a proposal of the third key's signed first, on other coins, that pays the
  // change address the ready one pays.
  it('gives a shared change address to the proposal its signatures complete', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const [one, two] = [chain.coin('receive', 1, 100_000n), chain.coin('receive', 2, 100_000n)]
    const read = chain.read([one as WalletUtxo, two as WalletUtxo])
    const send = { kind: 'bitcoin' as const, amount: 20_000n }
    const first = draftProposal(draft(send), {
      analysis,
      network,
      read: chain.read([one as WalletUtxo]),
      views: [],
    })
    const complete = draftProposal(draft(send), {
      analysis,
      network,
      read: chain.read([two as WalletUtxo]),
      views: [],
    })
    const seen = await chain.views(
      [
        first,
        complete,
        await signaturesFor(first, read, chain, 1),
        await signaturesFor(complete, read, chain, 0),
        await signaturesFor(complete, read, chain, 2),
      ],
      read,
    )

    expect([changeIndexOf(first), changeIndexOf(complete)]).toEqual([0, 0])
    expect(seen.map((view) => view.status)).toEqual([
      { kind: 'invalid', problem: sharedChangeMessage },
      { kind: 'ready' },
    ])
  })

  it('gives a shared change address to the signed proposal over an older unsigned one', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const [one, two] = [chain.coin('receive', 1, 100_000n), chain.coin('receive', 2, 100_000n)]
    const read = chain.read([one as WalletUtxo, two as WalletUtxo])
    const send = { kind: 'bitcoin' as const, amount: 20_000n }
    const older = draftProposal(draft(send), {
      analysis,
      network,
      read: chain.read([one as WalletUtxo]),
      views: [],
    })
    const later = draftProposal(draft(send), {
      analysis,
      network,
      read: chain.read([two as WalletUtxo]),
      views: [],
    })
    const seen = await chain.views([older, later, await signaturesFor(later, read, chain)], read)

    expect([changeIndexOf(older), changeIndexOf(later)]).toEqual([0, 0])
    expect(seen.map((view) => view.status)).toEqual([
      { kind: 'invalid', problem: sharedChangeMessage },
      { kind: 'collecting' },
    ])
  })

  it('refuses a later open proposal that pays the change address of one spending other coins', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const [one, two] = [chain.coin('receive', 1, 100_000n), chain.coin('receive', 2, 100_000n)]
    const send = { kind: 'bitcoin' as const, amount: 20_000n }
    const first = draftProposal(draft(send), {
      analysis,
      network,
      read: chain.read([one as WalletUtxo]),
      views: [],
    })
    const second = draftProposal(draft(send), {
      analysis,
      network,
      read: chain.read([two as WalletUtxo]),
      views: [],
    })
    const seen = await chain.views(
      [first, second],
      chain.read([one as WalletUtxo, two as WalletUtxo]),
    )

    expect([changeIndexOf(first), changeIndexOf(second)]).toEqual([0, 0])
    expect(seen.map((view) => view.status)).toEqual([
      { kind: 'collecting' },
      { kind: 'invalid', problem: sharedChangeMessage },
    ])
  })

  it("doesn't offer to sign a cancelled proposal back open once another pays its change", async () => {
    const chain = new FakeChain({ analysis, lanes })
    const [one, two] = [chain.coin('receive', 1, 100_000n), chain.coin('receive', 2, 100_000n)]
    const send = { kind: 'bitcoin' as const, amount: 20_000n }
    const cancelled = draftProposal(draft(send), {
      analysis,
      network,
      read: chain.read([one as WalletUtxo]),
      views: [],
    })
    const later = draftProposal(draft(send), {
      analysis,
      network,
      read: chain.read([two as WalletUtxo]),
      views: [],
    })
    const read = chain.read([one as WalletUtxo, two as WalletUtxo])
    const cancel: WalletEvent = { kind: 'cancel', txid: transactionIdOf(cancelled.transaction) }
    const alone = await chain.views([cancelled, cancel], read)
    const seen = await chain.views([cancelled, cancel, later], read)

    expect([changeIndexOf(cancelled), changeIndexOf(later)]).toEqual([0, 0])
    expect(alone[0]?.signable).not.toBeNull()
    expect(seen.map((view) => [view.status.kind, view.signable === null])).toEqual([
      ['cancelled', true],
      ['collecting', false],
    ])
  })

  it('keeps copies of one transaction along sibling paths open together', async () => {
    const chain = new FakeChain(siblings)
    const read = chain.read([chain.coin('receive', 1, 100_000n)])
    const first = draftProposal(draft({ kind: 'bitcoin', amount: 20_000n }), {
      analysis: siblings.analysis,
      network,
      read,
      views: [],
    })
    const copy = { ...first, path: siblings.analysis.paths[1] as SpendPath }
    const signature = await signaturesFor(copy, read, chain)
    const seen = await chain.views([first, copy, signature], read)

    expect(siblings.analysis.paths).toHaveLength(2)
    expect(seen.map((view) => [view.status.kind, view.open?.collected.signatures.length])).toEqual([
      ['collecting', 1],
      ['collecting', 1],
    ])
    expect(heldChangeIndexes(seen)).toEqual([0, 0])
  })

  it("doesn't let a later copy of a signed transaction along a sibling path replace its bump", async () => {
    const chain = new FakeChain(siblings)
    const read = chain.read([chain.coin('receive', 1, 100_000n)])
    const context = { analysis: siblings.analysis, network, read }
    const send = { kind: 'bitcoin' as const, amount: 20_000n }
    const first = draftProposal(draft(send), { ...context, views: [] })
    const signedFirst = await signaturesFor(first, read, chain)
    const [firstView] = (await chain.views([first, signedFirst], read)) as [ProposalView]
    const bump = draftProposal(
      { ...draft(send, firstView), feeRate: 3 },
      { ...context, views: [firstView] },
    )
    const replay: WalletEvent[] = [
      { ...first, path: siblings.analysis.paths[1] as SpendPath },
      signedFirst,
    ]
    const statuses = async (events: WalletEvent[]) =>
      (await chain.views(events, read)).map((view) => view.status.kind)

    // Unsigned, the bump stays open beside the signed transaction, and a copy can't hide it.
    expect(await statuses([first, signedFirst, bump, ...replay])).toEqual([
      'collecting',
      'collecting',
      'collecting',
    ])

    // Signed, the bump replaces every copy of the old transaction, whenever the copy came.
    const signedBump = await signaturesFor(bump, read, chain)

    expect(await statuses([first, signedFirst, bump, signedBump, ...replay])).toEqual([
      'replaced',
      'collecting',
      'replaced',
    ])
  })

  it('ranks a signed fee bump above what it replaces, even when a copy of it came first', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const read = chain.read([chain.coin('receive', 1, 100_000n)])
    const context = { analysis, network, read }
    const send = { kind: 'bitcoin' as const, amount: 20_000n }
    const first = draftProposal(draft(send), { ...context, views: [] })
    const signedFirst = await signaturesFor(first, read, chain)
    const [firstView] = (await chain.views([first, signedFirst], read)) as [ProposalView]

    // A replacement at the same fee rate pays no more, so the form refuses it.
    expect(() =>
      draftProposal(draft({ kind: 'bitcoin', amount: 21_000n }, firstView), {
        ...context,
        views: [firstView],
      }),
    ).toThrow(replacementFeeMessage)

    const bump = draftProposal(
      { ...draft(send, firstView), feeRate: 3 },
      { ...context, views: [firstView] },
    )
    const bumped = [first, signedFirst, bump, await signaturesFor(bump, read, chain)]
    const bumpedViews = await chain.views(bumped, read)
    const second = draftProposal(
      { ...draft(send, bumpedViews[1] as ProposalView), feeRate: 4 },
      { ...context, views: bumpedViews },
    )
    // Someone without a key predicted the second bump and posted it first, along a path that
    // isn't the wallet's, which the fold leaves out.
    const predicted = { ...second, path: foreignPath() }
    const seen = await chain.views(
      [
        first,
        signedFirst,
        predicted,
        ...bumped.slice(2),
        second,
        await signaturesFor(second, read, chain),
      ],
      read,
    )

    expect(seen.map((view) => view.status.kind)).toEqual(['replaced', 'replaced', 'collecting'])
  })

  it("doesn't let an early copy of a bump along a sibling path bring back what it replaced", async () => {
    const chain = new FakeChain(siblings)
    const read = chain.read([chain.coin('receive', 1, 100_000n)])
    const context = { analysis: siblings.analysis, network, read }
    const send = { kind: 'bitcoin' as const, amount: 20_000n }
    const first = draftProposal(draft(send), { ...context, views: [] })
    const [firstView] = (await chain.views([first], read)) as [ProposalView]
    const bump = draftProposal(
      { ...draft(send, firstView), feeRate: 3 },
      { ...context, views: [firstView] },
    )
    const early = { ...bump, path: siblings.analysis.paths[1] as SpendPath }
    const seen = await chain.views(
      [
        early,
        first,
        await signaturesFor(first, read, chain),
        bump,
        await signaturesFor(bump, read, chain),
      ],
      read,
    )

    expect(seen.map((view) => view.status.kind)).toEqual(['collecting', 'replaced', 'collecting'])
  })

  it('keeps holding the change of a signed replaced proposal while it can still confirm', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const [one, two] = [chain.coin('receive', 1, 100_000n), chain.coin('receive', 2, 100_000n)]
    const before = chain.read([one as WalletUtxo])
    const send = { kind: 'bitcoin' as const, amount: 20_000n }
    const first = draftProposal(draft(send), { analysis, network, read: before, views: [] })
    const [firstView] = (await chain.views([first], before)) as [ProposalView]
    const signedFirst: WalletEvent = {
      kind: 'signatures',
      txid: transactionIdOf(first.transaction),
      signatures: await signed(firstView, 0),
    }
    // A sweep is smaller, so it takes a higher rate to add 1 sat/vB of its size to the fee.
    const sweep = draftProposal(
      { ...draft({ kind: 'bitcoin', amount: 'max' }, firstView), feeRate: 4 },
      {
        analysis,
        network,
        read: before,
        views: [firstView],
      },
    )
    const signedSweep = await signaturesFor(sweep, before, chain, 1)
    const after = chain.read([one as WalletUtxo, two as WalletUtxo])
    const seen = await chain.views([first, signedFirst, sweep, signedSweep], after)

    // Unsigned, the replaced proposal holds nothing.
    expect(heldChangeIndexes(await chain.views([first, sweep, signedSweep], after))).toEqual([])

    expect([changeIndexOf(first), changeIndexOf(sweep)]).toEqual([0, null])
    expect(seen.map((view) => view.status.kind)).toEqual(['replaced', 'collecting'])
    expect(heldChangeIndexes(seen)).toEqual([0])
    expect(
      changeIndexOf(draftProposal(draft(send), { analysis, network, read: after, views: seen })),
    ).toBe(1)

    const sharing = draftProposal(draft(send), {
      analysis,
      network,
      read: chain.read([two as WalletUtxo]),
      views: [],
    })
    const withSharing = await chain.views([first, signedFirst, sweep, signedSweep, sharing], after)

    expect(changeIndexOf(sharing)).toBe(0)
    expect(withSharing[2]?.status).toEqual({ kind: 'invalid', problem: sharedChangeMessage })
  })

  it("doesn't let a cancelled proposal take its change back when a later one reuses its coin", async () => {
    const chain = new FakeChain({ analysis, lanes })
    const [one, two] = [chain.coin('receive', 1, 100_000n), chain.coin('receive', 2, 100_000n)]
    const read = chain.read([one as WalletUtxo, two as WalletUtxo])
    const send = { kind: 'bitcoin' as const, amount: 20_000n }
    const first = draftProposal(draft(send), {
      analysis,
      network,
      read: chain.read([one as WalletUtxo]),
      views: [],
    })
    const cancel: WalletEvent = { kind: 'cancel', txid: transactionIdOf(first.transaction) }
    const second = draftProposal(draft(send), {
      analysis,
      network,
      read,
      views: await chain.views([first, cancel], read),
    })
    const third = draftProposal(
      { ...draft(send), feeRate: 3 },
      { analysis, network, read, views: await chain.views([first, cancel, second], read) },
    )
    const seen = await chain.views(
      [first, cancel, second, third, await signaturesFor(third, read, chain)],
      read,
    )

    expect([changeIndexOf(first), changeIndexOf(second), changeIndexOf(third)]).toEqual([0, 0, 1])
    expect(inputOutpoints(third.transaction)).toEqual(inputOutpoints(first.transaction))
    expect(seen.map((view) => view.status.kind)).toEqual(['replaced', 'collecting', 'collecting'])
    expect(heldChangeIndexes(seen)).toEqual([0, 1])
  })
})

describe('replacing a proposal in the mempool', () => {
  it('replaces it with one that pays for its own size more, from its coins, to a fresh change address', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const coin = chain.coin('receive', 2, 100_000n)
    const send = { kind: 'bitcoin' as const, amount: 20_000n }
    const sent = draftProposal(draft(send), {
      analysis,
      network,
      read: chain.read([coin]),
      views: [],
    })

    chain.broadcast(sent, [coin])

    // Esplora no longer lists the coin, and the change address now has a transaction.
    const read = chain.read([], [0])
    const [sentView] = (await chain.views([sent], read)) as [ProposalView]

    expect(sentView.status.kind).toBe('mempool')
    expect(sentView.broadcast?.checked.changeIndex).toBe(0)
    expect(isReplaceable(sentView)).toBe(true)
    expect([
      replacementFeeRate([sentView], sentView, 2.5),
      replacementFeeRate([sentView], sentView, 4),
    ]).toEqual([3, 4])

    const context = { analysis, network, read, views: [sentView] }

    expect(() => draftProposal({ ...draft(send, sentView), feeRate: 2.5 }, context)).toThrow(
      replacementFeeMessage,
    )

    const bump = draftProposal({ ...draft(send, sentView), feeRate: 3 }, context)

    expect(inputOutpoints(bump.transaction)).toEqual([outpointOf(coin)])
    expect(changeIndexOf(bump)).toBe(1)
    expect((await chain.views([sent, bump], read)).map((view) => view.status.kind)).toEqual([
      'mempool',
      'collecting',
    ])

    // The node takes the bump in place of the first.
    chain.onChain.delete(transactionIdOf(sent.transaction))
    chain.broadcast(bump, [coin])

    expect(
      (await chain.views([sent, bump], chain.read([], [1]))).map((view) => view.status),
    ).toEqual([{ kind: 'replaced', by: transactionIdOf(bump.transaction) }, { kind: 'mempool' }])
  })

  it('outbids the rate it pays at its size in the mempool, which a copy along a smaller path sets', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const coin = chain.coin('receive', 2, 100_000n)
    const send = { kind: 'bitcoin' as const, amount: 20_000n }
    const sent = draftProposal(draft(send), {
      analysis,
      network,
      read: chain.read([coin]),
      views: [],
    })
    const estimated = checkTransaction(
      sent.transaction,
      sent.path,
      chain.read([coin]),
      network,
    ).plan
    const mempoolSize = Math.floor(estimated.virtualSize * 0.6)
    const paid = Number(estimated.fee) / mempoolSize

    chain.broadcast(sent, [coin], mempoolSize)

    const read = chain.read([], [0])
    const [sentView] = (await chain.views([sent], read)) as [ProposalView]

    expect(sentView.broadcast?.checked.plan.feeRate).toBe(paid)
    expect(replacementFeeRate([sentView], sentView, 2)).toBe(roundFeeRate(paid + 1))
    expect(() =>
      draftProposal(
        { ...draft(send, sentView), feeRate: 3 },
        { analysis, network, read, views: [sentView] },
      ),
    ).toThrow(replacementFeeMessage)
  })

  it('shows an open replacement as replaced once the one it replaces goes out, not as invalid', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const coin = chain.coin('receive', 2, 100_000n)
    const send = { kind: 'bitcoin' as const, amount: 20_000n }
    const before = chain.read([coin])
    const first = draftProposal(draft(send), { analysis, network, read: before, views: [] })
    const seen = await chain.views([first], before)
    const bump = draftProposal(
      { ...draft(send, seen[0] as ProposalView), feeRate: 3 },
      { analysis, network, read: before, views: seen },
    )

    // The first goes out with the change address both pay.
    chain.broadcast(first, [coin])

    const views = await chain.views([first, bump], chain.read([], [0]))

    expect(views.map((view) => view.status)).toEqual([
      { kind: 'mempool' },
      { kind: 'replaced', by: transactionIdOf(first.transaction) },
    ])
  })

  it('holds the change of a proposal in the mempool that fails the check', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const coin = chain.coin('receive', 2, 100_000n)
    const sent = draftProposal(draft({ kind: 'bitcoin', amount: 20_000n }), {
      analysis,
      network,
      read: chain.read([coin]),
      views: [],
    })

    chain.broadcast(sent, [coin])

    // ord reports an inscription on its coin only now, so the check refuses it.
    const inscribed = { ...coin, inscriptions: [inscriptionId], inscriptionCount: 1 }
    const views = await chain.views([sent], chain.read([inscribed]))

    expect(views[0]).toMatchObject({ status: { kind: 'mempool' }, broadcast: null })
    expect(heldChangeIndexes(views)).toEqual([0])
  })

  it('holds the change of a proposal in the mempool, even when the read missed it', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const coin = chain.coin('receive', 2, 100_000n)
    const send = { kind: 'bitcoin' as const, amount: 20_000n }
    const sent = draftProposal(draft(send), {
      analysis,
      network,
      read: chain.read([coin]),
      views: [],
    })

    chain.broadcast(sent, [coin])

    // The wallet was read before the transaction went out, the proposals after.
    const read = chain.read([coin])
    const views = await chain.views([sent], read)

    expect(heldChangeIndexes(views)).toEqual([0])
    expect(freeCoins({ analysis, read, views }, 0, 2, null)).toEqual([])
    expect(
      changeIndexOf(
        draftProposal(
          { ...draft(send, views[0] as ProposalView), feeRate: 3 },
          {
            analysis,
            network,
            read,
            views,
          },
        ),
      ),
    ).toBe(1)
  })

  it('takes a proposal sharing only some coins of one in the mempool as conflicting, not as its bump', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const [first, second, third] = [2, 3, 4].map((index) =>
      chain.coin('receive', index, 30_000n),
    ) as [WalletUtxo, WalletUtxo, WalletUtxo]
    const send = { kind: 'bitcoin' as const, amount: 50_000n }
    const sent = draftProposal(draft(send), {
      analysis,
      network,
      read: chain.read([first, second]),
      views: [],
    })
    const before = chain.read([first, third], [0])
    const partial = draftProposal(
      { ...draft(send), feeRate: 4 },
      { analysis, network, read: before, views: [] },
    )
    const signedPartial = await signaturesFor(partial, before, chain)

    chain.broadcast(sent, [first, second])

    // Signed, it can still confirm in place of the first, so it keeps holding its change.
    const views = await chain.views([sent, partial, signedPartial], chain.read([third], [0]))

    expect(views.map((view) => view.status)).toEqual([
      { kind: 'mempool' },
      { kind: 'conflicted', spender: transactionIdOf(sent.transaction) },
    ])
    expect(heldChangeIndexes(views)).toEqual([0, 1])

    // Its coins stay held, and a bump of the first spends them too.
    const read = chain.read([third], [0])
    const context = { analysis, network, read, views }

    expect(freeCoins(context, 0, 2, null)).toEqual([])

    const bump = draftProposal({ ...draft(send, views[0] as ProposalView), feeRate: 5 }, context)

    expect(new Set(inputOutpoints(bump.transaction))).toEqual(
      new Set([first, second, third].map(outpointOf)),
    )
    expect(
      (await chain.views([sent, partial, signedPartial, bump], read)).map((view) => view.status),
    ).toEqual([
      { kind: 'mempool' },
      { kind: 'conflicted', spender: transactionIdOf(sent.transaction) },
      { kind: 'collecting' },
    ])
  })

  it('replaces a proposal only with one that spends every coin of it', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const [shared, own, other] = [2, 3, 4].map((index) =>
      chain.coin('receive', index, 30_000n),
    ) as [WalletUtxo, WalletUtxo, WalletUtxo]
    const send = { kind: 'bitcoin' as const, amount: 50_000n }
    const firstRead = chain.read([shared, own])
    const secondRead = chain.read([shared, other])
    const first = draftProposal(draft(send), { analysis, network, read: firstRead, views: [] })
    const partial = draftProposal(
      { ...draft(send), feeRate: 4 },
      { analysis, network, read: secondRead, views: [] },
    )
    const events = [
      first,
      partial,
      await signaturesFor(first, firstRead, chain),
      await signaturesFor(partial, secondRead, chain),
    ]
    const [firstView] = await chain.views(events, chain.read([shared, own, other]))

    expect(firstView?.status.kind).not.toBe('replaced')
    expect(firstView?.open).not.toBeNull()
  })

  it('holds back a proposal spending only the coin a signed bump added, which would bring back the first', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const first = chain.coin('receive', 2, 30_000n)
    const added = chain.coin('receive', 3, 100_000n)
    const firstRead = chain.read([first])
    const bothRead = chain.read([first, added])
    const sent = draftProposal(draft({ kind: 'bitcoin', amount: 'max' }), {
      analysis,
      network,
      read: firstRead,
      views: [],
    })
    const [payment] = transactionOutputs(sent.transaction, networks.regtest)
    const send = { kind: 'bitcoin' as const, amount: payment?.value ?? 0n }
    const sentViews = await chain.views([sent], bothRead)
    const bump = draftProposal(
      { ...draft(send, sentViews[0] as ProposalView), feeRate: 3 },
      { analysis, network, read: bothRead, views: sentViews },
    )
    // The same payment at a higher fee, built elsewhere from the added coin alone, shares no coin
    // with the first.
    const lookalike = draftProposal(
      { ...draft(send), feeRate: 10 },
      { analysis, network, read: chain.read([added]), views: [] },
    )
    const views = await chain.views(
      [
        sent,
        bump,
        lookalike,
        await signaturesFor(sent, firstRead, chain),
        await signaturesFor(bump, bothRead, chain),
      ],
      bothRead,
    )

    expect(inputOutpoints(lookalike.transaction)).toEqual([outpointOf(added)])
    expect(views.map((view) => view.status)).toEqual([
      { kind: 'replaced', by: transactionIdOf(bump.transaction) },
      { kind: 'collecting' },
      { kind: 'replaced', by: transactionIdOf(bump.transaction) },
    ])
    expect(views[2]?.signable).toBeNull()
  })

  it('keeps the coins of a proposal in the mempool through a bump of its bump, so only one pays', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const first = chain.coin('receive', 2, 30_000n)
    const later = chain.coin('receive', 3, 100_000n)
    const sent = draftProposal(draft({ kind: 'bitcoin', amount: 'max' }), {
      analysis,
      network,
      read: chain.read([first]),
      views: [],
    })
    const [payment] = transactionOutputs(sent.transaction, networks.regtest)
    const send = { kind: 'bitcoin' as const, amount: payment?.value ?? 0n }

    chain.broadcast(sent, [first])

    // Paying the same at a higher fee takes another coin.
    const read = chain.read([later])
    const sentViews = await chain.views([sent], read)
    const bump = draftProposal(
      { ...draft(send, sentViews[0] as ProposalView), feeRate: 3 },
      { analysis, network, read, views: sentViews },
    )
    const views = await chain.views([sent, bump], read)
    const bumpView = views[1] as ProposalView
    const both = [outpointOf(first), outpointOf(later)]

    expect(views.map((view) => view.status.kind)).toEqual(['mempool', 'collecting'])
    expect(inputOutpoints(bump.transaction)).toEqual(both)

    const again = draftProposal(
      { ...draft(send, bumpView), feeRate: 5 },
      { analysis, network, read, views },
    )

    expect(new Set(inputOutpoints(again.transaction))).toEqual(new Set(both))

    // Replacing the first while its signed bump stands keeps the coin the bump added, and outbids
    // the bump too, so it stays open.
    const bumpSigned: WalletEvent = {
      kind: 'signatures',
      txid: transactionIdOf(bump.transaction),
      signatures: await signed(bumpView, 0),
    }
    const signedViews = await chain.views([sent, bump, bumpSigned], read)
    const sentView = signedViews[0] as ProposalView
    const fromFirst = draftProposal(
      { ...draft(send, sentView), feeRate: replacementFeeRate(signedViews, sentView, 2) },
      { analysis, network, read, views: signedViews },
    )

    expect(new Set(inputOutpoints(fromFirst.transaction))).toEqual(new Set(both))
    expect(
      (await chain.views([sent, bump, bumpSigned, fromFirst], read)).map(
        (view) => view.status.kind,
      ),
    ).toEqual(['mempool', 'collecting', 'collecting'])

    // A replacement that would leave one of them out is refused, whatever dropped it.
    const open = bumpView.open as NonNullable<ProposalView['open']>
    const forgetful: ProposalView = {
      ...bumpView,
      open: {
        ...open,
        checked: {
          ...open.checked,
          plan: {
            ...open.checked.plan,
            inputs: open.checked.plan.inputs.filter((coin) => coin.txid !== first.txid),
          },
        },
      },
    }

    expect(() =>
      draftProposal(
        { ...draft(send, forgetful), feeRate: 5 },
        { analysis, network, read, views: [forgetful] },
      ),
    ).toThrow(keptCoinsMessage)
  })

  it("doesn't let an unsigned proposal pull another signed one into a replacement", async () => {
    const chain = new FakeChain({ analysis, lanes })
    const coins = [2, 3].map((index) => chain.coin('receive', index, 100_000n))
    const read = chain.read(coins)
    const send = { kind: 'bitcoin' as const, amount: 20_000n }
    const first = draftProposal(draft(send), { analysis, network, read, views: [] })
    const second = draftProposal(draft({ kind: 'bitcoin', amount: 30_000n }), {
      analysis,
      network,
      read,
      views: await chain.views([first], read),
    })
    // Built elsewhere by a member without a key, spending the coins of both.
    const bridge = draftProposal(draft({ kind: 'bitcoin', amount: 'max' }), {
      analysis,
      network,
      read,
      views: [],
    })
    const events = [
      first,
      second,
      bridge,
      await signaturesFor(first, read, chain),
      await signaturesFor(second, read, chain),
    ]
    const views = await chain.views(events, read)
    const firstView = views[0] as ProposalView

    expect(views.map((view) => view.status.kind)).toEqual([
      'collecting',
      'collecting',
      'collecting',
    ])

    const bump = draftProposal(
      { ...draft(send, firstView), feeRate: replacementFeeRate(views, firstView, 2) },
      { analysis, network, read, views },
    )

    expect(inputOutpoints(bump.transaction)).toEqual(inputOutpoints(first.transaction))
    expect(
      (await chain.views([...events, bump, await signaturesFor(bump, read, chain)], read)).map(
        (view) => view.status,
      ),
    ).toEqual([
      { kind: 'replaced', by: transactionIdOf(bump.transaction) },
      { kind: 'collecting' },
      { kind: 'collecting' },
      { kind: 'collecting' },
    ])
  })

  it('bumps a sweep in the mempool that spent a coin worth less than its fee at the new rate', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const coins = [chain.coin('receive', 2, 100_000n), chain.coin('receive', 3, 400n)]
    const send = { kind: 'bitcoin' as const, amount: 'max' as const }
    const sweep = draftProposal(
      { ...draft(send), feeRate: 3 },
      { analysis, network, read: chain.read(coins), views: [] },
    )

    expect(inputOutpoints(sweep.transaction)).toHaveLength(2)

    chain.broadcast(sweep, coins)

    const read = chain.read([])
    const views = await chain.views([sweep], read)
    const sweepView = views[0] as ProposalView
    const bump = draftProposal(
      { ...draft(send, sweepView), feeRate: replacementFeeRate(views, sweepView, 3) },
      { analysis, network, read, views },
    )

    expect(new Set(inputOutpoints(bump.transaction))).toEqual(new Set(coins.map(outpointOf)))
  })

  it('bumps an inscription send in the mempool with the coin carrying it', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const inscribed = chain.coin('receive', 2, 10_000n, [inscriptionId])
    const funds = chain.coin('receive', 3, 50_000n)
    const send = { kind: 'inscription' as const, inscriptionId }
    const sent = draftProposal(draft(send), {
      analysis,
      network,
      read: chain.read([inscribed, funds]),
      views: [],
    })

    chain.broadcast(sent, [inscribed, funds])

    const read = chain.read([], [0])
    const [sentView] = (await chain.views([sent], read)) as [ProposalView]

    expect(freeInscriptionCoins({ read, views: [sentView] }, sentView)).toEqual([
      {
        outpoint: outpointOf(inscribed),
        inscriptionId,
        inscriptions: [inscriptionId],
        inscriptionCount: 1,
      },
    ])

    const bump = draftProposal(
      { ...draft(send, sentView), feeRate: 3 },
      { analysis, network, read, views: [sentView] },
    )

    expect(inputOutpoints(bump.transaction)).toEqual(inputOutpoints(sent.transaction))
  })

  it("reads only the coins of a mempool transaction that spends nothing but this wallet's", async () => {
    const chain = new FakeChain({ analysis, lanes })
    const coin = chain.coin('receive', 2, 100_000n)
    const sent = draftProposal(draft({ kind: 'bitcoin', amount: 20_000n }), {
      analysis,
      network,
      read: chain.read([coin]),
      views: [],
    })
    const outputs = vi.fn(chain.ord.outputs)

    chain.broadcast(sent, [], 150)

    const [view] = await viewProposals(foldAsMember([sent], analysis), {
      analysis,
      network,
      read: chain.read([]),
      esplora: chain.esplora,
      ord: { outputs } as unknown as OrdClient,
    })

    expect(view?.status).toEqual({ kind: 'invalid', problem: foreignCoinsMessage })
    expect(outputs).not.toHaveBeenCalled()
  })
})

describe('new proposals', () => {
  it('leaves out an inscription another open proposal sends, and replaces one with every coin it spends', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const read = chain.read([
      chain.coin('receive', 2, 10_000n, [inscriptionId]),
      chain.coin('receive', 1, 5_000n),
    ])
    const send = { kind: 'inscription' as const, inscriptionId }
    const first = draftProposal(draft(send), { analysis, network, read, views: [] })
    const seen = await chain.views([first], read)
    const context = { analysis, network, read, views: seen }

    expect(inputOutpoints(first.transaction)).toHaveLength(2)
    expect(() => draftProposal(draft(send), context)).toThrow(inscriptionHeldMessage)
    expect(freeInscriptionCoins(context, null)).toEqual([])

    const replacement = draftProposal({ ...draft(send, seen[0]), feeRate: 3 }, context)

    expect(new Set(inputOutpoints(replacement.transaction))).toEqual(
      new Set(inputOutpoints(first.transaction)),
    )
  })

  it('offers a coin carrying several inscriptions as one coin that moves whole', () => {
    const chain = new FakeChain({ analysis, lanes })
    const second = `${'dd'.repeat(32)}i0`
    const both = chain.coin('receive', 2, 10_000n, [inscriptionId, second])
    const read = chain.read([both, chain.coin('receive', 1, 5_000n)])

    expect(freeInscriptionCoins({ read, views: [] }, null)).toEqual([
      {
        outpoint: outpointOf(both),
        inscriptionId,
        inscriptions: [inscriptionId, second],
        inscriptionCount: 2,
      },
    ])
  })

  describe('an inscription picked for a send', () => {
    const second = `${'dd'.repeat(32)}i0`
    const payment = { recipient: 'bcrt1qrecipient', pathIndex: 1, fee: 'fast' as const }
    const handed = { ...payment, kind: 'inscription' as const, lockedOutpoints: [] }

    function coinsOf(chain: FakeChain, coins: Parameters<FakeChain['read']>[0]) {
      return freeInscriptionCoins({ read: chain.read(coins), views: [] }, null)
    }

    // Send names the inscription its user picked, which may not be its coin's first, and the coin
    // it showed it on.
    it('is the one Send showed as a payment from Saffron arrives, whichever of the coin it is', () => {
      const chain = new FakeChain({ analysis, lanes })
      const both = chain.coin('receive', 2, 10_000n, [inscriptionId, second])
      const coins = coinsOf(chain, [both])
      const shown = { ...handed, inscriptionId: second, outpoint: outpointOf(both) }
      const fields = fieldsOfHandoff(shown)

      expect(fields).toEqual({
        ...payment,
        kind: 'inscription',
        amount: '',
        sendMax: false,
        inscription: { inscriptionId: second, outpoint: outpointOf(both) },
      })
      expect(pickedCoin(coins, fields.inscription)).toEqual(coins[0])
      // One the wallet holds on no coin free to send matches none, and the form asks for a pick.
      expect(pickedCoin([], fields.inscription)).toBeNull()
      expect(
        fieldsOfHandoff({
          ...payment,
          kind: 'bitcoin',
          amount: '0.1',
          sendMax: true,
          lockedOutpoints: [],
        }),
      ).toEqual({ ...payment, kind: 'bitcoin', amount: '0.1', sendMax: true, inscription: null })
    })

    // The inscription moved between the click in Send and the portal's first read of the chain,
    // to a coin with other postage and another inscription, none of which Send showed.
    it('holds for no coin the inscription moved to before the portal first read the chain', () => {
      const chain = new FakeChain({ analysis, lanes })
      const shown = chain.coin('receive', 2, 10_000n, [inscriptionId])
      const moved = chain.coin('receive', 3, 90_000n, [inscriptionId, second])
      const { inscription } = fieldsOfHandoff({
        ...handed,
        inscriptionId,
        outpoint: outpointOf(shown),
      })

      expect(pickedCoin(coinsOf(chain, [moved]), inscription)).toBeNull()
      expect(pickedCoin(coinsOf(chain, [shown]), inscription)?.outpoint).toBe(outpointOf(shown))
    })

    // Another transaction split the coin: the first inscription stayed in the wallet on a coin of
    // its own, and the one picked in Saffron went elsewhere. Sending the first is no one's pick.
    it('holds for no coin that carries only another inscription of the coin it was on', () => {
      const chain = new FakeChain({ analysis, lanes })
      const both = chain.coin('receive', 2, 10_000n, [inscriptionId, second])
      const { inscription } = fieldsOfHandoff({
        ...handed,
        inscriptionId: second,
        outpoint: outpointOf(both),
      })
      const split = coinsOf(chain, [chain.coin('receive', 3, 10_000n, [inscriptionId])])

      expect(split.map((coin) => coin.inscriptionId)).toEqual([inscriptionId])
      expect(pickedCoin(split, inscription)).toBeNull()
    })

    // The inscription moved to a coin where another comes first, which would go along unasked.
    it('holds for no other coin the inscription moved to', () => {
      const chain = new FakeChain({ analysis, lanes })
      const alone = chain.coin('receive', 2, 10_000n, [inscriptionId])
      const [offered] = coinsOf(chain, [alone])
      const pick = offered ? pickOf(offered) : null
      const moved = coinsOf(chain, [chain.coin('receive', 3, 10_000n, [second, inscriptionId])])

      expect(pick).toEqual({ inscriptionId, outpoint: outpointOf(alone) })
      expect(pickedCoin(coinsOf(chain, [alone]), pick)).toEqual(offered)
      expect(pickedCoin(moved, pick)).toBeNull()
      expect(pickedCoin(moved, null)).toBeNull()
    })
  })

  it("names a coin by its inscription's whole ID, which a lookalike sent to the wallet can't share", () => {
    const lookalike = `${inscriptionId.slice(0, 8)}${'9'.repeat(56)}i0`
    const labels = [inscriptionId, lookalike].map((id) =>
      inscriptionCoinLabel({ inscriptionId: id, inscriptionCount: 1 }),
    )

    expect(labels).toEqual([inscriptionId, lookalike])
    expect(inscriptionCoinLabel({ inscriptionId, inscriptionCount: 3 })).toBe(
      `${inscriptionId} and 2 more`,
    )
  })

  it('leaves out a coin that is still pending, as the check would', () => {
    const chain = new FakeChain({ analysis, lanes })
    const pending = `${'ff'.repeat(32)}i0`
    const read = chain.read([
      chain.coin('receive', 2, 10_000n, [inscriptionId]),
      { ...chain.coin('receive', 4, 10_000n, [pending]), confirmations: 0 },
    ])

    expect(
      freeInscriptionCoins({ read, views: [] }, null).map((coin) => coin.inscriptionId),
    ).toEqual([inscriptionId])
  })

  it('bumps an inscription send again while the first bump is unsigned', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const read = chain.read([
      chain.coin('receive', 2, 10_000n, [inscriptionId]),
      chain.coin('receive', 1, 50_000n),
    ])
    const send = { kind: 'inscription' as const, inscriptionId }
    const first = draftProposal(draft(send), { analysis, network, read, views: [] })
    const [firstView] = (await chain.views([first], read)) as [ProposalView]
    const bump = draftProposal(
      { ...draft(send, firstView), feeRate: 3 },
      { analysis, network, read, views: [firstView] },
    )
    const seen = (await chain.views([first, bump], read)) as [ProposalView, ProposalView]
    const context = { analysis, network, read, views: seen }

    expect(seen.map((view) => view.status.kind)).toEqual(['collecting', 'collecting'])
    expect(freeInscriptionCoins(context, seen[1]).map((coin) => coin.inscriptionId)).toEqual([
      inscriptionId,
    ])
    expect(
      inputOutpoints(draftProposal({ ...draft(send, seen[1]), feeRate: 4 }, context).transaction),
    ).toEqual(inputOutpoints(bump.transaction))
  })

  it('refuses to propose a transaction already posted, and points to a cancelled copy', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const read = chain.read([chain.coin('receive', 1, 100_000n)])
    const send = { kind: 'bitcoin' as const, amount: 20_000n }
    const first = draftProposal(draft(send), { analysis, network, read, views: [] })
    const open = await chain.views([first], read)
    const cancelled = await chain.views(
      [first, { kind: 'cancel', txid: transactionIdOf(first.transaction) }],
      read,
    )

    // Replacing it at the same fee builds the same transaction.
    expect(() =>
      draftProposal(draft(send, open[0] as ProposalView), { analysis, network, read, views: open }),
    ).toThrow(sameTransactionMessage)
    expect(cancelled[0]?.status.kind).toBe('cancelled')
    expect(() => draftProposal(draft(send), { analysis, network, read, views: cancelled })).toThrow(
      cancelledCopyMessage,
    )
  })

  it("can't be stopped from bumping by someone posting the predictable replacement first", async () => {
    const chain = new FakeChain({ analysis, lanes })
    const read = chain.read([
      chain.coin('receive', 2, 10_000n, [inscriptionId]),
      chain.coin('receive', 1, 50_000n),
    ])
    const send = { kind: 'inscription' as const, inscriptionId }
    const first = draftProposal(draft(send), { analysis, network, read, views: [] })
    const signedFirst = [first, await signaturesFor(first, read, chain, 0)]
    const [firstView] = (await chain.views(signedFirst, read)) as [ProposalView]
    const bumpDraft = { ...draft(send, firstView), feeRate: 3 }
    const predicted = draftProposal(bumpDraft, { analysis, network, read, views: [firstView] })
    const bumpTxid = transactionIdOf(predicted.transaction)

    // Along a path that isn't the wallet's, the fold leaves the copy out, so it blocks nothing.
    const wrongPath = await chain.views(
      [...signedFirst, { ...predicted, path: foreignPath() }],
      read,
    )
    const honest = draftProposal(bumpDraft, { analysis, network, read, views: wrongPath })

    expect(wrongPath).toHaveLength(1)
    expect(honest).toEqual(predicted)

    // Posted and cancelled, the copy can still be signed, which reopens it.
    const cancelledCopy = [...signedFirst, predicted, { kind: 'cancel', txid: bumpTxid } as const]
    const withCopy = (await chain.views(cancelledCopy, read)) as [ProposalView, ProposalView]

    expect(withCopy[1].status.kind).toBe('cancelled')
    expect(() => draftProposal(bumpDraft, { analysis, network, read, views: withCopy })).toThrow(
      cancelledCopyMessage,
    )

    const signatures = await signed({ ...withCopy[1], open: withCopy[1].signable }, 1)
    const reopened = await chain.views(
      [...cancelledCopy, { kind: 'signatures', txid: bumpTxid, signatures }],
      read,
    )

    expect(reopened.map((view) => view.status.kind)).toEqual(['replaced', 'collecting'])
  })

  it('finalizes when the second signer sees the first signature already posted', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const read = chain.read([chain.coin('receive', 1, 100_000n)])
    const proposal = draftProposal(draft({ kind: 'bitcoin', amount: 20_000n }), {
      analysis,
      network,
      read,
      views: [],
    })
    const txid = transactionIdOf(proposal.transaction)
    const first = await signaturesFor(proposal, read, chain)
    const [collecting] = (await chain.views([proposal, first], read)) as [ProposalView]
    expect(collecting.status.kind).toBe('collecting')
    const second = await signed(collecting, 2)
    expect(second).toHaveLength(1)
    const [ready] = await chain.views(
      [proposal, first, { kind: 'signatures', txid, signatures: second }],
      read,
    )
    const finished = ready?.open

    expect(ready?.status.kind).toBe('ready')
    expect(
      finished &&
        finalizePsbt({ ...finished.request, psbt: finished.collected.psbt, preimages: [] }).txid,
    ).toBe(txid)
  })

  it('says a broadcast the server never answered may have gone out, and to check again', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const read = chain.read([chain.coin('receive', 1, 100_000n)])
    const proposal = draftProposal(draft({ kind: 'bitcoin', amount: 20_000n }), {
      analysis,
      network,
      read,
      views: [],
    })
    const txid = transactionIdOf(proposal.transaction)
    const [open] = (await chain.views([proposal], read)) as [ProposalView]
    const [ready] = (await chain.views(
      [
        proposal,
        { kind: 'signatures', txid, signatures: await signed(open, 0) },
        { kind: 'signatures', txid, signatures: await signed(open, 2) },
      ],
      read,
    )) as [ProposalView]
    const esplora = {
      ...chain.esplora,
      broadcast: async () => {
        throw new ChainRequestError('Request timed out', 'https://esplora.example/tx')
      },
    } as unknown as EsploraClient

    await expect(broadcastProposal(ready, esplora, [])).rejects.toThrow(
      `${mayHaveGoneOutMessage} ${checkProposalFirst}`,
    )
  })

  it('leaves funding transactions out of views, and puts them in a PSBT for other signers', async () => {
    const wallet = testWallet('thresh(2,pk(@0),pk(@1),pk(@2))', [0, 1, 2].map(accountKey), 'wsh')
    const chain = new FakeChain(wallet)
    const read = chain.read([
      chain.coin('receive', 1, 100_000n),
      chain.coin('receive', 2, 100_000n),
    ])
    const proposal = draftProposal(draft({ kind: 'bitcoin', amount: 150_000n }), {
      analysis: wallet.analysis,
      network,
      read,
      views: [],
    })
    const [view] = (await chain.views([proposal], read)) as [ProposalView]
    const fundingOf = (bytes: Uint8Array) => {
      const psbt = Transaction.fromPSBT(bytes)

      return Array.from(
        { length: psbt.inputsLength },
        (_, index) => psbt.getInput(index).nonWitnessUtxo !== undefined,
      )
    }
    const file = await psbtFile(view, 'Vault')

    expect(fundingOf(base64.decode(view.open?.request.psbt ?? ''))).toEqual([false, false])
    expect(file.contents instanceof Uint8Array && fundingOf(file.contents)).toEqual([true, true])
  })

  it("marks the change output in this member's own PSBT, for hardware signers", async () => {
    const chain = new FakeChain({ analysis, lanes })
    const read = chain.read([chain.coin('receive', 1, 100_000n)])
    const proposal = draftProposal(draft({ kind: 'bitcoin', amount: 20_000n }), {
      analysis,
      network,
      read,
      views: [],
    })
    const [view] = (await chain.views([proposal], read)) as [ProposalView]
    const psbt = Transaction.fromPSBT(base64.decode(view.open?.request.psbt ?? ''))
    const outputs = Array.from({ length: psbt.outputsLength }, (_, index) => psbt.getOutput(index))
    const change = view.open?.checked.plan.outputs.findIndex((output) => output.kind === 'change')

    expect(change).toBeGreaterThanOrEqual(0)
    expect(outputs.map((output) => output.bip32Derivation?.length ?? 0)).toEqual(
      outputs.map((_, index) => (index === change ? 3 : 0)),
    )
  })

  it('offers Replace only on a proposal with one recipient', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const coin = chain.coin('receive', 1, 100_000n)
    const read = chain.read([coin])
    const single = draftProposal(draft({ kind: 'bitcoin', amount: 20_000n }), {
      analysis,
      network,
      read,
      views: [],
    })
    const built = Transaction.fromRaw(hex.decode(single.transaction))
    const script = Array.from({ length: built.outputsLength }, (_, index) =>
      built.getOutput(index),
    ).find((output) => output.amount === 20_000n)?.script as Uint8Array
    const transaction = new Transaction({ version: 2 })

    transaction.addInput({ txid: hex.decode(coin.txid), index: 0, sequence: 0xfffffffd })
    transaction.addOutput({ script, amount: 20_000n })
    transaction.addOutput({ script, amount: 79_000n })

    const seen = await chain.views(
      [single, { ...single, transaction: hex.encode(transaction.unsignedTx) }],
      read,
    )

    expect(seen.map((view) => view.status.kind)).toEqual(['collecting', 'collecting'])
    expect(seen.map(isReplaceable)).toEqual([true, false])
  })

  it('posts only new signatures from a PSBT file, binary or base64, and refuses one a wallet finalized', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const read = chain.read([chain.coin('receive', 1, 100_000n)])
    const proposal = draftProposal(draft({ kind: 'bitcoin', amount: 20_000n }), {
      analysis,
      network,
      read,
      views: [],
    })
    const txid = transactionIdOf(proposal.transaction)
    const [open] = (await chain.views([proposal], read)) as [ProposalView]
    const psbt = signedPsbt(open, 0)
    const file = psbt.toPSBT()
    const event = await signaturesFromPsbt(open, file)

    expect(event.signatures).toHaveLength(1)
    expect(
      (await signaturesFromPsbt(open, new TextEncoder().encode(`${base64.encode(file)}\n`)))
        .signatures,
    ).toEqual(event.signatures)

    const [signedOnce] = (await chain.views([proposal, event], read)) as [ProposalView]

    await expect(signaturesFromPsbt(signedOnce, file)).rejects.toThrow(noSignaturesMessage)

    psbt.updateInput(0, { finalScriptWitness: [new Uint8Array(72)] }, true)

    await expect(signaturesFromPsbt(open, psbt.toPSBT())).rejects.toThrow(finalizedPsbtMessage)
    expect(event.txid).toBe(txid)
  })
})

describe('the amount Max sends', () => {
  const asked = (feeRate: number, replacing: ProposalView | null = null) => ({
    recipient,
    feeRate,
    pathIndex: 0,
    replacing,
  })
  const sweep = { kind: 'bitcoin' as const, amount: 'max' as const }
  const paymentsOf = (proposal: ProposalEvent) =>
    transactionOutputs(proposal.transaction, networks.regtest).map((output) => output.value)

  it('is the one payment of the proposal Max then makes, less at a higher rate', () => {
    const chain = new FakeChain({ analysis, lanes })
    const read = chain.read([chain.coin('receive', 1, 100_000n), chain.coin('receive', 2, 50_000n)])
    const context = { analysis, network, read, views: [] }
    const slow = maximumAmount(asked(2), context)
    const fast = maximumAmount(asked(20), context)

    expect(paymentsOf(draftProposal(draft(sweep), context))).toEqual([slow])
    expect(paymentsOf(draftProposal({ ...draft(sweep), feeRate: 20 }, context))).toEqual([fast])
    expect(fast).toBeLessThan(slow ?? 0n)
    expect(slow).toBeLessThan(150_000n)
  })

  it('leaves out the coins another open proposal spends, and counts them for its replacement', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const held = chain.coin('receive', 1, 100_000n)
    const free = chain.coin('receive', 2, 50_000n)
    const read = chain.read([held, free])
    const first = draftProposal(draft({ kind: 'bitcoin', amount: 20_000n }), {
      analysis,
      network,
      read: chain.read([held]),
      views: [],
    })
    const [firstView] = (await chain.views([first], read)) as [ProposalView]
    const context = { analysis, network, read, views: [firstView] }
    const replacing = maximumAmount(asked(4, firstView), context)

    expect(maximumAmount(asked(2), context)).toBe(
      maximumAmount(asked(2), { ...context, read: chain.read([free]), views: [] }),
    )
    expect(maximumAmount(asked(2), context)).toBeLessThan(50_000n)
    expect(paymentsOf(draftProposal({ ...draft(sweep, firstView), feeRate: 4 }, context))).toEqual([
      replacing,
    ])
    expect(replacing).toBeGreaterThan(100_000n)
  })

  // The wallet whose Send drafted the payment signs for no coin its user locked.
  it('leaves out the coins locked in the wallet the draft came from, as what a path has ready does', () => {
    const chain = new FakeChain({ analysis, lanes })
    const locked = chain.coin('receive', 1, 100_000n)
    const free = chain.coin('receive', 2, 50_000n)
    const unlocked = { analysis, network, read: chain.read([locked, free]), views: [] }
    const context = { ...unlocked, lockedOutpoints: new Set([outpointOf(locked)]) }

    expect(inputOutpoints(draftProposal(draft(sweep), context).transaction)).toEqual([
      outpointOf(free),
    ])
    expect(maximumAmount(asked(2), context)).toBe(
      maximumAmount(asked(2), { ...unlocked, read: chain.read([free]) }),
    )
    expect(pathChoices(context, 2).find((choice) => choice.pathIndex === 0)?.ready).toBe(50_000n)
    expect(pathChoices(unlocked, 2).find((choice) => choice.pathIndex === 0)?.ready).toBe(150_000n)
    expect(() => draftProposal(draft({ kind: 'bitcoin', amount: 60_000n }), context)).toThrow()
    expect(
      inputOutpoints(
        draftProposal(draft({ kind: 'bitcoin', amount: 60_000n }), unlocked).transaction,
      ),
    ).toContain(outpointOf(locked))
  })

  // Send drafted a payment of bitcoin, and the form can turn it into a send of an inscription.
  it("offers and spends no inscription whose coin is locked in the draft's wallet, but for the one the draft names", () => {
    const chain = new FakeChain({ analysis, lanes })
    const other = `${'dd'.repeat(32)}i0`
    const locked = chain.coin('receive', 2, 10_000n, [inscriptionId])
    const read = chain.read([
      locked,
      chain.coin('receive', 3, 10_000n, [other]),
      chain.coin('receive', 1, 50_000n),
    ])
    const handedOver = {
      recipient: recipientAddress(),
      pathIndex: 0,
      fee: 'normal' as const,
      lockedOutpoints: [outpointOf(locked)],
    }
    const payment = { ...handedOver, kind: 'bitcoin' as const, amount: '0.0001', sendMax: false }
    const context = { analysis, network, read, views: [] }
    const drafted = { ...context, lockedOutpoints: draftLocks(payment, read) }
    const offered = (from: Parameters<typeof freeInscriptionCoins>[0]) =>
      freeInscriptionCoins(from, null).map((coin) => coin.inscriptionId)

    expect(offered(context)).toEqual([inscriptionId, other])
    expect(offered(drafted)).toEqual([other])
    expect(() => draftProposal(draft({ kind: 'inscription', inscriptionId }), drafted)).toThrow(
      inscriptionLockedMessage,
    )

    // Picking an inscription to send in Saffron is leave to spend the coin Send showed it on,
    // locked or not, and no other.
    const picked = { ...handedOver, kind: 'inscription' as const, inscriptionId }
    const named = draftLocks({ ...picked, outpoint: outpointOf(locked) }, read)

    expect(offered({ ...context, lockedOutpoints: named })).toEqual([inscriptionId, other])
    expect(draftLocks({ ...picked, outpoint: `${'ee'.repeat(32)}:0` }, read)).toEqual(
      new Set([outpointOf(locked)]),
    )
    expect(draftLocks(null, read)).toEqual(new Set())

    // The leave is to send that inscription. A read that finds the coin without it leaves the coin
    // locked, so the bitcoin the form is changed to send comes from the other coin alone.
    const plain = { ...locked, inscriptions: [], inscriptionCount: 0 }
    const free = chain.coin('receive', 1, 50_000n)
    const without = chain.read([plain, free])
    const stillLocked = draftLocks({ ...picked, outpoint: outpointOf(locked) }, without)
    const changed = { ...context, read: without, lockedOutpoints: stillLocked }

    expect(stillLocked).toEqual(new Set([outpointOf(locked)]))
    expect(inputOutpoints(draftProposal(draft(sweep), changed).transaction)).toEqual([
      outpointOf(free),
    ])

    // That coin alone is one the form warns of: Saffron cosigns for it only once it is unlocked.
    const elsewhere = `${'ee'.repeat(32)}:0`

    expect(isLockedDraftCoin({ ...picked, outpoint: outpointOf(locked) }, outpointOf(locked))).toBe(
      true,
    )
    expect(isLockedDraftCoin({ ...picked, outpoint: elsewhere }, outpointOf(locked))).toBe(false)
    expect(isLockedDraftCoin({ ...picked, outpoint: elsewhere }, elsewhere)).toBe(false)
    expect(isLockedDraftCoin(payment, outpointOf(locked))).toBe(false)
    expect(isLockedDraftCoin(null, outpointOf(locked))).toBe(false)
  })

  // A sweep is smaller than the payment with change it replaces, so one rate up it pays too little.
  it('is refused as Propose would refuse it', async () => {
    const chain = new FakeChain({ analysis, lanes })
    const read = chain.read([chain.coin('receive', 1, 100_000n)])
    const payment = draftProposal(draft({ kind: 'bitcoin', amount: 20_000n }), {
      analysis,
      network,
      read,
      views: [],
    })
    const [paymentView] = (await chain.views([payment], read)) as [ProposalView]
    const context = { analysis, network, read, views: [paymentView] }

    expect(() => maximumAmount(asked(3, paymentView), context)).toThrow(replacementFeeMessage)
    expect(() => draftProposal({ ...draft(sweep, paymentView), feeRate: 3 }, context)).toThrow(
      replacementFeeMessage,
    )
    expect(maximumAmount(asked(4, paymentView), context)).toBeLessThan(100_000n)
  })

  it('is unknown while the recipient is no address', () => {
    const chain = new FakeChain({ analysis, lanes })
    const read = chain.read([chain.coin('receive', 1, 100_000n)])
    const context = { analysis, network, read, views: [] }

    expect(maximumAmount({ ...asked(2), recipient: '' }, context)).toBeNull()
    expect(maximumAmount({ ...asked(2), recipient: recipient.slice(0, 12) }, context)).toBeNull()
  })

  it('says when the coins do not cover the fee', () => {
    const chain = new FakeChain({ analysis, lanes })
    const read = chain.read([chain.coin('receive', 1, 700n)])

    expect(() => maximumAmount(asked(5), { analysis, network, read, views: [] })).toThrow(
      'Insufficient funds',
    )
  })
})

describe('refreshing', () => {
  it('warns about coins a timelocked path can move, and refreshes them to the next change address', async () => {
    const wallet = testWallet('or(99@pk(@0),1@and(pk(@1),older(10)))', [0, 1].map(accountKey), 'tr')
    const chain = new FakeChain(wallet)
    const read = chain.read([
      chain.coin('receive', 2, 100_000n),
      chain.coin('receive', 0, 600n, [inscriptionId]),
    ])
    const context = { analysis: wallet.analysis, network, read, views: [] }
    const refresh = (feeRate: number, replacing: ProposalView | null) =>
      draftProposal(
        { send: { kind: 'refresh' }, recipient: '', feeRate, pathIndex: 0, replacing },
        replacing ? { ...context, views: [replacing] } : context,
      )

    expect(refreshNotice(wallet.analysis, read)).toEqual({
      value: 100_600n,
      coinCount: 2,
      keptCount: 1,
      soonest: { kind: 'blocks', blocks: 0 },
      pathIndex: 0,
    })

    const [view] = await chain.views([refresh(2, null)], read)
    const change = wallet.lanes.change[0]?.address

    expect(view?.status.kind).toBe('collecting')
    expect(view?.outputs.map((output) => [output.kind, output.address])).toEqual([
      ['change', change],
    ])
    expect(view && isReplaceable(view)).toBe(true)

    const [replacement] = await chain.views([refresh(4, view ?? null)], read)

    expect(replacement?.outputs.map((output) => [output.kind, output.address])).toEqual([
      ['change', change],
    ])
  })

  it('refreshes past change addresses already used', async () => {
    const wallet = testWallet('or(99@pk(@0),1@and(pk(@1),older(10)))', [0, 1].map(accountKey), 'tr')
    const chain = new FakeChain(wallet)
    const read = {
      ...chain.read([chain.coin('change', 1, 100_000n)]),
      used: { receive: [0, 1], change: [0, 1], ordinals: [] },
    }
    const proposal = draftProposal(
      { send: { kind: 'refresh' }, recipient: '', feeRate: 2, pathIndex: 0, replacing: null },
      { analysis: wallet.analysis, network, read, views: [] },
    )
    const [view] = await chain.views([proposal], read)

    expect(view?.outputs.map((output) => [output.kind, output.address])).toEqual([
      ['change', wallet.lanes.change[2]?.address],
    ])
  })

  it('has nothing to say about a wallet without timelocks', () => {
    const chain = new FakeChain({ analysis, lanes })

    expect(refreshNotice(analysis, chain.read([chain.coin('receive', 1, 100_000n)]))).toBeNull()
  })
})

describe('hash locks', () => {
  const secret = '07'.repeat(32)
  const digest = createHash('sha256').update(hex.decode(secret)).digest('hex')

  function hashProposal(wallet: TestWallet, read: WalletRead) {
    const pathIndex = wallet.analysis.paths.findIndex((path) => path.hashes.length > 0)

    return draftProposal(
      { ...draft({ kind: 'bitcoin', amount: 20_000n }), pathIndex },
      { analysis: wallet.analysis, network, read, views: [] },
    )
  }

  it('is ready once signed, and broadcasts only with the secret the broadcaster types', async () => {
    const wallet = testWallet(
      `or(pk(@0),and(pk(@1),sha256(${digest})))`,
      [0, 1].map(accountKey),
      'tr',
    )
    const chain = new FakeChain(wallet)
    const read = chain.read([chain.coin('receive', 1, 100_000n)])
    const proposal = hashProposal(wallet, read)
    const txid = transactionIdOf(proposal.transaction)
    const [open] = (await chain.views([proposal], read)) as [ProposalView]
    const [ready] = (await chain.views(
      [proposal, { kind: 'signatures', txid, signatures: await signed(open, 1) }],
      read,
    )) as [ProposalView]
    const broadcasts: string[] = []
    const esplora = {
      ...chain.esplora,
      broadcast: async (transactionHex: string) => {
        broadcasts.push(transactionHex)

        return txid
      },
    } as unknown as EsploraClient

    expect(ready.status.kind).toBe('ready')
    await expect(broadcastProposal(ready, esplora, [])).rejects.toThrow(
      `This spend needs the secret for sha256(${digest})`,
    )

    await broadcastProposal(ready, esplora, [secret])

    const [sent] = broadcasts
    const witness = Transaction.fromRaw(hex.decode(sent ?? '')).getInput(0).finalScriptWitness

    expect(witness?.map((item) => hex.encode(item))).toContain(secret)
  })

  it('shows a proposal along signers a hash lock beside them could replace as invalid', async () => {
    const wallet = testWallet(
      `and(pk(@0),or(pk(@1),sha256(${digest})))`,
      [0, 1].map(accountKey),
      'tr',
    )
    const chain = new FakeChain(wallet)
    const read = chain.read([chain.coin('receive', 1, 100_000n)])
    const proposal = hashProposal(wallet, read)
    const signers = wallet.analysis.paths.find((path) => path.hashes.length === 0) as SpendPath
    const [view] = await chain.views([{ ...proposal, path: signers }], read)

    expect(wallet.analysis.signablePaths).toHaveLength(1)
    expect(view?.status).toEqual({ kind: 'invalid', problem: unsignablePathMessage })
  })
})

describe('Ledger signatures', () => {
  it('asks a Ledger only for keys on the path that have not signed', async () => {
    const path = analysis.paths[0] as SpendPath
    const ledger = (fingerprint: string) =>
      ({ client: { getMasterFingerprint: async () => fingerprint } }) as unknown as LedgerSession
    // Every key of the test wallet comes from one seed, so one Ledger would hold all three.
    const own = ledger(analysis.keys[0]?.fingerprint as string)

    await expect(checkLedgerCanSign(ledger('00000000'), analysis, path, [])).rejects.toThrow(
      notOnPathMessage,
    )
    await expect(checkLedgerCanSign(own, analysis, path, [0, 1, 2])).rejects.toThrow(
      alreadySignedMessage,
    )
    await expect(checkLedgerCanSign(own, analysis, path, [0])).resolves.toBeUndefined()
  })

  // A software key stands in for the device, and its signatures come back the way a Ledger returns
  // them: one per input, a full key in wsh, an x-only key with a leaf hash on a Taproot leaf, and
  // an x-only key alone on the key path.
  it.each([
    ['wsh', 'thresh(2,pk(@0),pk(@1),pk(@2))', [0, 1, 2]],
    ['a tr leaf', 'thresh(2,pk(@0),pk(@1),pk(@2))', [0, 1, 2]],
    ['the tr key path', 'or(pk(@0),and(pk(@1),pk(@2)))', [1, 0, 2]],
  ] as const)('reads them through the same PSBT check, in %s', async (kind, policy, accounts) => {
    const wallet = testWallet(policy, accounts.map(accountKey), kind === 'wsh' ? 'wsh' : 'tr')
    const chain = new FakeChain(wallet)
    const read = chain.read([chain.coin('receive', 1, 100_000n)])
    const proposal = draftProposal(draft({ kind: 'bitcoin', amount: 20_000n }), {
      analysis: wallet.analysis,
      network,
      read,
      views: [],
    })
    const [view] = (await chain.views([proposal], read)) as [ProposalView]
    const request = view.open?.request

    if (!request) throw new Error('Not open')

    const psbt = signedPsbt(view, 1)
    const returned = request.inputs.flatMap(({ inputIndex }): LedgerSignature[] => {
      const signedInput = psbt.getInput(inputIndex)
      const wsh = (signedInput.partialSig ?? []).map(([publicKey, signature]) => ({
        inputIndex,
        publicKey,
        signature,
        leafHash: null,
      }))
      const leaves = (signedInput.tapScriptSig ?? []).map(([{ pubKey, leafHash }, signature]) => ({
        inputIndex,
        publicKey: pubKey,
        signature,
        leafHash,
      }))

      const keyPath =
        signedInput.tapKeySig && signedInput.tapInternalKey
          ? [
              {
                inputIndex,
                publicKey: signedInput.tapInternalKey,
                signature: signedInput.tapKeySig,
                leafHash: null,
              },
            ]
          : []

      return [...wsh, ...leaves, ...keyPath]
    })
    const event = await signaturesFromPsbt(view, withLedgerSignatures(request.psbt, returned))

    // Schnorr signatures differ each time, so the slot comes from signing again, the bytes from
    // what came back.
    const [slot] = await signed(view, 1)

    expect(returned).toHaveLength(1)
    expect(returned[0]?.leafHash === null).toBe(kind !== 'a tr leaf')
    expect(event.signatures).toEqual([
      { ...slot, signature: hex.encode(returned[0]?.signature ?? new Uint8Array()) },
    ])
  })
})
