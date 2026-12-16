import { accountId, addressAccount, newSignInChallenge, signInText } from '@saffron/core'
import { portalOrigin } from '../config'
import type { SignedIn, Signer } from '../signers/signer'
import { deleteSession, postSignIn } from './account-api'
import { keepSaffronWallets } from './saffron-wallets'
import { endSession, type PortalSession, signOutStatus, startSession } from './session'

// What the signing wallet shows, fresh for each sign-in, for this portal alone.
export function freshSignInText(signOutOthers = false): string {
  return signInText(newSignInChallenge(portalOrigin(), Date.now(), signOutOthers))
}

export async function signInWith(signer: Signer, signOutOthers = false): Promise<void> {
  const text = freshSignInText(signOutOthers)

  await finishSignIn(text, await signer.signIn(text))
}

// Any wallet that signs messages: the person signs the text there and pastes the signature.
export async function signInWithSignature(
  text: string,
  address: string,
  signature: string,
): Promise<void> {
  await finishSignIn(text, {
    account: accountId(addressAccount(address.trim())),
    signature: signature.trim(),
    listKey: null,
    fingerprint: null,
    saffronWallets: [],
  })
}

async function finishSignIn(
  text: string,
  { account, signature, listKey, fingerprint, saffronWallets }: SignedIn,
): Promise<void> {
  const { session, expiresAt } = await postSignIn(account, text, signature)

  keepSaffronWallets(account, saffronWallets)
  startSession({ account, session, expiresAt, listKey, fingerprint })
}

// End this tab's session before asking the relay. A late answer belongs only to this sign-out.
export function signOut(session: PortalSession): Promise<void> {
  const status = endSession(session, 'pending')
  const ending = deleteSession(session)

  function answered(relay: 'failed' | null) {
    if (status && signOutStatus.value === status) signOutStatus.value = { ...status, relay }
  }

  ending.then(
    () => answered(null),
    () => answered('failed'),
  )

  return ending
}
