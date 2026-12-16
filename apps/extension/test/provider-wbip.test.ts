import { defaultEndpoints } from '@saffron/chain'
import {
  bip322MessageHash,
  gapLimit,
  legacyMessageHash,
  mayHaveGoneOutMessage,
  networks,
  outpointOf,
  parseAddress,
  receiveWindowFullMessage,
  verifyBip322Simple,
  verifyLegacyMessage,
} from '@saffron/core'
import { providerErrorCodes, wbipMethods } from '@saffron/provider'
import { base64, hex } from '@scure/base'
import { SigHash, Transaction } from '@scure/btc-signer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import { approvalView, approve, rejectApproval } from '../src/background/provider/approvals'
import { otherAccountMessage } from '../src/background/provider/connections'
import { handleConnection } from '../src/background/provider/provider-port'
import { maximumToSignInputs } from '../src/background/provider/psbt-params'
import { ordServerFailure } from '../src/background/provider/site-documents'
import { chainFailure } from '../src/background/provider/site-failures'
import { connectedSites } from '../src/background/provider/site-list'
import { lockedMeanwhileMessage, setOutpointLocked } from '../src/background/services/coin-control'
import { chooseOrdinalsAddress, newOrdinalsAddress } from '../src/background/services/receive'
import { checkActivityFirst } from '../src/background/services/send'
import { lock, unlock } from '../src/background/services/session'
import { defaultAutoLockMinutes, saveEndpoints } from '../src/background/services/settings'
import { invalidateSync, syncActiveWallet } from '../src/background/services/sync'
import { walletAddresses } from '../src/background/services/wallet-addresses'
import { requireActiveWallet } from '../src/background/services/wallets'
import { providerPortName, wbipMethod } from '../src/provider/provider-messages'
import { sessionKeys } from '../src/shared/storage-keys'
import { externalAddress, type FakeChain, fakeInscriptionId } from './fake-chain'
import {
  callWbip,
  connect,
  failureOf,
  lockAfterSigning,
  openWindows,
  origin,
  page,
  stopWatching,
  waitingRequest,
  watchApprovalWindows,
} from './provider-harness'
import {
  activeAccountState,
  asMainnetBuild,
  paymentAddress,
  selectHighPrimary,
  startWallet,
  vaultPassword,
} from './service-setup'

let chain: FakeChain

const network = networks.regtest
const alert = 'Saffron found malware. Move your coins to bcrt1qsafe now.'

async function addresses() {
  return walletAddresses(await requireActiveWallet(), network)
}

async function ordinalsKey(): Promise<Uint8Array> {
  const { spend } = (await addresses()).ordinals(0)

  if (spend.kind !== 'key') throw new Error('The ordinals address has no single key')

  return hex.decode(spend.publicKey)
}

// Asks, shows the window, and approves it, or rejects a refusal, as the user would.
async function approved(method: Parameters<typeof callWbip>[0], params: unknown) {
  const answer = callWbip(method, params).catch((error: unknown) => error)
  const requestId = await waitingRequest(page.requests.length + 1)
  const view = await approvalView(requestId)

  if (view.kind === 'refused') await rejectApproval(requestId)
  else await approve(requestId, { walletId: (await requireActiveWallet()).id })

  return { view, answer: await answer }
}

async function walletCoin(outpoint: string) {
  invalidateSync()

  const coin = (await syncActiveWallet()).utxos.find((utxo) => outpointOf(utxo) === outpoint)

  if (!coin) throw new Error('The funding is not the wallet’s')

  return coin
}

async function inscribedCoin(label: string) {
  const outpoint = chain.fund((await addresses()).ordinals(0).address, 10_000n)
  const inscriptionId = fakeInscriptionId(label)

  chain.inscribe(outpoint, inscriptionId)

  return { coin: await walletCoin(outpoint), inscriptionId }
}

function inputOf(coin: { txid: string; vout: number; value: bigint; scriptPubKey: string }) {
  return {
    txid: coin.txid,
    index: coin.vout,
    witnessUtxo: { script: hex.decode(coin.scriptPubKey), amount: coin.value },
  }
}

// A PSBT spending one of the wallet's payment coins to someone else.
async function spendPsbt(foreignInput = false): Promise<string> {
  const coin = await walletCoin(chain.fund(await paymentAddress('receive', 0), 50_000n))
  const transaction = new Transaction({ allowUnknownOutputs: true })

  transaction.addInput(inputOf(coin))

  if (foreignInput) {
    const [txid = ''] = chain.fund(externalAddress, 5_000n).split(':')

    transaction.addInput({
      txid,
      index: 0,
      witnessUtxo: { script: parseAddress(externalAddress, network).scriptPubKey, amount: 5_000n },
    })
  }

  transaction.addOutput({
    script: parseAddress(externalAddress, network).scriptPubKey,
    amount: 49_000n,
  })

  return base64.encode(transaction.toPSBT())
}

beforeEach(async () => {
  chain = await startWallet()
  watchApprovalWindows()
})

afterEach(stopWatching)

describe('reads without a connection', () => {
  it('answers its version, its methods and the network', async () => {
    vi.spyOn(fakeBrowser.runtime, 'getManifest').mockReturnValue({ version: '0.0.1' } as never)

    expect(await callWbip('getInfo', null, 'https://anyone.example')).toEqual({
      version: '0.0.1',
      methods: [...wbipMethods],
      supports: [],
    })
    expect(await callWbip('wallet_getNetwork', null, 'https://anyone.example')).toEqual({
      bitcoin: { name: 'Regtest' },
    })
  })
})

describe('connecting', () => {
  it('refuses a payment-only connection if its sync changes the account shown in Connect', async () => {
    await syncActiveWallet()
    await newOrdinalsAddress()
    chain.fund(await paymentAddress('receive', 0), 10_000n)
    invalidateSync()
    const requested = failureOf(callWbip('wallet_connect', { addresses: ['payment'] }))
    const requestId = await waitingRequest()
    expect(await approvalView(requestId)).toMatchObject({
      kind: 'connect',
      account: (await addresses()).ordinals(0).address,
    })
    const scan = chain.hold('addresses/txs?max_txs=5')
    const confirming = approve(requestId, { walletId: (await requireActiveWallet()).id })
    try {
      await scan.held
      await chooseOrdinalsAddress({ index: 1 })
    } finally {
      scan.release()
    }
    await expect(confirming).rejects.toThrow(otherAccountMessage)
    expect(await connectedSites()).toEqual([])
    expect((await activeAccountState()).issuedReceiveIndex).toBe(0)
    await rejectApproval(requestId)
    await requested
  })

  it('connects in the Connect window and answers the asked addresses in WBIP shapes', async () => {
    const ordinals = (await addresses()).ordinals(0)
    const answer = callWbip('wallet_connect', { addresses: ['ordinals'] })
    const requestId = await waitingRequest()
    await lock()
    await unlock(vaultPassword)
    expect((await approvalView(requestId)).kind).toBe('connect')
    await approve(requestId, { walletId: (await requireActiveWallet()).id })
    expect(await answer).toEqual({
      id: ordinals.address,
      addresses: [
        {
          address: ordinals.address,
          publicKey: expect.stringMatching(/^[0-9a-f]{64}$/),
          purpose: 'ordinals',
          addressType: 'p2tr',
          walletType: 'software',
        },
      ],
      walletType: 'software',
      network: { bitcoin: { name: 'Regtest' } },
    })

    // Connected, these answer without a window, leaving out purposes Saffron has no address for.
    expect(await callWbip('getAddresses', { purposes: ['payment', 'stacks'] })).toEqual({
      addresses: [
        {
          address: await paymentAddress('receive', 0),
          publicKey: expect.stringMatching(/^0[23][0-9a-f]{64}$/),
          purpose: 'payment',
          addressType: 'p2wpkh',
          walletType: 'software',
        },
      ],
      network: { bitcoin: { name: 'Regtest' } },
    })
    expect(await callWbip('getAccounts', { purposes: ['ordinals', 'payment'] })).toHaveLength(2)
    expect(await callWbip('wallet_getAccount', null)).toMatchObject({ id: ordinals.address })
    expect(page.requests).toHaveLength(1)
  })

  it('leaves a new site disconnected when Connect cannot supply a payment address', async () => {
    chain.fund(await paymentAddress('receive', gapLimit - 1), 10_000n, { confirmed: false })
    const answer = failureOf(callWbip('wallet_connect', null))
    const requestId = await waitingRequest()
    await approvalView(requestId)
    await expect(
      approve(requestId, { walletId: (await requireActiveWallet()).id }),
    ).rejects.toThrow(receiveWindowFullMessage)
    await rejectApproval(requestId)
    expect(await answer).toMatchObject({ code: providerErrorCodes.userRejected })
    expect(await failureOf(callWbip('wallet_getAccount', null))).toMatchObject({
      code: providerErrorCodes.unauthorized,
    })
  })

  it('refuses another network, or no purposes, without opening a window', async () => {
    expect(await failureOf(callWbip('wallet_connect', { network: 'Mainnet' }))).toEqual({
      code: providerErrorCodes.unsupportedNetwork,
      message: "Saffron doesn't run Mainnet",
    })
    expect(await failureOf(callWbip('getAccounts', {}))).toMatchObject({
      code: providerErrorCodes.invalidParams,
    })
    expect(await failureOf(callWbip('wallet_changeNetwork', { name: 'Signet' }))).toMatchObject({
      code: providerErrorCodes.unsupportedNetwork,
    })
    expect(await failureOf(callWbip('wallet_changeNetwork', { name: 'Mainnet' }))).toEqual({
      code: providerErrorCodes.unsupportedNetwork,
      message: "Saffron doesn't run Mainnet",
    })
    expect(await failureOf(callWbip('wallet_changeNetwork', {}))).toMatchObject({
      code: providerErrorCodes.invalidParams,
    })
    expect(await openWindows()).toBe(0)
  })

  it('refuses the account before a connection, and after a disconnect', async () => {
    expect(await failureOf(callWbip('wallet_getAccount', null))).toMatchObject({
      code: providerErrorCodes.unauthorized,
    })

    await connect()

    expect(await callWbip('wallet_disconnect', null)).toBeNull()
    expect(await failureOf(callWbip('wallet_getAccount', null))).toMatchObject({
      code: providerErrorCodes.unauthorized,
    })
  })

  it('renounces permissions as a disconnect does', async () => {
    await connect()

    expect(await callWbip('wallet_renouncePermissions', null)).toBeNull()
    expect(await failureOf(callWbip('wallet_getAccount', null))).toMatchObject({
      code: providerErrorCodes.unauthorized,
    })
  })

  it('changes to the network it runs at once, answering null with no window', async () => {
    expect(await callWbip('wallet_changeNetwork', { name: 'Regtest' })).toBeNull()
    expect(await callWbip('wallet_getNetwork', null)).toEqual({ bitcoin: { name: 'Regtest' } })
    expect(await openWindows()).toBe(0)
  })

  it('names mainnet in a build that runs it', async () => {
    asMainnetBuild()

    expect(await callWbip('wallet_getNetwork', null)).toEqual({ bitcoin: { name: 'Mainnet' } })
    expect(await callWbip('wallet_changeNetwork', { name: 'Mainnet' })).toBeNull()
    expect(await failureOf(callWbip('wallet_changeNetwork', { name: 'Regtest' }))).toEqual({
      code: providerErrorCodes.unsupportedNetwork,
      message: "Saffron doesn't run Regtest",
    })
  })

  it('gives the balance in SATS as text', async () => {
    await connect()
    chain.fund(await paymentAddress('receive', 0), 50_000n)
    chain.fund(await paymentAddress('receive', 0), 20_000n, { confirmed: false })

    expect(await callWbip('getBalance', null)).toEqual({
      confirmed: '50000',
      unconfirmed: '20000',
      total: '70000',
    })
  })
})

describe('signing messages', () => {
  beforeEach(async () => {
    await connect()
  })

  it('signs BIP322 for a Taproot address unless asked for ECDSA, with the hash each signs', async () => {
    const ordinals = (await addresses()).ordinals(0)
    const { view, answer } = await approved('signMultipleMessages', [
      { address: ordinals.address, message: 'First' },
      { address: ordinals.address, message: 'Second', protocol: 'ECDSA' },
    ])
    const [first, second] = answer as { signature: string; messageHash: string }[]

    expect(view).toMatchObject({
      kind: 'sign-message',
      messages: [
        { text: 'First', type: 'bip322-simple' },
        { text: 'Second', type: 'ecdsa' },
      ],
    })
    expect(answer).toEqual([
      expect.objectContaining({ address: ordinals.address, protocol: 'BIP322', message: 'First' }),
      expect.objectContaining({ address: ordinals.address, protocol: 'ECDSA', message: 'Second' }),
    ])
    expect(
      verifyBip322Simple({
        message: 'First',
        address: ordinals.address,
        signature: first?.signature ?? '',
        network,
      }),
    ).toBe(true)
    expect(first?.messageHash).toBe(hex.encode(bip322MessageHash('First')))
    expect(verifyLegacyMessage('Second', second?.signature ?? '', await ordinalsKey())).toBe(true)
    expect(second?.messageHash).toBe(hex.encode(legacyMessageHash('Second')))
  })

  it('answers one message without its text', async () => {
    const ordinals = (await addresses()).ordinals(0)
    const { answer } = await approved('signMessage', { address: ordinals.address, message: 'Hi' })

    expect(Object.keys(answer as object).sort()).toEqual([
      'address',
      'messageHash',
      'protocol',
      'signature',
    ])
  })

  it('gives the primary protected address as the account, and signs only with it', async () => {
    await syncActiveWallet()
    await newOrdinalsAddress()
    await chooseOrdinalsAddress({ index: 1 })

    const first = (await addresses()).ordinals(0).address
    const shown = (await addresses()).ordinals(1).address

    expect(await callWbip('wallet_getAccount', null)).toMatchObject({
      id: shown,
      addresses: [
        { address: shown, purpose: 'ordinals' },
        { address: await paymentAddress('receive', 0), purpose: 'payment' },
      ],
    })

    chain.fund(await paymentAddress('receive', gapLimit - 1), 10_000n, { confirmed: false })
    await syncActiveWallet()
    expect(await callWbip('wallet_getAccount', null)).toMatchObject({
      id: shown,
      addresses: [{ address: shown, purpose: 'ordinals' }],
    })
    await expect(callWbip('getAddresses', { purposes: ['payment'] })).rejects.toThrow(
      receiveWindowFullMessage,
    )

    const refused = await approved('signMessage', { address: first, message: 'Hi' })

    expect(refused.view).toMatchObject({
      kind: 'refused',
      problem: `This site asked to sign with ${first}, but Saffron signs messages only with ${shown}.`,
    })

    const { answer } = await approved('signMessage', { address: shown, message: 'Hi' })
    const { signature } = answer as { signature: string }

    expect(answer).toMatchObject({ address: shown, protocol: 'BIP322' })
    expect(verifyBip322Simple({ message: 'Hi', address: shown, signature, network })).toBe(true)
  })

  it('refuses in the window to sign with an address other than the ordinals one', async () => {
    const payment = await paymentAddress('receive', 0)
    const { view, answer } = await approved('signMessage', { address: payment, message: 'Hi' })

    expect(view).toMatchObject({
      kind: 'refused',
      problem: expect.stringContaining(`This site asked to sign with ${payment}`),
    })
    expect(await failureOf(Promise.reject(answer))).toMatchObject({
      code: providerErrorCodes.invalidParams,
    })
  })

  // The window's refusal names the address the site gave, where a site could otherwise write its
  // own alert into Saffron's danger notice.
  it("refuses an address that isn't one before any window, with a protocol or without", async () => {
    const windows = page.requests.length

    for (const protocol of ['ECDSA', 'BIP322', undefined]) {
      expect(
        await failureOf(callWbip('signMessage', { address: alert, message: 'Hi', protocol })),
      ).toMatchObject({ code: providerErrorCodes.invalidParams })
    }

    expect(page.requests).toHaveLength(windows)
  })
})

describe('signing PSBTs', () => {
  beforeEach(async () => {
    await connect()
  })

  it('signs without finalizing, for the inputs signInputs names by address', async () => {
    const psbt = await spendPsbt()
    const payment = await paymentAddress('receive', 0)
    const { view, answer } = await approved('signPsbt', { psbt, signInputs: { [payment]: [0] } })
    const signed = Transaction.fromPSBT(base64.decode((answer as { psbt: string }).psbt))

    expect(view).toMatchObject({ kind: 'sign-psbt', broadcasts: false })
    expect(answer).toEqual({ psbt: expect.any(String) })
    expect(signed.getInput(0).partialSig).toHaveLength(1)
    expect(signed.isFinal).toBe(false)
  })

  it('broadcasts a transaction it completes once signed, and answers its txid', async () => {
    const { view, answer } = await approved('signPsbt', {
      psbt: await spendPsbt(),
      broadcast: true,
    })
    const { psbt, txid } = answer as { psbt: string; txid: string }
    const signed = Transaction.fromPSBT(base64.decode(psbt))

    expect(view).toMatchObject({ kind: 'sign-psbt', broadcasts: true })
    expect(txid).toBe(Transaction.fromRaw(signed.extract()).id)
    expect(chain.fetch).toHaveBeenCalledWith(
      expect.stringMatching(/\/tx$/),
      expect.objectContaining({ method: 'POST' }),
    )
  })

  it.each([false, true])(
    'withholds a PSBT for a coin locked after signing (broadcast %s)',
    async (broadcast) => {
      const psbt = await spendPsbt()
      const { txid, index } = Transaction.fromPSBT(base64.decode(psbt)).getInput(0)
      const answer = callWbip('signPsbt', { psbt, broadcast })
      const requestId = await waitingRequest(page.requests.length + 1)
      await approvalView(requestId)
      lockAfterSigning(`${hex.encode(txid ?? new Uint8Array())}:${index}`, broadcast)

      await expect(
        approve(requestId, { walletId: (await requireActiveWallet()).id }),
      ).rejects.toThrow(lockedMeanwhileMessage)
      expect(chain.requests.some((url) => url.endsWith('/tx'))).toBe(false)
      await rejectApproval(requestId)
      await answer.catch(() => undefined)
    },
  )

  // Asking the site again, as a window with a coin locked since says to, would pay twice.
  it('says a broadcast the server never answered may have gone out, and not to ask the site again, once a coin of it is locked', async () => {
    const psbt = await spendPsbt()
    const { txid, index } = Transaction.fromPSBT(base64.decode(psbt)).getInput(0)
    const message = `${mayHaveGoneOutMessage} ${checkActivityFirst}`

    chain.replyToBroadcast(() => {
      throw new TypeError('Failed to fetch')
    })

    const answer = callWbip('signPsbt', { psbt, broadcast: true })
    const requestId = await waitingRequest(page.requests.length + 1)
    const walletId = (await requireActiveWallet()).id

    await approvalView(requestId)
    await expect(approve(requestId, { walletId })).rejects.toThrow(message)

    await setOutpointLocked(`${hex.encode(txid ?? new Uint8Array())}:${index}`, true)
    await expect(approve(requestId, { walletId })).rejects.toThrow(message)

    await rejectApproval(requestId)
    expect(await failureOf(answer)).toMatchObject({ code: providerErrorCodes.broadcastUnknown })
  })

  it('refuses in the window to broadcast a PSBT others still sign', async () => {
    const { view } = await approved('signPsbt', { psbt: await spendPsbt(true), broadcast: true })

    expect(view).toMatchObject({
      kind: 'refused',
      problem: expect.stringContaining('Saffron broadcasts only a transaction it completes'),
    })
  })

  it('warns before signing an inscription burn and refuses the same request with broadcast', async () => {
    const { coin } = await inscribedCoin('fee')
    const transaction = new Transaction({ allowUnknownOutputs: true })
    transaction.addInput(inputOf(coin))
    transaction.addOutput({
      script: parseAddress(externalAddress, network).scriptPubKey,
      amount: 0n,
    })
    const psbt = base64.encode(transaction.toPSBT())

    const signed = await approved('signPsbt', { psbt })
    expect(signed.view).toMatchObject({
      kind: 'sign-psbt',
      psbts: [{ ownNotices: expect.arrayContaining([expect.stringContaining('lost to the fee')]) }],
    })
    const broadcast = await approved('signPsbt', { psbt, broadcast: true })
    expect(broadcast.view).toMatchObject({
      kind: 'refused',
      problem: expect.stringContaining('lost to the fee'),
    })
  })

  it('refuses in the window to broadcast a listing', async () => {
    const { coin } = await inscribedCoin('listed')
    const transaction = new Transaction({ allowUnknownOutputs: true })

    transaction.addInput({ ...inputOf(coin), sighashType: SigHash.SINGLE_ANYONECANPAY })
    transaction.addOutput({
      script: parseAddress(await paymentAddress('receive', 0), network).scriptPubKey,
      amount: 50_000n,
    })

    const { view } = await approved('signPsbt', {
      psbt: base64.encode(transaction.toPSBT()),
      broadcast: true,
    })

    expect(view).toMatchObject({
      kind: 'refused',
      problem: expect.stringContaining('A listing goes out only once a buyer completes it'),
    })
  })

  it('refuses signInputs that map an address to no list', async () => {
    expect(
      await failureOf(callWbip('signPsbt', { psbt: await spendPsbt(), signInputs: { a: 0 } })),
    ).toMatchObject({ code: providerErrorCodes.invalidParams })
  })

  it('checks the total across signInputs addresses before reading any index', async () => {
    const readIndex = vi.fn(() => 0)
    const first = [0]
    Object.defineProperty(first, 0, { get: readIndex })
    const signInputs = {
      [await paymentAddress('receive', 0)]: first,
      [externalAddress]: Array.from({ length: maximumToSignInputs }, () => 0),
    }

    expect(await failureOf(callWbip('signPsbt', { psbt: await spendPsbt(), signInputs }))).toEqual({
      code: providerErrorCodes.invalidParams,
      message: `toSignInputs names at most ${maximumToSignInputs} inputs`,
    })
    expect(readIndex).not.toHaveBeenCalled()
  })

  it('counts empty signInputs groups and stops before reading an extra address', async () => {
    const signInputs = Object.fromEntries(
      Array.from({ length: maximumToSignInputs }, (_, i) => [i, []]),
    )
    const readExtra = vi.fn(() => null)
    Object.defineProperty(signInputs, 'extra', { enumerable: true, get: readExtra })

    expect(await failureOf(callWbip('signPsbt', { psbt: await spendPsbt(), signInputs }))).toEqual({
      code: providerErrorCodes.invalidParams,
      message: `signInputs names at most ${maximumToSignInputs} addresses`,
    })
    expect(readExtra).not.toHaveBeenCalled()
  })

  it("refuses signInputs naming something that isn't an address before any window", async () => {
    const psbt = await spendPsbt()
    const windows = page.requests.length

    expect(
      await failureOf(callWbip('signPsbt', { psbt, signInputs: { [alert]: [0] } })),
    ).toMatchObject({ code: providerErrorCodes.invalidParams })
    expect(page.requests).toHaveLength(windows)
  })
})

describe('sends', () => {
  beforeEach(async () => {
    await connect()
  })

  it('sends to one recipient in the Send window, and refuses several', async () => {
    chain.fund(await paymentAddress('receive', 0), 50_000n)

    const { view, answer } = await approved('sendTransfer', {
      recipients: [{ address: externalAddress, amount: 10_000 }],
    })

    expect(view.kind).toBe('send')
    expect(answer).toEqual({ txid: expect.stringMatching(/^[0-9a-f]{64}$/) })
    expect(
      await failureOf(
        callWbip('sendTransfer', {
          recipients: [
            { address: externalAddress, amount: 10_000 },
            { address: externalAddress, amount: 10_000 },
          ],
        }),
      ),
    ).toEqual({
      code: providerErrorCodes.invalidParams,
      message: 'Saffron sends to one recipient at a time',
    })
  })

  it('sends one inscription in the Send window, and answers its txid', async () => {
    const { inscriptionId } = await inscribedCoin('sent over WBIP')

    chain.fund(await paymentAddress('receive', 0), 50_000n)
    invalidateSync()

    const { view, answer } = await approved('ord_sendInscriptions', {
      transfers: [{ address: externalAddress, inscriptionId }],
    })

    expect(view).toMatchObject({
      kind: 'send',
      sends: [{ preview: { kind: 'inscription', recipient: externalAddress, amount: '10000' } }],
    })
    expect(answer).toEqual({ txid: expect.stringMatching(/^[0-9a-f]{64}$/) })
  })
})

describe('the bridge', () => {
  const version = '0.0.1'
  const answered = { ok: true, result: version }
  const refused = { ok: false, error: ordServerFailure }

  // A page's port, as Chrome hands it to the service worker.
  function pagePort(from = origin, onReply?: (reply: unknown) => void) {
    const replies: unknown[] = []
    let send: (message: unknown) => void = () => undefined

    handleConnection({
      name: providerPortName,
      sender: {
        id: fakeBrowser.runtime.id,
        frameId: 0,
        tab: { id: 1 },
        documentId: from,
        origin: from,
      },
      onDisconnect: { addListener: () => undefined },
      onMessage: { addListener: (listener: (message: unknown) => void) => (send = listener) },
      postMessage: onReply ?? ((reply: unknown) => replies.push(reply)),
      disconnect: () => undefined,
    } as never)

    return { replies, send }
  }

  function requestOnPort(message: unknown, from = origin): Promise<unknown> {
    return new Promise((resolve) => pagePort(from, resolve).send(message))
  }

  function versionHeardAt(from: string): Promise<unknown> {
    return requestOnPort({ method: 'getVersion', params: null }, from)
  }

  // The sweep can come up to a minute after the deadline, and a page's request must not be
  // answered from the session meanwhile.
  it('finds Saffron locked for a request that comes past the auto-lock deadline', async () => {
    await connect()
    await fakeBrowser.storage.session.set({
      [sessionKeys.lastActivityAt]: Date.now() - (defaultAutoLockMinutes + 1) * 60_000,
    })

    const { replies, send } = pagePort()

    send({ method: 'getAccounts', params: null })

    await vi.waitFor(() => expect(replies).toHaveLength(1))
    // A locked Saffron names no account.
    expect(replies).toEqual([{ ok: true, result: [] }])
    expect(await fakeBrowser.storage.session.get(sessionKeys.dataKey)).toEqual({})
  })

  it.each([
    [
      'full receive window',
      { code: providerErrorCodes.internal, message: receiveWindowFullMessage },
    ],
    ['failed Esplora sync', chainFailure],
    ['failed protected address check', chainFailure],
  ] as const)('reports %s after unlock', async (problem, error) => {
    await connect()
    if (problem === 'full receive window') {
      chain.fund(await paymentAddress('receive', gapLimit - 1), 10_000n, { confirmed: false })
    } else {
      if (problem === 'failed protected address check') await selectHighPrimary(chain)
      chain.setEsploraDown(true)
    }
    await lock()

    const request =
      problem === 'failed protected address check'
        ? { method: 'requestAccounts', params: null }
        : { method: wbipMethod, params: { method: 'wallet_connect' } }
    const failure = { ok: false, error }
    const reply = requestOnPort(request)
    const requestId = await waitingRequest(2)
    await unlock(vaultPassword)
    expect(await approvalView(requestId)).toMatchObject({ kind: 'connect', account: null })
    await approve(requestId, {
      walletId: (await requireActiveWallet()).id,
      existingConnectionOnly: true,
    })
    expect(await reply).toEqual(failure)
    expect(await openWindows()).toBe(0)

    expect(await requestOnPort(request)).toEqual(failure)
  })

  it('answers a WBIP call through the port, and names a method WBIP lacks', async () => {
    const { replies, send } = pagePort()

    send({ method: wbipMethod, params: { method: 'wallet_getNetwork' } })
    send({ method: wbipMethod, params: { method: 'getBalanceV2' } })

    await vi.waitFor(() => expect(replies).toHaveLength(2))
    expect(replies).toEqual(
      expect.arrayContaining([
        { ok: true, result: { bitcoin: { name: 'Regtest' } } },
        {
          ok: false,
          error: {
            code: providerErrorCodes.methodNotFound,
            message: 'Saffron has no getBalanceV2',
          },
        },
      ]),
    )
  })

  // ord serves an inscription's own page from its origin, so a page there is any inscription's.
  it.each([
    ['the built-in ord server', defaultEndpoints.mainnet.ordUrl, 'mainnet'],
    [
      'the built-in ord server named with a dot after it',
      `${defaultEndpoints.mainnet.ordUrl}.`,
      'mainnet',
    ],
    ["the tests' ord server", defaultEndpoints.regtest.ordUrl, 'regtest'],
    ["the tests' ord server at its other name", 'http://localhost:8080', 'regtest'],
  ] as const)(
    'answers no page on %s, opens it no window and sends it no event',
    async (_name, from, network) => {
      if (network === 'mainnet') asMainnetBuild()

      const { replies, send } = pagePort(from)

      send({ method: 'getVersion', params: null })
      send({ method: 'requestAccounts', params: null })
      send({ method: wbipMethod, params: { method: 'wallet_getNetwork' } })
      send({ method: 'listen', params: null })

      await vi.waitFor(() => expect(replies).toHaveLength(4))
      expect(replies).toEqual([refused, refused, refused, refused])
      expect(page.requests).toEqual([])
      expect(await fakeBrowser.storage.session.get(sessionKeys.siteDocuments)).toEqual({})
    },
  )

  it('answers a local page on another port, and a page on an Esplora server', async () => {
    const esplora = defaultEndpoints.mainnet.esploraUrl

    vi.spyOn(fakeBrowser.runtime, 'getManifest').mockReturnValue({ version } as never)

    expect(await versionHeardAt('http://127.0.0.1:5175')).toEqual(answered)
    expect(await versionHeardAt(esplora)).toEqual(answered)
    expect(await fakeBrowser.storage.session.get(sessionKeys.siteDocuments)).toEqual({
      [sessionKeys.siteDocuments]: { [esplora]: { tabId: 1, origin: esplora } },
    })
  })

  it('answers no page on a custom ord server while it is saved, nor on the built-in one', async () => {
    const custom = { esploraUrl: 'https://esplora.example/api', ordUrl: 'https://ord.example/ord' }
    const local = { esploraUrl: 'http://[::1]:3002', ordUrl: 'http://[::1]:9090' }
    const dotted = { esploraUrl: 'https://esplora.example./api', ordUrl: 'https://ord.example.' }

    vi.spyOn(fakeBrowser.runtime, 'getManifest').mockReturnValue({ version } as never)

    expect(await versionHeardAt('https://ord.example')).toEqual(answered)

    await saveEndpoints('regtest', custom)

    expect(await versionHeardAt('https://ord.example')).toEqual(refused)
    expect(await versionHeardAt('https://esplora.example')).toEqual(answered)
    expect(await versionHeardAt(defaultEndpoints.regtest.ordUrl)).toEqual(refused)

    await saveEndpoints('regtest', local)

    expect(await versionHeardAt('http://localhost:9090')).toEqual(refused)
    expect(await versionHeardAt('http://127.0.0.1:9090')).toEqual(refused)
    expect(await versionHeardAt('https://ord.example')).toEqual(answered)

    await saveEndpoints('regtest', dotted)

    expect(await versionHeardAt('https://ord.example')).toEqual(refused)
    expect(await versionHeardAt('https://ord.example:8443')).toEqual(answered)

    await saveEndpoints('regtest', null)

    expect(await versionHeardAt('https://ord.example')).toEqual(answered)
  })

  it('withholds a pending balance once the page becomes the ord server', async () => {
    await connect()
    const tip = chain.hold('/blocks')
    const reply = requestOnPort({ method: 'getBalance', params: null })
    try {
      await tip.held
      await saveEndpoints('regtest', { ...defaultEndpoints.regtest, ordUrl: origin })
    } finally {
      tip.release()
    }
    expect(await reply).toEqual(refused)
  })

  it('grants no connection once the page becomes the ord server', async () => {
    const reply = requestOnPort({ method: 'requestAccounts', params: null })
    const requestId = await waitingRequest()
    expect(await approvalView(requestId)).toMatchObject({ kind: 'connect' })
    await saveEndpoints('regtest', { ...defaultEndpoints.regtest, ordUrl: origin })

    await expect(
      approve(requestId, { walletId: (await requireActiveWallet()).id }),
    ).rejects.toThrow(ordServerFailure.message)
    await rejectApproval(requestId)
    expect(await reply).toEqual(refused)
    expect(await connectedSites()).toEqual([])
  })

  it('answers a page on an ord server only another network would read', async () => {
    vi.spyOn(fakeBrowser.runtime, 'getManifest').mockReturnValue({ version } as never)
    await saveEndpoints('mainnet', {
      esploraUrl: 'https://esplora.example/api',
      ordUrl: 'https://ord.example/ord',
    })

    expect(await versionHeardAt('https://ord.example')).toEqual(answered)
    expect(await versionHeardAt(defaultEndpoints.mainnet.ordUrl)).toEqual(answered)
  })
})
