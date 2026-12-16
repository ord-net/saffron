import {
  addressAccount,
  memberStatement,
  networks,
  newSignInChallenge,
  signInText,
  verifyBip322Simple,
  verifyLegacyMessage,
  verifySignIn,
} from '@saffron/core'
import { providerErrorCodes } from '@saffron/provider'
import { hex } from '@scure/base'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { approvalView, approve, rejectApproval } from '../src/background/provider/approvals'
import {
  disconnectedMessage,
  notConnectedMessage,
  otherAccountMessage,
} from '../src/background/provider/connections'
import {
  memberStatementMessage,
  otherSignInMessage,
} from '../src/background/provider/message-handlers'
import { chainFailure } from '../src/background/provider/site-failures'
import { disconnectActiveSite } from '../src/background/provider/site-list'
import { chooseOrdinalsAddress, newOrdinalsAddress } from '../src/background/services/receive'
import { LockedError, lock, unlock } from '../src/background/services/session'
import { esploraUnreachableMessage, syncActiveWallet } from '../src/background/services/sync'
import { walletAddresses } from '../src/background/services/wallet-addresses'
import { addPrivateKeyWallet, requireActiveWallet } from '../src/background/services/wallets'
import type { FakeChain } from './fake-chain'
import {
  call,
  callWbip,
  connect,
  failureOf,
  origin,
  page,
  stopWatching,
  waitingRequest,
  watchApprovalWindows,
} from './provider-harness'
import { ordinalsAddress, selectHighPrimary, startWallet, vaultPassword } from './service-setup'

async function ordinalsKey(): Promise<Uint8Array> {
  const { spend } = (await walletAddresses(await requireActiveWallet(), networks.regtest)).ordinals(
    0,
  )

  if (spend.kind !== 'key') throw new Error('The ordinals address has no single key')

  return hex.decode(spend.publicKey)
}

// Asks, shows the window and approves it, as the user would.
async function signed(method: 'signMessage' | 'multiSignMessage', params: unknown) {
  const answer = call(method, params)
  const requestId = await waitingRequest(page.requests.length + 1)
  const view = await approvalView(requestId)

  await approve(requestId, { walletId: (await requireActiveWallet()).id })

  return { view, answer: await answer }
}

function verifies(message: string, address: string, signature: string): boolean {
  return verifyBip322Simple({ message, address, signature, network: networks.regtest })
}

let chain: FakeChain

beforeEach(async () => {
  chain = await startWallet()
  watchApprovalWindows()
})

afterEach(stopWatching)

describe('signing messages', () => {
  it('shows the message and the address, and signs with its key in Bitcoin Core’s form', async () => {
    await connect()

    const { view, answer } = await signed('signMessage', { text: 'Hello World' })

    expect(view).toMatchObject({
      kind: 'sign-message',
      address: await ordinalsAddress(),
      messages: [{ text: 'Hello World', type: 'ecdsa' }],
    })
    expect(verifyLegacyMessage('Hello World', answer as string, await ordinalsKey())).toBe(true)
  })

  it('signs BIP322 simple as sites expect, the witness alone', async () => {
    await connect()

    const { answer } = await signed('signMessage', { text: 'Hello', type: 'bip322-simple' })

    expect(answer as string).not.toMatch(/^smp/)
    expect(verifies('Hello', await ordinalsAddress(), answer as string)).toBe(true)
  })

  it('signs several in one window, in order', async () => {
    await connect()

    const messages = [
      { text: 'First', type: 'ecdsa' },
      { text: 'Second', type: 'bip322-simple' },
    ]
    const { view, answer } = await signed('multiSignMessage', { messages })
    const signatures = answer as string[]

    expect(view).toMatchObject({ messages })
    expect(signatures).toHaveLength(2)
    expect(verifyLegacyMessage('First', signatures[0] as string, await ordinalsKey())).toBe(true)
    expect(verifies('Second', await ordinalsAddress(), signatures[1] as string)).toBe(true)
  })

  it('signs with a private key wallet’s own key', async () => {
    await addPrivateKeyWallet({
      name: 'Key',
      privateKey: '0000000000000000000000000000000000000000000000000000000000000001',
      scriptType: 'p2wpkh',
    })
    await connect()

    const { answer } = await signed('signMessage', { text: 'Key', type: 'bip322-simple' })

    expect(verifies('Key', await ordinalsAddress(), answer as string)).toBe(true)
  })

  it('refuses BIP322 for an address type it has no form for, once the window shows', async () => {
    await addPrivateKeyWallet({
      name: 'Legacy',
      privateKey: '0000000000000000000000000000000000000000000000000000000000000002',
      scriptType: 'p2pkh',
    })
    await connect()

    const answer = call('signMessage', { text: 'Old', type: 'bip322-simple' })
    const requestId = await waitingRequest(2)

    expect(await approvalView(requestId)).toMatchObject({ kind: 'refused' })
    await rejectApproval(requestId)
    expect(await failureOf(answer)).toMatchObject({ code: providerErrorCodes.invalidParams })
  })

  it('refuses what it can before a window', async () => {
    expect(await failureOf(call('signMessage', { text: 'Not connected' }))).toMatchObject({
      code: providerErrorCodes.unauthorized,
    })

    await connect()

    for (const params of [
      { text: 5 },
      { text: 'x'.repeat(10_001) },
      { text: 'Hi', type: 'schnorr' },
    ]) {
      expect(await failureOf(call('signMessage', params))).toMatchObject({
        code: providerErrorCodes.invalidParams,
      })
    }

    // Shown, "Pay \u202Ebob ot 5" reads "Pay 5 to bob", which isn't what its characters say.
    for (const control of ['\u202E', '\u2066', '\u200F', '\u061C']) {
      expect(
        await failureOf(call('signMessage', { text: `Pay ${control}bob ot 5` })),
      ).toMatchObject({
        code: providerErrorCodes.invalidParams,
        message: expect.stringContaining('directional'),
      })
    }

    for (const messages of [[], 'Hi', Array(21).fill({ text: 'Hi' })]) {
      expect(await failureOf(call('multiSignMessage', { messages }))).toMatchObject({
        code: providerErrorCodes.invalidParams,
      })
    }

    expect(page.requests).toHaveLength(1)
  })

  // A portal takes a signed message by an address as that address's sign-in, so the signature of
  // another portal's sign-in text would sign the asking site in there as the user.
  it("signs a portal's sign-in text only for that portal, and no member statement", async () => {
    await connect()

    const address = await ordinalsAddress()
    const signInAt = (portal: string) => signInText(newSignInChallenge(portal, Date.now()))
    const statement = memberStatement({
      portal: origin,
      walletId: 'A'.repeat(22),
      author: 'B'.repeat(22),
      slot: 2,
    })
    const windows = page.requests.length
    const refusedBeforeWindow = (ask: Promise<unknown>) =>
      Promise.race([failureOf(ask), waitingRequest(windows + 1).then(() => 'A window opened')])

    for (const [text, message] of [
      [signInAt('https://other.example'), otherSignInMessage],
      [statement, memberStatementMessage],
    ] as const) {
      for (const ask of [
        () => call('signMessage', { text }),
        () => call('multiSignMessage', { messages: [{ text: 'Hi' }, { text }] }),
        () => callWbip('signMessage', { address, message: text }),
        () => callWbip('signMultipleMessages', [{ address, message: text }]),
      ]) {
        expect(await refusedBeforeWindow(ask())).toEqual({
          code: providerErrorCodes.invalidParams,
          message,
        })
      }
    }

    const ownSignIn = signInAt(origin)
    const { answer } = await signed('signMessage', { text: ownSignIn, type: 'bip322-simple' })

    expect(verifySignIn(addressAccount(address), ownSignIn, answer as string)).toBe(true)
  })

  it('signs with the key of the primary protected address', async () => {
    await connect()
    await syncActiveWallet()
    await newOrdinalsAddress()
    await chooseOrdinalsAddress({ index: 1 })

    const { view, answer } = await signed('signMessage', { text: 'Hello', type: 'bip322-simple' })

    expect(view).toMatchObject({ kind: 'sign-message', address: await ordinalsAddress(1) })
    expect(verifies('Hello', await ordinalsAddress(1), answer as string)).toBe(true)
    expect(verifies('Hello', await ordinalsAddress(0), answer as string)).toBe(false)
  })

  it('rechecks the protected primary when reviewing and approving a message', async () => {
    await connect()
    const { anchor, primary, anchorTxid } = await selectHighPrimary(chain)

    const answer = call('signMessage', { text: 'Later', type: 'bip322-simple' })
    const requestId = await waitingRequest(2)
    const walletId = (await requireActiveWallet()).id
    expect(await approvalView(requestId)).toMatchObject({ address: primary })

    chain.drop(anchorTxid)
    await expect(approve(requestId, { walletId })).rejects.toThrow(otherAccountMessage)
    await rejectApproval(requestId)
    await answer.catch(() => undefined)

    // Restore the high primary, then let its confirmation disappear before the next review.
    const restored = chain.fund(anchor, 10_000n)
    await syncActiveWallet()
    chain.drop(restored.split(':')[0] ?? '')
    const first = await ordinalsAddress()
    const signedMessage = await signed('signMessage', { text: 'Now', type: 'bip322-simple' })
    expect(signedMessage.view).toMatchObject({ address: first })
    expect(verifies('Now', first, signedMessage.answer as string)).toBe(true)
  })

  it.each([
    [
      'Esplora goes offline',
      () => chain.setEsploraDown(true),
      esploraUnreachableMessage,
      chainFailure,
    ],
    [
      'the site disconnects',
      async () => disconnectActiveSite((await requireActiveWallet()).id, origin),
      notConnectedMessage,
      { code: providerErrorCodes.unauthorized, message: notConnectedMessage },
    ],
  ] as const)(
    'refuses a message when %s during its address check',
    async (_reason, change, problem, expected) => {
      const { anchor } = await selectHighPrimary(chain)
      await connect()

      const proof = chain.hold(`/address/${anchor}`)
      const answer = failureOf(call('signMessage', { text: 'Hello' }))
      const requestId = await waitingRequest(2)
      const view = approvalView(requestId)
      try {
        await proof.held
        await change()
      } finally {
        proof.release()
      }

      expect(await view).toMatchObject({
        kind: 'refused',
        problem: expect.stringContaining(problem),
      })
      await rejectApproval(requestId)
      expect(await answer).toEqual(expected)
    },
  )

  it('refuses to sign once another protected address is the primary than the window showed', async () => {
    await connect()
    await syncActiveWallet()

    const answer = call('signMessage', { text: 'Later' })
    const requestId = await waitingRequest(2)

    expect(await approvalView(requestId)).toMatchObject({ address: await ordinalsAddress(0) })
    await newOrdinalsAddress()
    await chooseOrdinalsAddress({ index: 1 })
    await expect(
      approve(requestId, { walletId: (await requireActiveWallet()).id }),
    ).rejects.toThrow(otherAccountMessage)

    await rejectApproval(requestId)
    await answer.catch(() => undefined)
  })

  it('requires fresh approval after locking and unlocking during the primary address check', async () => {
    const { anchor, primary } = await selectHighPrimary(chain)
    await connect()

    const answer = call('signMessage', { text: 'Hello', type: 'bip322-simple' })
    const requestId = await waitingRequest(2)
    const walletId = (await requireActiveWallet()).id
    expect(await approvalView(requestId)).toMatchObject({ address: primary })
    const proof = chain.hold(`/address/${anchor}`)
    const confirmation = approve(requestId, { walletId }).catch((error: unknown) => error)
    try {
      await proof.held
      await lock()
      await unlock(vaultPassword)
    } finally {
      proof.release()
    }
    expect(await confirmation).toBeInstanceOf(LockedError)
    expect(await approvalView(requestId)).toMatchObject({ address: primary })
    await approve(requestId, { walletId })
    expect(verifies('Hello', primary, (await answer) as string)).toBe(true)
  })

  it.each([
    [
      'the site disconnects',
      async () => disconnectActiveSite((await requireActiveWallet()).id, origin),
      notConnectedMessage,
    ],
    ['the primary changes', () => chooseOrdinalsAddress({ index: 1 }), otherAccountMessage],
  ] as const)(
    'withholds a signature when %s during key derivation',
    async (_reason, change, problem) => {
      await syncActiveWallet()
      await newOrdinalsAddress()
      await connect()
      const answer = failureOf(call('signMessage', { text: 'Hello' }))
      const requestId = await waitingRequest(2)
      await approvalView(requestId)

      const keys = await import('../src/background/services/signing-keys')
      const derive = keys.addressKey
      vi.spyOn(keys, 'addressKey').mockImplementationOnce(async (...args) => {
        const key = await derive(...args)
        await change()
        return key
      })
      await expect(
        approve(requestId, { walletId: (await requireActiveWallet()).id }),
      ).rejects.toThrow(problem)
      await rejectApproval(requestId)
      expect(await answer).toMatchObject({ code: providerErrorCodes.userRejected })
    },
  )

  it('unlocks first, and refuses a site disconnected while the window was open', async () => {
    await connect()
    await lock()

    const answer = call('signMessage', { text: 'Later' })
    const requestId = await waitingRequest(2)

    await unlock(vaultPassword)
    expect(await approvalView(requestId)).toMatchObject({ kind: 'sign-message' })

    await disconnectActiveSite((await requireActiveWallet()).id, origin)
    await expect(
      approve(requestId, { walletId: (await requireActiveWallet()).id }),
    ).rejects.toThrow(disconnectedMessage)

    await rejectApproval(requestId)
    await answer.catch(() => undefined)
  })
})
