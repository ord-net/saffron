import { schnorr } from '@noble/curves/secp256k1.js'
import { base64, base64urlnopad, hex } from '@scure/base'
import { parseAddress } from '../addresses/parse'
import { networks } from '../networks'
import { verifyMessageForAddress } from './address-message'
import { labelledValue } from './labelled-lines'

// Who signs in to the portal: a key Saffron makes for it (`portalKeys`), or any wallet's address.
export type PortalAccount =
  | { kind: 'saffron'; publicKey: string } // x-only, hex
  | { kind: 'address'; address: string }

export type SignInChallenge = {
  origin: string
  nonce: string // 16 random bytes, base64url
  issuedAt: number // milliseconds
  signOutOthers: boolean
}

export const signInWindowSeconds = 300
// The longest sign-in text, signature or member statement the relay or a wallet reads.
export const maximumPortalTextLength = 1_000
export const expiredSignInMessage = 'This sign-in expired. Sign in again.'
export const futureSignInMessage =
  "This sign-in was written ahead of this computer's clock. Check the clock and sign in again."
export const notAnAddressMessage = 'Enter a Bitcoin address of the wallet that signs.'

const title = 'Sign in to the Saffron portal'
// Keep the five-line format. Older extensions still recognize a sign-in and refuse the
// annotated origin, even when a site asks them to sign it as an ordinary message.
const signOutSuffix = ' (sign out other sessions)'
const signInTag = 'saffron/portal-sign-in'
const clockSkewSeconds = 60
const nonceBytes = 16
const noncePattern = /^[A-Za-z0-9_-]{22}$/
const publicKeyPattern = /^[0-9a-f]{64}$/
const saffronPrefix = 'saffron-'
const addressPrefix = 'address-'

export function newSignInChallenge(
  origin: string,
  now: number,
  signOutOthers = false,
): SignInChallenge {
  const nonce = base64urlnopad.encode(crypto.getRandomValues(new Uint8Array(nonceBytes)))

  return { origin, nonce, issuedAt: now, signOutOthers }
}

// The text every wallet signs, so a person reading it on any device sees which portal asks.
export function signInText({ origin, nonce, issuedAt, signOutOthers }: SignInChallenge): string {
  return [
    title,
    '',
    `Portal: ${origin}${signOutOthers ? signOutSuffix : ''}`,
    `Nonce: ${nonce}`,
    `Issued: ${new Date(issuedAt).toISOString()}`,
  ].join('\n')
}

export function parseSignInText(text: string): SignInChallenge | null {
  const [heading, blank, portal, nonce, issued, ...rest] = text.split('\n')

  if (heading !== title || blank !== '' || rest.length > 0) return null

  const portalValue = labelledValue(portal, 'Portal')
  if (!portalValue) return null

  const signOutOthers = portalValue.endsWith(signOutSuffix)
  const origin = signOutOthers ? portalValue.slice(0, -signOutSuffix.length) : portalValue
  const nonceValue = labelledValue(nonce, 'Nonce')
  const issuedAt = Date.parse(labelledValue(issued, 'Issued') ?? '')

  if (!origin || !nonceValue || !noncePattern.test(nonceValue) || !Number.isFinite(issuedAt)) {
    return null
  }

  const challenge = { origin, nonce: nonceValue, issuedAt, signOutOthers }

  return signInText(challenge) === text ? challenge : null
}

// When a portal stops taking the text. A server keeps each nonce it took until then, so the text
// can't sign in twice.
export function signInExpiresAt(challenge: SignInChallenge): number {
  return challenge.issuedAt + signInWindowSeconds * 1000
}

// Why a portal at this origin refuses the sign-in now, if it does.
export function signInProblem(
  challenge: SignInChallenge,
  origin: string,
  now: number,
): string | null {
  if (challenge.origin !== origin) return `This sign-in is for ${challenge.origin}, not ${origin}.`
  if (challenge.issuedAt - now > clockSkewSeconds * 1000) return futureSignInMessage
  if (now >= signInExpiresAt(challenge)) return expiredSignInMessage

  return null
}

export function signSignIn(text: string, privateKey: Uint8Array): string {
  return base64.encode(schnorr.sign(signInHash(text), privateKey))
}

export function verifySignIn(account: PortalAccount, text: string, signature: string): boolean {
  if (account.kind === 'saffron') return verifiesSaffronKey(account.publicKey, text, signature)

  return addressNetworks(account.address).some((network) =>
    verifyMessageForAddress({ message: text, signature, address: account.address, network }),
  )
}

export function accountId(account: PortalAccount): string {
  return account.kind === 'saffron'
    ? `${saffronPrefix}${account.publicKey}`
    : `${addressPrefix}${account.address}`
}

export function parseAccountId(id: string): PortalAccount | null {
  if (id.startsWith(saffronPrefix)) {
    const publicKey = id.slice(saffronPrefix.length)

    return publicKeyPattern.test(publicKey) ? { kind: 'saffron', publicKey } : null
  }

  if (!id.startsWith(addressPrefix)) return null

  const address = id.slice(addressPrefix.length)
  const [network] = addressNetworks(address)

  if (!network || parseAddress(address, network).address !== address) return null

  return { kind: 'address', address }
}

// An address account, its address written as the network writes it.
export function addressAccount(address: string): PortalAccount {
  const [network] = addressNetworks(address)

  if (!network) throw new Error(notAnAddressMessage)

  return { kind: 'address', address: parseAddress(address, network).address }
}

function verifiesSaffronKey(publicKey: string, text: string, signature: string): boolean {
  try {
    return schnorr.verify(base64.decode(signature), signInHash(text), hex.decode(publicKey))
  } catch {
    return false
  }
}

function signInHash(text: string): Uint8Array {
  return schnorr.utils.taggedHash(signInTag, new TextEncoder().encode(text))
}

// Regtest's legacy addresses read as testnet ones too, and either reads the same script.
function addressNetworks(address: string) {
  return Object.values(networks).filter((network) => {
    try {
      parseAddress(address, network)

      return true
    } catch {
      return false
    }
  })
}
