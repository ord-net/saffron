import { schnorr } from '@noble/curves/secp256k1.js'
import { hex } from '@scure/base'
import { describe, expect, it } from 'vitest'
import {
  accountId,
  addressAccount,
  expiredSignInMessage,
  futureSignInMessage,
  newSignInChallenge,
  notAnAddressMessage,
  type PortalAccount,
  parseAccountId,
  parseSignInText,
  signBip322Simple,
  signInExpiresAt,
  signInProblem,
  signInText,
  signInWindowSeconds,
  signLegacyMessage,
  signSignIn,
  verifySignIn,
} from '../src'
import { keys, network } from './wallet-fixtures'

const origin = 'https://portal.saffron.money'
const now = Date.parse('2026-11-05T12:00:00.000Z')
const text = signInText(newSignInChallenge(origin, now))
const privateKey = keys.ordinals.privateKey
const saffron: PortalAccount = {
  kind: 'saffron',
  publicKey: hex.encode(schnorr.getPublicKey(privateKey)),
}

describe('sign-in text', () => {
  it('keeps the sign-in format older wallets recognize when ending other sessions', () => {
    const challenge = newSignInChallenge(origin, now, true)
    const endingOthers = signInText(challenge)

    expect(endingOthers.split('\n')).toEqual([
      'Sign in to the Saffron portal',
      '',
      `Portal: ${origin} (sign out other sessions)`,
      `Nonce: ${challenge.nonce}`,
      `Issued: ${new Date(now).toISOString()}`,
    ])
    expect(parseSignInText(endingOthers)).toEqual(challenge)
  })

  it('reads back exactly what it writes', () => {
    const challenge = parseSignInText(text)

    expect(challenge).toMatchObject({ origin, issuedAt: now })
    expect(text).toContain(`Portal: ${origin}`)
    expect(parseSignInText(`${text}\n`)).toBeNull()
    expect(parseSignInText(text.replace('Nonce: ', 'Nonce:  '))).toBeNull()
    expect(
      parseSignInText(text.replace('2026-11-05T12:00:00.000Z', '2026-11-05T12:00:00Z')),
    ).toBeNull()
  })

  it('refuses another portal, an expired sign-in and one from the future', () => {
    const challenge = newSignInChallenge(origin, now)

    expect(signInProblem(challenge, origin, now)).toBeNull()
    expect(signInProblem(challenge, 'https://other.example', now)).toContain(origin)
    expect(signInExpiresAt(challenge)).toBe(now + signInWindowSeconds * 1000)
    expect(signInProblem(challenge, origin, signInExpiresAt(challenge) - 1)).toBeNull()
    expect(signInProblem(challenge, origin, signInExpiresAt(challenge))).toBe(expiredSignInMessage)
    expect(signInProblem(challenge, origin, now - 61_000)).toBe(futureSignInMessage)
  })
})

describe('verifySignIn', () => {
  it("checks a Saffron key's signature", () => {
    const signature = signSignIn(text, privateKey)
    const other: PortalAccount = {
      kind: 'saffron',
      publicKey: hex.encode(schnorr.getPublicKey(keys.receive.privateKey)),
    }

    expect(verifySignIn(saffron, text, signature)).toBe(true)
    expect(verifySignIn(saffron, `${text}.`, signature)).toBe(false)
    expect(verifySignIn(other, text, signature)).toBe(false)
    expect(verifySignIn(saffron, text, 'not a signature')).toBe(false)
  })

  it("checks an address's legacy or BIP322 signature", () => {
    const legacy = addressAccount(keys.legacy.address)
    const segwit = addressAccount(keys.receive.address)

    expect(verifySignIn(legacy, text, signLegacyMessage(text, keys.legacy.privateKey))).toBe(true)
    expect(
      verifySignIn(
        segwit,
        text,
        signBip322Simple({
          message: text,
          address: keys.receive.address,
          privateKey: keys.receive.privateKey,
          network,
        }),
      ),
    ).toBe(true)
    expect(verifySignIn(segwit, text, signLegacyMessage(text, keys.legacy.privateKey))).toBe(false)
  })
})

describe('accounts', () => {
  it('names each account so it reads back the same', () => {
    const address = addressAccount(keys.receive.address.toUpperCase())

    expect(address).toEqual({ kind: 'address', address: keys.receive.address })
    expect(parseAccountId(accountId(address))).toEqual(address)
    expect(parseAccountId(accountId(saffron))).toEqual(saffron)
    expect(parseAccountId(`address-${keys.receive.address.toUpperCase()}`)).toBeNull()
    expect(parseAccountId('saffron-00')).toBeNull()
    expect(parseAccountId('someone')).toBeNull()
    expect(() => addressAccount('not an address')).toThrow(notAnAddressMessage)
  })
})
