import { inscriptionSendMessages, mayHaveGoneOutMessage, networks } from '@saffron/core'
import { providerErrorCodes } from '@saffron/provider'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import { approvalView, approve, rejectApproval } from '../src/background/provider/approvals'
import { disconnectedMessage, lockedMessage } from '../src/background/provider/connections'
import { chainFailure } from '../src/background/provider/site-failures'
import {
  lockedMeanwhileMessage,
  lockedMeanwhileProblem,
  setOutpointLocked,
} from '../src/background/services/coin-control'
import {
  changeMovedMessage,
  checkActivityFirst,
  confirmSend,
  expiredMessage,
  popupReview,
  spentMeanwhileMessage,
  uncheckedRecipientMessage,
} from '../src/background/services/send'
import { lock } from '../src/background/services/session'
import { siteWindow } from '../src/background/services/site-window'
import { invalidateSync, syncActiveWallet } from '../src/background/services/sync'
import { walletAddresses } from '../src/background/services/wallet-addresses'
import { addMnemonicWallet, requireActiveWallet } from '../src/background/services/wallets'
import { updateAccountState } from '../src/background/state/state-store'
import { readStorage } from '../src/background/storage/extension-storage'
import { sessionKeys } from '../src/shared/storage-keys'
import { acceptedBroadcast, externalAddress, type FakeChain, fakeInscriptionId } from './fake-chain'
import {
  call,
  connect,
  failureOf,
  lockAfterSigning,
  openWindows,
  page,
  stopWatching,
  waitingRequest,
  watchApprovalWindows,
} from './provider-harness'
import { paymentAddress, send, startWallet } from './service-setup'

let chain: FakeChain

type SendMethod = 'sendBitcoin' | 'sendInscription'

// Asks, and shows the window, as the site and Saffron would.
async function windowFor(method: SendMethod, params: unknown) {
  const answer = call(method, params).catch((error: unknown) => error)
  const requestId = await waitingRequest(page.requests.length + 1)

  return { requestId, view: await approvalView(requestId), answer }
}

async function approved(method: SendMethod, params: unknown) {
  const { requestId, view, answer } = await windowFor(method, params)

  await approve(requestId, { walletId: (await requireActiveWallet()).id })

  return { view, answer: await answer }
}

async function refusal(method: SendMethod, params: unknown) {
  const { requestId, view, answer } = await windowFor(method, params)

  await rejectApproval(requestId)

  return { view, failure: await failureOf(Promise.reject(await answer)) }
}

async function funded(value: bigint): Promise<string> {
  const outpoint = chain.fund(await paymentAddress('receive', 0), value)

  invalidateSync()

  return outpoint
}

async function inscribedOrdinalsCoin(label: string) {
  const ordinals = (await walletAddresses(await requireActiveWallet(), networks.regtest)).ordinals(
    0,
  ).address
  const inscriptionId = fakeInscriptionId(label)
  const coin = chain.fund(ordinals, 10_000n)

  chain.inscribe(coin, inscriptionId)

  return { coin, inscriptionId }
}

function broadcastCount() {
  return chain.requests.filter((url) => url.endsWith('/tx')).length
}

beforeEach(async () => {
  chain = await startWallet()
  watchApprovalWindows()
  await connect()
})

afterEach(stopWatching)

describe('sendBitcoin', () => {
  it('builds the send as Send would, at the middle rate, and answers its txid', async () => {
    await funded(100_000n)

    const { view, answer } = await approved('sendBitcoin', {
      toAddress: externalAddress,
      satoshis: 10_000,
    })

    expect(view).toMatchObject({
      kind: 'send',
      sends: [
        {
          pathIndex: null,
          preview: {
            kind: 'bitcoin',
            recipient: externalAddress,
            amount: '10000',
            needsRecipientCheck: false,
          },
        },
      ],
    })
    expect(view.kind === 'send' && view.sends[0]?.preview.feeRate).toBeGreaterThanOrEqual(2)
    expect(answer).toMatch(/^[0-9a-f]{64}$/)
    expect(() => chain.applyBroadcast(answer as string)).not.toThrow()
    expect(await readStorage('session', sessionKeys.pendingPlan)).toBeNull()
  })

  it('waits for the user to check a recipient that needs it', async () => {
    await funded(100_000n)

    const ordinals = (
      await walletAddresses(await requireActiveWallet(), networks.regtest)
    ).ordinals(0).address
    const { requestId, view, answer } = await windowFor('sendBitcoin', {
      toAddress: ordinals,
      satoshis: 10_000,
      options: { feeRate: 3 },
    })
    const walletId = (await requireActiveWallet()).id

    expect(view).toMatchObject({ sends: [{ preview: { needsRecipientCheck: true } }] })
    await expect(approve(requestId, { walletId })).rejects.toThrow(uncheckedRecipientMessage)
    await approve(requestId, { walletId, recipientChecked: true })
    expect(await answer).toMatch(/^[0-9a-f]{64}$/)
  })

  it.each(['before approval', 'after signing'])('refuses a coin locked %s', async (when) => {
    const outpoint = await funded(100_000n)
    const { requestId } = await windowFor('sendBitcoin', {
      toAddress: externalAddress,
      satoshis: 10_000,
    })

    if (when === 'before approval') await setOutpointLocked(outpoint, true)
    else lockAfterSigning(outpoint)

    await expect(
      approve(requestId, { walletId: (await requireActiveWallet()).id }),
    ).rejects.toThrow(lockedMeanwhileMessage)
    expect(broadcastCount()).toBe(0)
    await rejectApproval(requestId)
  })

  it('stops a popup send for a coin locked after signing', async () => {
    const outpoint = await funded(100_000n)
    const preview = await send('10000')
    lockAfterSigning(outpoint)

    await expect(confirmSend(preview.planId)).rejects.toThrow(
      `${lockedMeanwhileProblem} ${popupReview.again}`,
    )
    expect(broadcastCount()).toBe(0)
  })

  it('refuses to sign if the site disconnects while Saffron reads its signing keys', async () => {
    await funded(100_000n)
    const { requestId } = await windowFor('sendBitcoin', {
      toAddress: externalAddress,
      satoshis: 10_000,
    })
    const keys = await import('../src/background/services/signing-keys')
    const original = keys.coinKeys
    vi.spyOn(keys, 'coinKeys').mockImplementationOnce(async (...args) => {
      const result = await original(...args)
      await call('disconnect', {})
      return result
    })
    const signing = vi.spyOn(await import('@saffron/core'), 'signPlan')
    await expect(
      approve(requestId, { walletId: (await requireActiveWallet()).id }),
    ).rejects.toThrow(disconnectedMessage)
    expect(signing).not.toHaveBeenCalled()
    expect(broadcastCount()).toBe(0)
    await rejectApproval(requestId)
  })

  it('refuses what it can’t send with the codes sites expect', async () => {
    await funded(100_000n)

    const insufficient = await refusal('sendBitcoin', {
      toAddress: externalAddress,
      satoshis: 1_000_000,
    })

    expect(insufficient.view).toMatchObject({ kind: 'refused' })
    expect(insufficient.failure.code).toBe(providerErrorCodes.insufficientFunds)
    expect(
      (await refusal('sendBitcoin', { toAddress: 'nope', satoshis: 1_000 })).failure.code,
    ).toBe(providerErrorCodes.invalidParams)

    for (const params of [
      { toAddress: externalAddress, satoshis: 0 },
      { toAddress: externalAddress, satoshis: 1.5 },
      { toAddress: externalAddress, satoshis: 1_000, options: { memo: 'hi' } },
      { toAddress: externalAddress, satoshis: 1_000, options: { feeRate: 0 } },
    ]) {
      expect((await failureOf(call('sendBitcoin', params))).code).toBe(
        providerErrorCodes.invalidParams,
      )
    }

    expect(await openWindows()).toBe(0)

    chain.setEsploraDown(true)
    invalidateSync()
    expect(
      (await refusal('sendBitcoin', { toAddress: externalAddress, satoshis: 1_000 })).failure.code,
    ).toBe(providerErrorCodes.indexerUnavailable)
  })

  it('answers -1003 when a read after a fresh sync fails', async () => {
    await funded(100_000n)
    await syncActiveWallet()
    chain.setEsploraDown(true)

    const { view, failure } = await refusal('sendBitcoin', {
      toAddress: externalAddress,
      satoshis: 10_000,
      options: { feeRate: 2 },
    })

    expect(view).toMatchObject({ kind: 'refused' })
    expect(failure.code).toBe(providerErrorCodes.indexerUnavailable)
  })

  // The reason names the server the wallet reads, which the user never told the site.
  it("answers -1003 in Saffron's own words for an answer it won't take, and shows the window why", async () => {
    await funded(100_000n)
    await syncActiveWallet()

    const answerRequest = chain.fetch.getMockImplementation()

    if (!answerRequest) throw new Error('The fake chain answers every request')

    chain.fetch.mockImplementation(async (url, init) =>
      String(url).endsWith('/hex') ? new Response('00') : answerRequest(url, init),
    )

    const { view, failure } = await refusal('sendBitcoin', {
      toAddress: externalAddress,
      satoshis: 10_000,
      options: { feeRate: 2 },
    })

    expect(view).toMatchObject({
      kind: 'refused',
      problem: expect.stringContaining('invalid transaction from'),
    })
    expect(failure).toEqual(chainFailure)
  })

  it('answers -1004 when Saffron locks during the read', async () => {
    await funded(100_000n)

    const answerRequest = chain.fetch.getMockImplementation()

    if (!answerRequest) throw new Error('The fake chain answers every request')

    chain.fetch.mockImplementationOnce(async (url, init) => {
      await lock()

      return answerRequest(url, init)
    })

    const { view, failure } = await refusal('sendBitcoin', {
      toAddress: externalAddress,
      satoshis: 10_000,
    })

    expect(view).toMatchObject({ kind: 'refused', problem: lockedMessage })
    expect(failure.code).toBe(providerErrorCodes.locked)
  })

  it('answers 4100 to a site that isn’t connected', async () => {
    await call('disconnect', {})

    expect(
      (await failureOf(call('sendBitcoin', { toAddress: externalAddress, satoshis: 1_000 }))).code,
    ).toBe(providerErrorCodes.unauthorized)
  })

  it('starts fee estimation in parallel with siteSync when feeRate is omitted', async () => {
    const answerRequest = chain.fetch.getMockImplementation()
    if (!answerRequest) throw new Error('The fake chain answers every request')

    await funded(100_000n)
    const releaseSync = Promise.withResolvers<void>()
    let syncHeld = false
    let syncFinished = false
    let feeStartedBeforeSyncFinished = false
    chain.fetch.mockImplementation(async (url, init) => {
      const target = String(url)
      if (!syncHeld && target.includes('/address/')) {
        syncHeld = true
        await releaseSync.promise
        syncFinished = true
      } else if (target.endsWith('/fee-estimates')) {
        feeStartedBeforeSyncFinished = !syncFinished
        releaseSync.resolve()
      }
      return answerRequest(url, init)
    })

    try {
      const { requestId, answer } = await windowFor('sendBitcoin', {
        toAddress: externalAddress,
        satoshis: 10_000,
      })
      expect(feeStartedBeforeSyncFinished).toBe(true)
      await rejectApproval(requestId)
      await answer
    } finally {
      releaseSync.resolve()
    }
  })
})

describe('a send the server never answered', () => {
  const message = `${mayHaveGoneOutMessage} ${checkActivityFirst}`

  beforeEach(async () => {
    await funded(100_000n)
    chain.replyToBroadcast(() => {
      throw new TypeError('Failed to fetch')
    })
  })

  it('tells the site it may have gone out, not that the user rejected it, once the window closes', async () => {
    const { requestId, answer } = await windowFor('sendBitcoin', {
      toAddress: externalAddress,
      satoshis: 10_000,
    })

    await expect(
      approve(requestId, { walletId: (await requireActiveWallet()).id }),
    ).rejects.toThrow(message)
    await fakeBrowser.windows.remove((await fakeBrowser.windows.getAll()).at(-1)?.id ?? -1)

    expect(await failureOf(Promise.reject(await answer))).toEqual({
      code: providerErrorCodes.broadcastUnknown,
      message,
    })
  })

  it('goes out when the user approves it again, and answers its txid', async () => {
    const { requestId, answer } = await windowFor('sendBitcoin', {
      toAddress: externalAddress,
      satoshis: 10_000,
    })
    const walletId = (await requireActiveWallet()).id

    await expect(approve(requestId, { walletId })).rejects.toThrow(message)
    chain.replyToBroadcast(acceptedBroadcast)
    await approve(requestId, { walletId })

    expect(await answer).toMatch(/^[0-9a-f]{64}$/)
  })

  // Asking the site again, as a window the wallet switched under says to, would pay twice.
  it('says so again, and not to ask the site again, once the wallet switched under its window', async () => {
    const { requestId, answer } = await windowFor('sendBitcoin', {
      toAddress: externalAddress,
      satoshis: 10_000,
    })
    const walletId = (await requireActiveWallet()).id

    await expect(approve(requestId, { walletId })).rejects.toThrow(message)
    await addMnemonicWallet({
      name: 'Second',
      mnemonic: `${'zoo '.repeat(11)}wrong`,
      passphrase: '',
    })

    await expect(approve(requestId, { walletId })).rejects.toThrow(message)

    await rejectApproval(requestId)
    expect(await failureOf(Promise.reject(await answer))).toEqual({
      code: providerErrorCodes.broadcastUnknown,
      message,
    })
  })
})

describe('sendInscription', () => {
  it('moves the inscription with its postage and answers { txid }', async () => {
    const { inscriptionId } = await inscribedOrdinalsCoin('sent by a site')

    await funded(100_000n)

    const { view, answer } = await approved('sendInscription', {
      address: externalAddress,
      inscriptionId,
      options: { feeRate: 3 },
    })

    expect(view).toMatchObject({
      kind: 'send',
      sends: [{ preview: { kind: 'inscription', recipient: externalAddress, amount: '10000' } }],
    })
    expect(answer).toEqual({ txid: expect.stringMatching(/^[0-9a-f]{64}$/) })
    expect(
      (await failureOf(call('sendInscription', { address: externalAddress, inscriptionId: 'x' })))
        .code,
    ).toBe(providerErrorCodes.invalidParams)
  })

  it('refuses a coin the user locked when the window opens, which only Send moves', async () => {
    const { coin, inscriptionId } = await inscribedOrdinalsCoin('locked by the user')

    await funded(100_000n)
    await setOutpointLocked(coin, true)

    const { view, failure } = await refusal('sendInscription', {
      address: externalAddress,
      inscriptionId,
      options: { feeRate: 3 },
    })

    expect(view).toMatchObject({ kind: 'refused', problem: inscriptionSendMessages['user-locked'] })
    expect(failure.code).toBe(providerErrorCodes.invalidParams)
  })

  it('refuses a coin the user locked while the window was open', async () => {
    const { coin, inscriptionId } = await inscribedOrdinalsCoin('locked meanwhile')

    await funded(100_000n)

    const { requestId, view, answer } = await windowFor('sendInscription', {
      address: externalAddress,
      inscriptionId,
      options: { feeRate: 3 },
    })

    expect(view).toMatchObject({ kind: 'send', problem: null })

    await setOutpointLocked(coin, true)
    await expect(
      approve(requestId, { walletId: (await requireActiveWallet()).id }),
    ).rejects.toThrow(lockedMeanwhileMessage)
    await rejectApproval(requestId)
    await answer
  })
})

describe('a send under review while another one goes out', () => {
  it("refuses Send's review once a site's send spent its coin, and drops it", async () => {
    await funded(100_000n)

    const review = await send('max')

    await approved('sendBitcoin', { toAddress: externalAddress, satoshis: 10_000 })

    await expect(confirmSend(review.planId)).rejects.toThrow(
      `${spentMeanwhileMessage} ${popupReview.again}`,
    )
    await expect(confirmSend(review.planId)).rejects.toThrow(expiredMessage)
    expect(broadcastCount()).toBe(1)
  })

  it("refuses a site's send once Send spent its coin, and says to ask the site again", async () => {
    await funded(100_000n)

    const { requestId, answer } = await windowFor('sendBitcoin', {
      toAddress: externalAddress,
      satoshis: 10_000,
    })

    await confirmSend((await send('max')).planId)
    await expect(
      approve(requestId, { walletId: (await requireActiveWallet()).id }),
    ).rejects.toThrow(`${spentMeanwhileMessage} ${siteWindow.again}`)
    await rejectApproval(requestId)
    await answer
    expect(broadcastCount()).toBe(1)
  })

  it("says to ask the site again once the window's change address moved", async () => {
    await funded(100_000n)

    const walletId = (await requireActiveWallet()).id
    const { requestId, answer } = await windowFor('sendBitcoin', {
      toAddress: externalAddress,
      satoshis: 10_000,
    })

    await updateAccountState(walletId, 'regtest', (current) => ({
      ...current,
      reservedChangeIndex: 0,
    }))
    await expect(approve(requestId, { walletId })).rejects.toThrow(
      `${changeMovedMessage} ${siteWindow.again}`,
    )
    await rejectApproval(requestId)
    await answer
  })
})
