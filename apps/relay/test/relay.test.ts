import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestHarness, experimental_readRawConfig } from 'wrangler'
import {
  accountPath,
  eventsPath,
  keepAlive,
  maximumBodyLength,
  maximumClientMessageLength,
  maximumEventsLength,
  minimumCountedLength,
  parseClientMessage,
  signInAgainMessage,
} from '../src/protocol'
import { type Member, relayFetch, signedInMember } from './accounts-client'
import { connect, type Peer, randomId } from './relay-client'

const root = resolve(import.meta.dirname, '..')

async function joined(
  baseUrl: URL,
  member: Member,
  walletId: string,
  token: string,
  after = 0,
): Promise<Peer> {
  const peer = await connect(baseUrl, walletId)

  peer.send({ type: 'join', token, after, account: member.account, session: member.session })
  await waitForReady(peer)

  return peer
}

async function waitForReady(peer: Peer): Promise<void> {
  for (let count = 1; ; count += 1) {
    const messages = await peer.waitFor(count)

    if (messages.at(-1)?.type === 'ready') return
  }
}

function bodies(peer: Peer): string[] {
  return peer.received.flatMap((message) => (message.type === 'message' ? [message.body] : []))
}

// The name the relay gave the socket's account in the wallet when it joined.
function authorOf(peer: Peer): string {
  const ready = peer.received.find((message) => message.type === 'ready')

  if (ready?.type !== 'ready') throw new Error('The socket has not joined')

  return ready.author
}

describe('relay', () => {
  const server = createTestHarness({ root, workers: [{ configPath: './wrangler.jsonc' }] })
  let baseUrl: URL
  let alice: Member
  let bob: Member

  beforeAll(async () => {
    baseUrl = (await server.listen()).url
    alice = await signedInMember(baseUrl)
    bob = await signedInMember(baseUrl)
  })

  afterAll(() => server.close())

  it('answers only WebSocket upgrades on an events path', async () => {
    const missing = await server.fetch('/events/short')
    const upgradeRequired = await server.fetch(eventsPath(randomId(16)))

    expect(missing.status).toBe(404)
    expect(upgradeRequired.status).toBe(426)
    expect(upgradeRequired.headers.get('Cache-Control')).toBe('no-store')
    expect(upgradeRequired.headers.get('Content-Security-Policy')).toBe(
      "default-src 'none'; frame-ancestors 'none'",
    )
    expect(upgradeRequired.headers.get('Referrer-Policy')).toBe('no-referrer')
    expect(upgradeRequired.headers.get('X-Content-Type-Options')).toBe('nosniff')
  })

  // The runtime itself refuses a WebSocket upgrade by any other method, with a 400.
  it('answers any method but GET on an events path as an unknown route', async () => {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      expect((await server.fetch(eventsPath(randomId(16)), { method })).status).toBe(404)
    }
  })

  it('answers the keepalive ping of an open socket, even before a join', async () => {
    const url = new URL(eventsPath(randomId(16)), baseUrl)

    url.protocol = 'ws:'

    const socket = new WebSocket(url)

    await new Promise((resolve) => socket.addEventListener('open', resolve))

    const answer = new Promise<string>((resolve) =>
      socket.addEventListener('message', (event) => resolve(String(event.data))),
    )

    socket.send(keepAlive.request)
    expect(await answer).toBe(keepAlive.response)
    socket.close()
  })

  it('sends every post to every member in order, with who posted it, and the backlog after a sequence', async () => {
    const walletId = randomId(16)
    const token = randomId(32)
    const first = await joined(baseUrl, alice, walletId, token)
    const second = await joined(baseUrl, bob, walletId, token)

    first.send({ type: 'post', body: 'one' })
    await first.waitFor(2)
    second.send({ type: 'post', body: 'two' })
    await first.waitFor(3)
    await second.waitFor(3)

    expect(bodies(first)).toEqual(['one', 'two'])
    expect(bodies(second)).toEqual(['one', 'two'])

    const later = await joined(baseUrl, alice, walletId, token, 1)

    expect(later.received).toEqual([
      { type: 'message', sequence: 2, author: authorOf(second), body: 'two' },
      { type: 'ready', author: authorOf(first) },
    ])
    expect(first.received[1]).toMatchObject({ author: authorOf(first) })

    for (const peer of [first, second, later]) peer.close()
  })

  it('keeps posts when the sender leaves the wallet right after sending', async () => {
    const walletId = randomId(16)
    const token = randomId(32)
    const observer = await joined(baseUrl, alice, walletId, token)
    const sender = await joined(baseUrl, bob, walletId, token)

    sender.send({ type: 'post', body: 'first' })
    sender.send({ type: 'post', body: 'second' })
    sender.close()
    await observer.waitFor(3)
    expect(bodies(observer)).toEqual(['first', 'second'])

    const later = await joined(baseUrl, bob, walletId, token)

    expect(bodies(later)).toEqual(bodies(observer))
    observer.close()
    later.close()
  })

  it('tells each socket its own author: one per account throughout a wallet, another in each wallet', async () => {
    const walletId = randomId(16)
    const token = randomId(32)
    const first = await joined(baseUrl, alice, walletId, token)
    const again = await joined(baseUrl, alice, walletId, token)
    const second = await joined(baseUrl, bob, walletId, token)
    const elsewhere = await joined(baseUrl, alice, randomId(16), randomId(32))

    second.send({ type: 'post', body: 'posted' })

    expect((await first.waitFor(2))[1]).toMatchObject({ author: authorOf(second) })
    expect(authorOf(first)).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(authorOf(again)).toBe(authorOf(first))
    expect(authorOf(second)).not.toBe(authorOf(first))
    expect(authorOf(elsewhere)).not.toBe(authorOf(first))

    for (const peer of [first, again, second, elsewhere]) peer.close()
  })

  // Members know the wallet's ID, and may guess an account, such as an address that paid it.
  it("names no account by a hash a member can work out from the wallet's ID and the account", async () => {
    const walletId = randomId(16)
    const peer = await joined(baseUrl, alice, walletId, randomId(32))
    const guessed = createHash('sha256')
      .update(`saffron wallet author\n${walletId}\n${alice.account}`)
      .digest()
      .subarray(0, 16)
      .toString('base64url')

    peer.send({ type: 'post', body: 'posted' })

    const [, message] = await peer.waitFor(2)

    expect(message).toMatchObject({ type: 'message', author: authorOf(peer) })
    expect(message).not.toMatchObject({ author: guessed })
    peer.close()
  })

  it('refuses a join without a session of the account', async () => {
    const walletId = randomId(16)
    const stranger = await connect(baseUrl, walletId)

    stranger.send({
      type: 'join',
      token: randomId(32),
      after: 0,
      account: alice.account,
      session: bob.session,
    })

    expect(await stranger.waitFor(1)).toEqual([{ type: 'error', message: signInAgainMessage }])
    expect((await stranger.closed).code).toBe(1008)
  })

  it('tells the sender its post was not saved when a recipient session check fails', async () => {
    const member = await signedInMember(baseUrl)
    const walletId = randomId(16)
    const token = randomId(32)
    const sender = await joined(baseUrl, alice, walletId, token)
    const recipient = await joined(baseUrl, member, walletId, token)
    const storage = await server.getWorker().getDurableObjectStorage('ACCOUNTS', {
      name: member.account,
    })
    const message = 'The relay could not check wallet sessions. Your message was not saved.'

    // Make the recipient's account RPC throw instead of reporting an expired session.
    await storage.exec('ALTER TABLE sessions RENAME COLUMN expires_at TO unavailable')
    try {
      sender.send({ type: 'post', body: 'lost' })
      expect((await sender.waitFor(2))[1]).toEqual({ type: 'error', message })
      expect(await sender.closed).toEqual({ code: 1011, reason: message })
    } finally {
      await storage.exec('ALTER TABLE sessions RENAME COLUMN unavailable TO expires_at')
    }

    recipient.send({ type: 'post', body: 'kept' })
    await recipient.waitFor(2)
    expect(bodies(recipient)).toEqual(['kept'])
    const later = await joined(baseUrl, alice, walletId, token)

    expect(bodies(later)).toEqual(['kept'])
    later.close()
    recipient.close()
  })

  it('refuses a post after sign-out and leaves it out of the wallet history', async () => {
    const member = await signedInMember(baseUrl)
    const walletId = randomId(16)
    const token = randomId(32)
    const peer = await joined(baseUrl, member, walletId, token)
    const signedOut = await relayFetch(baseUrl, accountPath(member.account, 'sessions'), {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${member.session}` },
    })

    expect(signedOut.status).toBe(204)
    peer.send({ type: 'post', body: 'late' })
    expect((await peer.waitFor(2))[1]).toEqual({ type: 'error', message: signInAgainMessage })
    expect((await peer.closed).code).toBe(1008)

    const next = await joined(baseUrl, alice, walletId, token)

    expect(bodies(next)).toEqual([])
    next.close()
  })

  it('ends delivery on expiry and keeps other sockets in order as another joins', async () => {
    const member = await signedInMember(baseUrl)
    const walletId = randomId(16)
    const token = randomId(32)
    const expired = await joined(baseUrl, member, walletId, token)
    const first = await joined(baseUrl, alice, walletId, token)
    const second = await joined(baseUrl, alice, walletId, token)
    const joining = await connect(baseUrl, walletId)
    const storage = await server.getWorker().getDurableObjectStorage('ACCOUNTS', {
      name: member.account,
    })

    await storage.exec('UPDATE sessions SET expires_at = 0')
    first.send({ type: 'post', body: 'one' })
    joining.send({ type: 'join', token, after: 0, account: bob.account, session: bob.session })
    first.send({ type: 'post', body: 'two' })
    expect((await expired.waitFor(2))[1]).toEqual({ type: 'error', message: signInAgainMessage })
    expect((await expired.closed).code).toBe(1008)

    for (const peer of [first, second, joining]) {
      await peer.waitFor(3)
      expect(bodies(peer)).toEqual(['one', 'two'])
      peer.close()
    }
  })

  it('refuses a token that is not the one the wallet was claimed with', async () => {
    const walletId = randomId(16)

    ;(await joined(baseUrl, alice, walletId, randomId(32))).close()

    const stranger = await connect(baseUrl, walletId)

    stranger.send({
      type: 'join',
      token: randomId(32),
      after: 0,
      account: bob.account,
      session: bob.session,
    })

    expect(await stranger.waitFor(1)).toEqual([
      { type: 'error', message: "This link doesn't match" },
    ])
    expect((await stranger.closed).code).toBe(1008)
  })

  it('refuses a post before joining, messages it cannot read, and a body over the limit', async () => {
    const walletId = randomId(16)
    const early = await connect(baseUrl, walletId)

    early.send({ type: 'post', body: 'early' })

    expect(await early.waitFor(1)).toEqual([{ type: 'error', message: 'Join before posting' }])

    const member = await joined(baseUrl, alice, walletId, randomId(32))

    member.send({ type: 'post', body: 'not base64url!' })

    expect((await member.waitFor(2))[1]).toEqual({
      type: 'error',
      message: 'The relay could not read that message',
    })
    expect((await member.closed).code).toBe(1008)

    const oversized = await joined(baseUrl, alice, randomId(16), randomId(32))

    oversized.send({ type: 'post', body: 'a'.repeat(maximumBodyLength + 1) })

    expect((await oversized.waitFor(2))[1]).toEqual({
      type: 'error',
      message: 'The relay could not read that message',
    })

    const padded = `{"type":"post","body":"a"${' '.repeat(maximumClientMessageLength)}}`

    expect(parseClientMessage(padded)).toBeNull()
  })

  it('refuses a post once the wallet is full', async () => {
    const member = await joined(baseUrl, alice, randomId(16), randomId(32))
    const body = 'a'.repeat(maximumBodyLength)
    const fits = maximumEventsLength / maximumBodyLength

    for (let count = 0; count < fits; count += 1) member.send({ type: 'post', body })

    await member.waitFor(fits + 1)
    member.send({ type: 'post', body: 'b' })

    expect((await member.waitFor(fits + 2)).at(-1)).toEqual({
      type: 'error',
      message: 'This wallet is full',
    })
  })

  // Counted by its length alone, a one-character body would let the cap hold millions of events,
  // each one a row the wallet keeps and a message every join replays.
  it('counts a short body as 256 characters towards a full wallet', async () => {
    const member = await joined(baseUrl, alice, randomId(16), randomId(32))
    const whole = maximumEventsLength / maximumBodyLength - 1
    const lengths = [
      ...Array<number>(whole).fill(maximumBodyLength),
      maximumBodyLength - minimumCountedLength,
    ]

    for (const length of lengths) member.send({ type: 'post', body: 'a'.repeat(length) })

    member.send({ type: 'post', body: 'b' })
    member.send({ type: 'post', body: 'b' })

    const received = await member.waitFor(lengths.length + 3)

    expect(received.at(-2)).toMatchObject({ type: 'message', body: 'b' })
    expect(received.at(-1)).toEqual({ type: 'error', message: 'This wallet is full' })
  })
})

describe('a wallet at the relay', () => {
  const server = createTestHarness({
    root,
    workers: [{ configPath: './wrangler.jsonc', vars: { EMPTY_WALLET_SECONDS: 1 } }],
  })
  let baseUrl: URL
  let member: Member

  beforeAll(async () => {
    baseUrl = (await server.listen()).url
    member = await signedInMember(baseUrl)
  })

  afterAll(() => server.close())

  it('is deleted, and its members disconnected, once it has stayed empty that long', async () => {
    const walletId = randomId(16)
    const peer = await joined(baseUrl, member, walletId, randomId(32))

    expect(await peer.closed).toEqual({ code: 1000, reason: 'This link expired' })

    const newcomer = await joined(baseUrl, member, walletId, randomId(32))

    // Claimed afresh, the wallet names its members afresh too.
    expect(newcomer.received).toEqual([{ type: 'ready', author: expect.any(String) }])
    expect(authorOf(newcomer)).not.toBe(authorOf(peer))
    newcomer.close()
  })

  it('keeps the claim and authors when expiry meets the first post during its session check', async () => {
    const { rawConfig } = experimental_readRawConfig({ config: resolve(root, 'wrangler.jsonc') })
    const expiring = createTestHarness({
      root,
      workers: [{ config: { ...rawConfig, main: 'test/expiry-worker.ts' } }],
    })

    try {
      const { url } = await expiring.listen()
      const account = await signedInMember(url)
      const walletId = randomId(16)
      const token = randomId(32)
      const peer = await joined(url, account, walletId, token)
      const storage = await expiring.getWorker().getDurableObjectStorage('WALLETS', {
        name: walletId,
      })

      peer.send({ type: 'post', body: 'first' })
      await Promise.race([peer.waitFor(2), peer.closed])
      // Check before another join could claim the wallet again.
      expect(await storage.exec('SELECT 1 FROM claim')).toHaveLength(1)
      const later = await joined(url, account, walletId, token)

      expect(bodies(later)).toEqual(['first'])
      expect(authorOf(later)).toBe(authorOf(peer))
      expect(bodies(peer)).toEqual(['first'])
      later.close()
      peer.close()
    } finally {
      await expiring.close()
    }
  })

  it('is kept for good once someone posts', async () => {
    const walletId = randomId(16)
    const token = randomId(32)
    const peer = await joined(baseUrl, member, walletId, token)

    peer.send({ type: 'post', body: 'kept' })
    await peer.waitFor(2)

    const later = new Promise<'open'>((done) => setTimeout(() => done('open'), 2000))

    expect(await Promise.race([peer.closed, later])).toBe('open')

    const newcomer = await joined(baseUrl, member, walletId, token)

    expect(bodies(newcomer)).toEqual(['kept'])
    newcomer.close()
    peer.close()
  })
})
