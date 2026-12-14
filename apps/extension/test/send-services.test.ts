import {
  changeWindowFullMessage,
  gapLimit,
  mayHaveGoneOutMessage,
  readPsbt,
  transactionIdOf,
} from '@saffron/core'
import { base64 } from '@scure/base'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import { scanMoreActiveAddresses } from '../src/background/services/address-scan'
import { lockedMeanwhileProblem, setOutpointLocked } from '../src/background/services/coin-control'
import { currentReceiveAddresses } from '../src/background/services/receive'
import {
  cancelSend,
  changeMovedMessage,
  checkActivityFirst,
  confirmSend,
  expiredMessage,
  type PendingPlan,
  planLifetimeMilliseconds,
  popupReview,
  prepareBitcoinSend,
  prepareInscriptionSend,
} from '../src/background/services/send'
import { unlock } from '../src/background/services/session'
import {
  esploraUnreachableMessage,
  ordUnreachableMessage,
  syncActiveWallet,
} from '../src/background/services/sync'
import {
  addMnemonicWallet,
  removeWallet,
  requireActiveWallet,
  selectWallet,
} from '../src/background/services/wallets'
import { updateAccountState } from '../src/background/state/state-store'
import { decodeBigintJson } from '../src/background/storage/bigint-json'
import { sessionKeys } from '../src/shared/storage-keys'
import { maximumSyncAgeMilliseconds } from '../src/shared/sync-age'
import { acceptedBroadcast, esploraUrl, externalAddress, type FakeChain } from './fake-chain'
import {
  activeAccountState,
  changeAddressOf,
  mnemonic,
  ordinalsAddress,
  paymentAddress,
  restartBrowser,
  restartServiceWorker,
  send,
  startWallet,
  vaultPassword,
} from './service-setup'

let chain: FakeChain

beforeEach(async () => {
  chain = await startWallet()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function broadcastCount() {
  return chain.requests.filter((url) => url.endsWith('/tx')).length
}

function tipRequests() {
  return chain.requests.filter((url) => url.endsWith('/blocks')).length
}

describe('change addresses', () => {
  it('reserves a change index only when a send broadcasts', async () => {
    chain.fund(await paymentAddress('receive', 0), 100_000n)

    const abandoned = await send('10000')

    await cancelSend()

    const sent = await send('10000')

    expect((await activeAccountState()).reservedChangeIndex).toBe(-1)
    expect(changeAddressOf(abandoned)).toBe(await paymentAddress('change', 0))
    expect(changeAddressOf(sent)).toBe(changeAddressOf(abandoned))

    await confirmSend(sent.planId)

    expect((await activeAccountState()).reservedChangeIndex).toBe(0)
  })

  it('takes the change address after the highest one used or reserved', async () => {
    chain.fund(await paymentAddress('receive', 0), 100_000n)
    chain.fund(await paymentAddress('receive', 1), 100_000n)
    chain.fund(await paymentAddress('change', 3), 1_000n)

    const first = await send('10000')

    await confirmSend(first.planId)

    expect(changeAddressOf(first)).toBe(await paymentAddress('change', 4))
    expect(changeAddressOf(await send('10000'))).toBe(await paymentAddress('change', 5))
  })

  it('keeps new change recoverable after finding spent history beyond the gap', async () => {
    chain.fund(await paymentAddress('receive', 0), 100_000n)
    const highIndex = gapLimit + 8
    chain.spend(chain.fund(await paymentAddress('change', highIndex), 1_000n))
    await syncActiveWallet()
    expect((await scanMoreActiveAddresses()).found.change).toEqual([highIndex])

    await restartBrowser()
    await unlock(vaultPassword)
    const preview = await send('10000')
    const change = await paymentAddress('change', 0)
    expect(changeAddressOf(preview)).toBe(change)
    const { txid } = await confirmSend(preview.planId)
    chain.applyBroadcast(txid)
    chain.mine()

    await removeWallet((await requireActiveWallet()).id)
    await addMnemonicWallet({ name: '', mnemonic, passphrase: '' })
    const restored = await syncActiveWallet()
    expect(restored.used.change).toEqual([0])
    expect(restored.utxos.map((coin) => coin.address)).toEqual([change])
  })

  it('refuses a review whose change address a sync found used since', async () => {
    chain.fund(await paymentAddress('receive', 0), 50_000n)

    const preview = await send('10000')

    chain.fund(await paymentAddress('change', 0), 1_000n)
    await syncActiveWallet()

    await expect(confirmSend(preview.planId)).rejects.toThrow(
      `${changeMovedMessage} ${popupReview.again}`,
    )
    await expect(confirmSend(preview.planId)).rejects.toThrow(expiredMessage)
    expect(broadcastCount()).toBe(0)
  })

  it('keeps its change reservation when a failed broadcast is retried', async () => {
    chain.fund(await paymentAddress('receive', 0), 50_000n)

    const preview = await send('10000')

    chain.replyToBroadcast(() => new Response('bad-txns', { status: 400 }))
    await expect(confirmSend(preview.planId)).rejects.toThrow('bad-txns')

    chain.replyToBroadcast(acceptedBroadcast)

    expect((await confirmSend(preview.planId)).txid).toMatch(/^[0-9a-f]{64}$/)
    expect((await activeAccountState()).reservedChangeIndex).toBe(0)
  })

  it('refuses a send whose change reservations alone would put past the gap', async () => {
    chain.fund(await paymentAddress('receive', 0), 100_000n)

    const wallet = await requireActiveWallet()

    await updateAccountState(wallet.id, 'regtest', (current) => ({
      ...current,
      reservedChangeIndex: gapLimit - 1,
    }))

    await expect(send('10000')).rejects.toThrow(changeWindowFullMessage)
  })
})

describe('preparing a review', () => {
  it('reuses a sync under fifteen seconds old, and syncs again after', async () => {
    chain.fund(await paymentAddress('receive', 0), 50_000n)
    vi.useFakeTimers({ toFake: ['Date'] })
    await syncActiveWallet()

    const before = tipRequests()

    await send('10000')

    expect(tipRequests()).toBe(before)

    vi.setSystemTime(Date.now() + maximumSyncAgeMilliseconds)
    await send('10000')

    expect(tipRequests()).toBe(before + 1)
  })

  it.each<[string, () => void, string]>([
    ['Esplora is unreachable', () => chain.setEsploraDown(true), esploraUnreachableMessage],
    ['ord is unreachable', () => chain.setOrdDown(true), ordUnreachableMessage],
  ])('refuses while %s', async (_name, breakServer, message) => {
    chain.fund(await paymentAddress('receive', 0), 50_000n)
    breakServer()

    await expect(send('10000')).rejects.toThrow(message)
  })
})

describe('confirming a review', () => {
  it('keeps the receiving wallet’s last address reserved if the payment drops before sync', async () => {
    const sender = await requireActiveWallet()
    const receiver = await addMnemonicWallet({ name: 'Savings', mnemonic, passphrase: 'savings' })
    const recipient = await paymentAddress('receive', gapLimit - 1)
    await selectWallet(sender.id)
    chain.fund(await paymentAddress('receive', 0), 100_000n)
    const review = await prepareBitcoinSend({
      recipient,
      amount: '10000',
      feeRate: 1,
      pathIndex: null,
      preimages: [],
      coins: null,
    })
    chain.replyToBroadcast((transactionHex) => {
      const txid = transactionIdOf(transactionHex)
      chain.applyBroadcast(txid)
      chain.drop(txid)
      throw new TypeError('Failed to fetch')
    })
    await expect(confirmSend(review.planId)).rejects.toThrow(mayHaveGoneOutMessage)

    await selectWallet(receiver.id)
    await syncActiveWallet()
    await restartBrowser()
    await unlock(vaultPassword)
    const receive = await currentReceiveAddresses()
    expect(receive?.payment).toBe(await paymentAddress('receive', gapLimit))
    expect(receive?.paymentAddresses.find(({ index }) => index === gapLimit - 1)).toMatchObject({
      address: recipient,
      used: false,
      unavailable: 'payout',
    })
  })

  it('drops a review when the user locks a coin after it', async () => {
    chain.fund(await paymentAddress('receive', 0), 50_000n)

    const preview = await send('10000')

    await setOutpointLocked(preview.inputs[0]?.outpoint ?? '', true)

    await expect(confirmSend(preview.planId)).rejects.toThrow(expiredMessage)
    expect(broadcastCount()).toBe(0)
  })

  it('refuses a review with a coin the user locked while it was being built', async () => {
    const coin = chain.fund(await paymentAddress('receive', 0), 50_000n)
    const previousTransaction = chain.hold(`${coin.split(':')[0]}/hex`)
    const preparing = send('10000')

    await previousTransaction.held
    await setOutpointLocked(coin, true)
    previousTransaction.release()

    const preview = await preparing

    expect(preview.inputs.map((input) => input.outpoint)).toEqual([coin])
    await expect(confirmSend(preview.planId)).rejects.toThrow(
      `${lockedMeanwhileProblem} ${popupReview.again}`,
    )
    expect(broadcastCount()).toBe(0)
    expect(await fakeBrowser.storage.session.get(sessionKeys.pendingPlan)).toEqual({})
  })

  it('broadcasts a review once', async () => {
    chain.fund(await paymentAddress('receive', 0), 50_000n)

    const preview = await send('10000')

    await confirmSend(preview.planId)

    await expect(confirmSend(preview.planId)).rejects.toThrow(expiredMessage)
    expect(broadcastCount()).toBe(1)
  })

  it('refuses a review older than ten minutes', async () => {
    chain.fund(await paymentAddress('receive', 0), 50_000n)
    vi.useFakeTimers({ toFake: ['Date'] })

    const preview = await send('10000')

    vi.setSystemTime(Date.now() + planLifetimeMilliseconds + 1)

    await expect(confirmSend(preview.planId)).rejects.toThrow(expiredMessage)
    expect(broadcastCount()).toBe(0)
  })

  it('refuses a review made for another wallet', async () => {
    chain.fund(await paymentAddress('receive', 0), 50_000n)

    const preview = await send('10000')

    await addMnemonicWallet({
      name: '',
      mnemonic: 'legal winner thank year wave sausage worth useful legal winner thank yellow',
      passphrase: '',
    })

    await expect(confirmSend(preview.planId)).rejects.toThrow('The active wallet changed')
    expect(broadcastCount()).toBe(0)
  })

  it('never picks a coin a broadcast spent before Esplora sees the spend', async () => {
    const spent = chain.fund(await paymentAddress('receive', 0), 50_000n)

    chain.fund(await paymentAddress('receive', 1), 40_000n)

    const first = await send('10000')

    await confirmSend(first.planId)

    expect(first.inputs.map((input) => input.outpoint)).toEqual([spent])
    expect((await send('max')).inputs.map((input) => input.outpoint)).not.toContain(spent)
  })

  it('sends an inscription whose coin the user locked before the review', async () => {
    const inscriptionId = `${'b'.repeat(64)}i0`
    const inscribed = chain.fund(await paymentAddress('receive', 0), 10_000n)

    chain.inscribe(inscribed, inscriptionId)
    chain.fund(await paymentAddress('receive', 1), 50_000n)
    await setOutpointLocked(inscribed, true)

    const preview = await prepareInscriptionSend({
      inscriptionId,
      recipient: externalAddress,
      feeRate: 1,
      pathIndex: null,
      preimages: [],
    })

    expect(preview.inputs[0]?.outpoint).toBe(inscribed)
    expect((await confirmSend(preview.planId)).txid).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('previous transactions', () => {
  it('keeps a shared funding transaction once and checks it after the worker restarts', async () => {
    const address = await paymentAddress('receive', 0)
    chain.payIn(
      Array.from({ length: 20 }, () => ({ address, value: 10_000n })),
      true,
    )
    const preview = await send('max')
    const key = sessionKeys.pendingPlan
    const encoded = (await fakeBrowser.storage.session.get(key))[key]
    if (typeof encoded !== 'string') throw new Error('Expected a pending plan')
    const { plan } = decodeBigintJson<PendingPlan>(encoded)
    const transaction = readPsbt(base64.decode(plan.psbtBase64))

    expect(plan.inputs).toHaveLength(20)
    expect(plan.fundingBase64).toHaveLength(1)
    for (const index of plan.inputs.keys()) {
      expect(transaction.getInput(index).nonWitnessUtxo).toBeUndefined()
    }

    await restartServiceWorker()
    const worker = await import('../src/background/services/send')
    expect((await worker.confirmSend(preview.planId)).txid).toMatch(/^[0-9a-f]{64}$/)
    expect(chain.requests.filter((url) => url.endsWith('/hex'))).toHaveLength(1)
  })

  it('checks the amount of every output from the same funding transaction before review', async () => {
    const address = await paymentAddress('receive', 0)
    const txid = chain.payIn(
      [
        { address, value: 10_000n },
        { address, value: 10_000n },
      ],
      true,
    )
    chain.misstateValue(`${txid}:1`, 20_000n)

    await expect(send('max')).rejects.toThrow("isn't what its previous transaction pays")
    expect(broadcastCount()).toBe(0)
  })

  it('fetches them only for the inputs coin selection picked, then signs', async () => {
    const picked = chain.fund(await paymentAddress('receive', 0), 50_000n)
    const skipped = chain.fund(await paymentAddress('receive', 0), 40_000n)
    const preview = await send('10000')
    const fetched = chain.requests.filter((url) => url.endsWith('/hex'))

    expect(preview.inputs.map((input) => input.outpoint)).toEqual([picked])
    expect(fetched).toHaveLength(1)
    expect(fetched[0]).toContain(picked.split(':')[0])
    expect(fetched[0]).not.toContain(skipped.split(':')[0])
    expect((await confirmSend(preview.planId)).txid).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('broadcast', () => {
  beforeEach(async () => {
    chain.fund(await paymentAddress('receive', 0), 50_000n)
  })

  it('counts a broadcast whose response was lost as sent when Esplora knows it', async () => {
    const preview = await send('max')

    chain.loseNextBroadcastResponse()

    const { txid } = await confirmSend(preview.planId)

    expect(txid).toMatch(/^[0-9a-f]{64}$/)
    await expect(send('max')).rejects.toThrow('Insufficient funds')
  })

  it('does not count a failed broadcast as sent when Esplora returns another transaction', async () => {
    const preview = await send('max')
    const [fundingTxid] = preview.inputs[0]?.outpoint.split(':') ?? []

    chain.replyToBroadcast(() => new Response('bad-txns', { status: 400 }))
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
      chain.fetch(url.endsWith('/hex') ? `${esploraUrl}tx/${fundingTxid}/hex` : url, init),
    )

    await expect(confirmSend(preview.planId)).rejects.toThrow('bad-txns')
  })

  it('says a send may have gone out when the broadcast got no answer and Esplora doesn’t show it', async () => {
    const preview = await send('max')

    chain.replyToBroadcast(() => {
      throw new TypeError('Failed to fetch')
    })

    await expect(confirmSend(preview.planId)).rejects.toThrow(
      `${mayHaveGoneOutMessage} ${checkActivityFirst}`,
    )

    chain.replyToBroadcast(acceptedBroadcast)

    expect((await confirmSend(preview.planId)).txid).toMatch(/^[0-9a-f]{64}$/)
  })

  it('does not record a send whose broadcast a server answered with a page in place of its ID', async () => {
    const preview = await send('max')

    chain.replyToBroadcast(() => new Response('<html>Sign in</html>'))

    await expect(confirmSend(preview.planId)).rejects.toThrow(
      `${mayHaveGoneOutMessage} ${checkActivityFirst}`,
    )
    expect((await activeAccountState()).sent).toEqual([])
  })

  // Reviewing it again, as a stale send's refusal says to, would pay the recipient twice.
  it('says so again, and not to review it again, once a sync finds that send out', async () => {
    chain.fund(await paymentAddress('receive', 0), 50_000n)

    const preview = await send('10000')
    const message = `${mayHaveGoneOutMessage} ${checkActivityFirst}`

    chain.replyToBroadcast(() => {
      throw new TypeError('Failed to fetch')
    })
    await expect(confirmSend(preview.planId)).rejects.toThrow(message)

    const [, sent] = chain.fetch.mock.calls.findLast(([url]) => url.endsWith('/tx')) ?? []

    chain.applyBroadcast(transactionIdOf(String(sent?.body)))
    await syncActiveWallet()

    await expect(confirmSend(preview.planId)).rejects.toThrow(message)
    await expect(confirmSend(preview.planId)).rejects.toThrow(message)
    expect(broadcastCount()).toBe(1)
  })

  it('says so of that send still, after another one went out', async () => {
    chain.fund(await paymentAddress('receive', 0), 50_000n)

    const unanswered = await send('10000')
    const message = `${mayHaveGoneOutMessage} ${checkActivityFirst}`

    chain.replyToBroadcast(() => {
      throw new TypeError('Failed to fetch')
    })
    await expect(confirmSend(unanswered.planId)).rejects.toThrow(message)

    chain.replyToBroadcast(acceptedBroadcast)
    await confirmSend((await send('10000')).planId)

    await expect(confirmSend(unanswered.planId)).rejects.toThrow(message)
  })

  it('says in plain words why the node refused a broadcast, and keeps the coins spendable', async () => {
    const preview = await send('max')

    chain.replyToBroadcast(
      () =>
        new Response(
          'sendrawtransaction RPC error: {"code":-26,"message":"min relay fee not met"}',
          {
            status: 400,
          },
        ),
    )

    await expect(confirmSend(preview.planId)).rejects.toThrow(
      'The fee rate is below the lowest one nodes pass on. Choose a higher fee.',
    )
    expect((await send('max')).inputs).toEqual(preview.inputs)
  })
})

describe('a send that goes out while the popup is closed', () => {
  it("drops the popup's memory, so it reopens on Home and not on the review", async () => {
    chain.fund(await paymentAddress('receive', 0), 100_000n)

    const preview = await send('10000')

    await fakeBrowser.storage.session.set({ [sessionKeys.popupMemory]: { stack: ['review'] } })
    await confirmSend(preview.planId)

    expect(await fakeBrowser.storage.session.get(sessionKeys.popupMemory)).toEqual({})
  })
})

it('checks a cold Send recipient against matching lanes after deep recovery', async () => {
  const recovered = 240
  const earlierProtected = await ordinalsAddress(180)
  chain.fund(await ordinalsAddress(recovered), 5_000n)
  chain.fund(await paymentAddress('receive', 0), 100_000n)
  await updateAccountState((await requireActiveWallet()).id, 'regtest', (account) => ({
    ...account,
    scanned: true,
    usedOrdinalsIndexes: [recovered],
    usedReceiveIndexes: [0],
  }))

  const worker = await restartServiceWorker()
  expect((await worker.syncActiveWallet()).snapshot.balances.total).toBe('105000')
  const { prepareBitcoinSend } = await import('../src/background/services/send')
  const review = (recipient: string) =>
    prepareBitcoinSend({
      recipient,
      amount: '1000',
      feeRate: 1,
      pathIndex: null,
      preimages: [],
      coins: null,
    })
  const derive = vi.spyOn(await import('@saffron/core'), 'ordinalsAddress')
  try {
    expect((await review(externalAddress)).recipientCheck).toEqual({ kind: 'first-time' })
    expect(derive.mock.calls.some(([, index]) => index >= gapLimit && index < recovered)).toBe(
      false,
    )
    expect(await review(earlierProtected)).toMatchObject({
      recipientCheck: { kind: 'own', lane: 'ordinals' },
      needsRecipientCheck: true,
    })
  } finally {
    derive.mockRestore()
  }
})
