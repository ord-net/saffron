import { signal } from '@preact/signals'
import { fingerprintPattern, isCount, parseAccountId } from '@saffron/core'
import { isSession } from '@saffron/relay/protocol'

export type PortalSession = {
  account: string
  session: string
  expiresAt: number
  listKey: string | null // a Saffron account's wallet list key, base64url
  fingerprint: string | null // master key fingerprint (Saffron or Ledger), kept locally for the top bar
}

export const signInFirstMessage = 'Sign in first.'

const storageKey = 'saffron-portal-session'
const listKeyPattern = /^[A-Za-z0-9_-]{43}$/

// The signed-in account, kept in this browser until it signs out or the relay ends the session.
export const currentSession = signal<PortalSession | null>(storedSession())

type SignOutStatus = { browserFailed: boolean; relay: 'pending' | 'failed' | null }
export const signOutStatus = signal<SignOutStatus | null>(null)

export function signedInSession(): PortalSession {
  if (!currentSession.value) throw new Error(signInFirstMessage)

  return currentSession.value
}

// Work that takes a while goes by the session that asked for it, and shows what it made only to
// that session: the tab may be signed out, or signed in as another account, by the time it ends.
export function requireStillSignedIn(session: PortalSession): void {
  if (currentSession.value?.session !== session.session) throw new Error(signInFirstMessage)
}

// Signing in with Saffron is what makes Saffron trust this portal.
export function signedInWithSaffron(): boolean {
  const session = currentSession.value

  return session !== null && parseAccountId(session.account)?.kind === 'saffron'
}

export function startSession(session: PortalSession): void {
  localStorage.setItem(storageKey, JSON.stringify(session))
  signOutStatus.value = null
  currentSession.value = session
}

type EndListener = (ended: PortalSession) => void
const endListeners = new Set<EndListener>()

// What this tab keeps for the signed-in account goes with its session, however it ends.
export function onSessionEnd(listener: EndListener): void {
  endListeners.add(listener)
}

// Only the session that ended: another tab may have signed in again since.
export function endSession(
  ended: PortalSession,
  relay: SignOutStatus['relay'] = null,
): SignOutStatus | null {
  const current = currentSession.value?.session === ended.session
  let failed = false

  if (current) currentSession.value = null

  // If one cleanup fails, the others still have to run.
  function clear(listener: EndListener) {
    try {
      listener(ended)
    } catch {
      failed = true
    }
  }

  clear(() => {
    if (storedSession()?.session === ended.session) localStorage.removeItem(storageKey)
  })
  if (!current) return null

  for (const listener of endListeners) clear(listener)
  signOutStatus.value = { browserFailed: failed, relay }

  return signOutStatus.value
}

// Every tab shares this browser's storage, so a session another tab signed out, or the relay ended
// there, ends in this tab too. A sign-in in another tab leaves this tab's session as it is: both
// stay good at the relay. A page the browser kept while its tab was at another site hears none of
// that, so shown again on Back it keeps its session only while the storage still holds that one.
export function followOtherTabs(): void {
  window.addEventListener('storage', (event) => {
    if (event.key === storageKey && event.newValue === null) endRemovedSession(event.oldValue)
  })
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) endUnstoredSession()
  })
}

function endUnstoredSession(): void {
  const session = currentSession.value

  if (session && storedSession()?.session !== session.session) endSession(session)
}

export function endRemovedSession(removed: string | null): void {
  const session = currentSession.value
  const ended = parsePortalSession(JSON.parse(removed ?? 'null'))

  if (session && ended?.session === session.session) endSession(session)
}

// The session kept in this browser, which may be another tab's since.
export function storedSession(): PortalSession | null {
  const parsed = parsePortalSession(JSON.parse(localStorage.getItem(storageKey) ?? 'null'))

  if (parsed && parsed.expiresAt > Date.now()) return parsed

  // One that expired goes, with the list key it holds.
  localStorage.removeItem(storageKey)

  return null
}

function parsePortalSession(value: unknown): PortalSession | null {
  if (typeof value !== 'object' || value === null) return null

  const { account, session, expiresAt, listKey, fingerprint } = value as Record<string, unknown>

  if (typeof account !== 'string' || !isSession(session) || !isCount(expiresAt)) return null

  const parsed = parseAccountId(account)

  if (!parsed) return null

  if (parsed.kind === 'saffron') {
    if (typeof listKey !== 'string' || !listKeyPattern.test(listKey)) return null
    if (typeof fingerprint !== 'string' || !fingerprintPattern.test(fingerprint)) return null

    return { account, session, expiresAt, listKey, fingerprint }
  }

  if (listKey !== null) return null
  if (
    fingerprint !== undefined &&
    fingerprint !== null &&
    (typeof fingerprint !== 'string' || !fingerprintPattern.test(fingerprint))
  ) {
    return null
  }

  return { account, session, expiresAt, listKey: null, fingerprint: fingerprint ?? null }
}
