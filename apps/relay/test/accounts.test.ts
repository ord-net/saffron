import { resolve } from 'node:path'
import {
  expiredSignInMessage,
  newSignInChallenge,
  signInText,
  signInWindowSeconds,
  signSignIn,
} from '@saffron/core'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createTestHarness } from 'wrangler'
import {
  accountPath,
  maximumSignInRequestBytes,
  maximumWalletListRequestBytes,
  type SignInAnswer,
  signInAgainMessage,
  usedSignInMessage,
  type WalletList,
  wrongSignatureMessage,
} from '../src/protocol'
import {
  type Member,
  newAccount,
  portalOrigin,
  postSignIn,
  relayFetch,
  signedInMember,
  signInBody,
} from './accounts-client'

const root = resolve(import.meta.dirname, '..')

describe('accounts', () => {
  const server = createTestHarness({ root, workers: [{ configPath: './wrangler.jsonc' }] })
  let baseUrl: URL

  beforeAll(async () => {
    baseUrl = (await server.listen()).url
  })

  afterAll(() => server.close())

  function walletsOf(member: Member, init: RequestInit = {}): Promise<Response> {
    return relayFetch(baseUrl, accountPath(member.account, 'wallets'), {
      ...init,
      headers: { Authorization: `Bearer ${member.session}` },
    })
  }

  async function errorOf(answer: Response): Promise<string> {
    return ((await answer.json()) as { error: string }).error
  }

  it("signs in once with each sign-in text, and only with the account's signature", async () => {
    const { account, privateKey } = newAccount()
    const body = signInBody(privateKey)
    const first = await postSignIn(baseUrl, account, body)

    expect(first.status).toBe(200)
    expect(first.headers.get('Access-Control-Allow-Origin')).toBe(portalOrigin)
    expect(first.headers.get('Cache-Control')).toBe('no-store')
    expect(first.headers.get('Content-Security-Policy')).toBe(
      "default-src 'none'; frame-ancestors 'none'",
    )
    expect(first.headers.get('Referrer-Policy')).toBe('no-referrer')
    expect(first.headers.get('Strict-Transport-Security')).toBe('max-age=31536000')
    expect(first.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(await first.json()).toMatchObject({ session: expect.stringMatching(/^[\w-]{43}$/) })

    const again = await postSignIn(baseUrl, account, body)

    expect(again.status).toBe(401)
    expect(await errorOf(again)).toBe(usedSignInMessage)

    const stranger = newAccount()
    const forged = await postSignIn(baseUrl, account, signInBody(stranger.privateKey))

    expect(await errorOf(forged)).toBe(wrongSignatureMessage)
  })

  it('ends only this account’s other sessions and only on a signed request', async () => {
    const first = await signedInMember(baseUrl)
    const other = await signedInMember(baseUrl)
    const { account, privateKey } = first
    const second = await postSignIn(baseUrl, account, signInBody(privateKey))
    const previous = { ...first, ...((await second.json()) as SignInAnswer) }
    const challenge = newSignInChallenge(portalOrigin, Date.now())
    const text = signInText({ ...challenge, signOutOthers: true })
    const ordinary = signSignIn(signInText(challenge), privateKey)

    expect((await postSignIn(baseUrl, account, { text, signature: ordinary })).status).toBe(401)
    expect((await walletsOf(first)).status).toBe(200)
    expect((await walletsOf(previous)).status).toBe(200)

    const signed = { text, signature: signSignIn(text, privateKey) }
    const response = await postSignIn(baseUrl, account, signed)
    const fresh = { ...first, ...((await response.json()) as SignInAnswer) }

    expect((await walletsOf(first)).status).toBe(401)
    expect((await walletsOf(previous)).status).toBe(401)
    expect((await postSignIn(baseUrl, account, signed)).status).toBe(401)
    expect((await walletsOf(fresh)).status).toBe(200)
    expect((await walletsOf(other)).status).toBe(200)
  })

  it('refuses a sign-in for another portal, or past its window', async () => {
    const { account, privateKey } = newAccount()
    const other = await postSignIn(
      baseUrl,
      account,
      signInBody(privateKey, 'https://other.example'),
    )
    const late = await postSignIn(
      baseUrl,
      account,
      signInBody(privateKey, portalOrigin, Date.now() - 301_000),
    )

    expect(await errorOf(other)).toContain('https://other.example')
    expect(await errorOf(late)).toBe(expiredSignInMessage)
    expect((await postSignIn(baseUrl, account, { text: 'hello' })).status).toBe(400)
    expect((await server.fetch('/accounts/someone/sessions', { method: 'POST' })).status).toBe(404)
  })

  // The first sign-in sets an alarm five minutes off, and the second's text has five seconds left
  // once the first is answered, so a slow first answer doesn't expire it.
  it("drops a sign-in's nonce as its text expires, ahead of an alarm set for later", async () => {
    const { account, privateKey } = newAccount()
    const first = await postSignIn(baseUrl, account, signInBody(privateKey))
    const nearlyExpired = Date.now() - (signInWindowSeconds - 5) * 1000
    const second = await postSignIn(
      baseUrl,
      account,
      signInBody(privateKey, portalOrigin, nearlyExpired),
    )

    expect([first.status, second.status]).toEqual([200, 200])

    const storage = await server.getWorker().getDurableObjectStorage('ACCOUNTS', { name: account })
    const nonces = async () => (await storage.exec('SELECT nonce FROM nonces')).length

    expect(await nonces()).toBe(2)
    await vi.waitFor(async () => expect(await nonces()).toBe(1), { timeout: 15_000, interval: 250 })
  })

  it('keeps a sealed list over the version its writer read', async () => {
    const member = await signedInMember(baseUrl)

    expect(await (await walletsOf(member)).json()).toEqual({ version: 0, body: null })

    const write = (version: number, body: string) =>
      walletsOf(member, { method: 'PUT', body: JSON.stringify({ version, body }) })

    expect(await (await write(0, 'first')).json()).toEqual({ version: 1 })

    const stale = await write(0, 'second')

    expect(stale.status).toBe(409)
    expect(await stale.json()).toEqual({ version: 1, body: 'first' } satisfies WalletList)
    expect((await write(1, 'not base64url!')).status).toBe(400)
    expect(await (await walletsOf(member)).json()).toEqual({ version: 1, body: 'first' })
  })

  it('needs a session of the account, and ends it on sign-out', async () => {
    const member = await signedInMember(baseUrl)
    const other = await signedInMember(baseUrl)

    expect((await walletsOf({ ...member, session: other.session })).status).toBe(401)
    expect((await relayFetch(baseUrl, accountPath(member.account, 'wallets'))).status).toBe(401)

    const signedOut = await relayFetch(baseUrl, accountPath(member.account, 'sessions'), {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${member.session}` },
    })

    expect(signedOut.status).toBe(204)

    const after = await walletsOf(member)

    expect(after.status).toBe(401)
    expect(await errorOf(after)).toBe(signInAgainMessage)
  })

  it('lets the portal ask first, as a browser does before a request with a session', async () => {
    const { account } = newAccount()
    const answer = await relayFetch(baseUrl, accountPath(account, 'wallets'), {
      method: 'OPTIONS',
    })

    expect(answer.status).toBe(204)
    expect(answer.headers.get('Access-Control-Allow-Origin')).toBe(portalOrigin)
    expect(answer.headers.get('Access-Control-Allow-Headers')).toContain('Authorization')
  })

  it('refuses oversized sign-in and wallet-list bodies with 413', async () => {
    const member = await signedInMember(baseUrl)
    const bigSignIn = await relayFetch(baseUrl, accountPath(member.account, 'sessions'), {
      method: 'POST',
      body: 'a'.repeat(maximumSignInRequestBytes + 1),
    })
    const bigList = await walletsOf(member, {
      method: 'PUT',
      body: 'a'.repeat(maximumWalletListRequestBytes + 1),
    })

    expect(bigSignIn.status).toBe(413)
    expect(bigList.status).toBe(413)
    expect(bigSignIn.headers.get('Cache-Control')).toBe('no-store')
    expect(bigList.headers.get('Cache-Control')).toBe('no-store')
  })
})
