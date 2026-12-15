import { ChainRequestError, fetchWithoutRedirects } from '@saffron/chain'
import {
  type AccountRoute,
  accountPath,
  type ListWriteAnswer,
  parseListVersion,
  parseObject,
  parseSignInAnswer,
  parseWalletList,
  type SignInAnswer,
  type WalletList,
  type WalletListWrite,
} from '@saffron/relay/protocol'
import { relayOrigin } from '../config'
import { unreachableRelayMessage, unreadableRelayMessage } from '../relay-messages'
import { endSession, type PortalSession } from './session'

export async function postSignIn(
  account: string,
  text: string,
  signature: string,
): Promise<SignInAnswer> {
  const answer = await call(account, 'sessions', { method: 'POST', body: { text, signature } })

  return readable(parseSignInAnswer(await answer.text()))
}

// The sign-in page shows before the relay answers, so the request outlives a tab closed by then.
export async function deleteSession(session: PortalSession): Promise<void> {
  await call(session.account, 'sessions', { method: 'DELETE', session, keepalive: true })
}

export async function readWalletList(session: PortalSession): Promise<WalletList> {
  const answer = await call(session.account, 'wallets', { method: 'GET', session })

  return readable(parseWalletList(await answer.text()))
}

// A list written since this one was read comes back, for the change to go on top of.
export async function writeWalletList(
  session: PortalSession,
  write: WalletListWrite,
): Promise<ListWriteAnswer> {
  const answer = await call(session.account, 'wallets', { method: 'PUT', session, body: write })
  const text = await answer.text()

  if (answer.status === 409) return { ok: false, current: readable(parseWalletList(text)) }

  return { ok: true, version: readable(parseListVersion(text)) }
}

type CallOptions = {
  method: 'GET' | 'PUT' | 'POST' | 'DELETE'
  session?: PortalSession
  body?: unknown
  keepalive?: boolean
}

// The relay ends a session it no longer knows, so the portal asks to sign in again.
async function call(
  account: string,
  part: AccountRoute['part'],
  { method, session, body, keepalive }: CallOptions,
): Promise<Response> {
  const url = new URL(accountPath(account, part), relayOrigin()).href
  const headers: Record<string, string> = session
    ? { Authorization: `Bearer ${session.session}` }
    : {}
  let answer: Response

  try {
    answer = await fetchWithoutRedirects(url, {
      method,
      cache: 'no-store',
      headers,
      ...(keepalive ? { keepalive } : {}),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  } catch (error) {
    if (error instanceof ChainRequestError) throw new Error(error.message)

    throw new Error(unreachableRelayMessage)
  }

  if (answer.ok || (method === 'PUT' && answer.status === 409)) return answer

  const { error } = parseObject(await answer.text()) ?? {}

  if (session && answer.status === 401) endSession(session)

  throw new Error(typeof error === 'string' ? error : unreadableRelayMessage)
}

function readable<Value>(value: Value | null): Value {
  if (value === null) throw new Error(unreadableRelayMessage)

  return value
}
