import { DurableObject } from 'cloudflare:workers'
import {
  parseAccountId,
  parseSignInText,
  signInExpiresAt,
  signInProblem,
  verifySignIn,
} from '@saffron/core'
import { base64urlnopad } from '@scure/base'
import type { Env } from './env'
import { sha256Hex } from './hashes'
import {
  type ListWriteAnswer,
  type SignInAnswer,
  sessionBytes,
  sessionSeconds,
  unreadableSignInMessage,
  usedSignInMessage,
  type WalletList,
  type WalletListWrite,
  wrongSignatureMessage,
} from './protocol'

export type SignInResult = { ok: true; answer: SignInAnswer } | { ok: false; error: string }

// One account: its sessions, the sign-ins it took, and its sealed list of miniscript wallets, which
// only the account can read. Sessions are kept as their hashes.
export class Account extends DurableObject<Env> {
  constructor(context: DurableObjectState, env: Env) {
    super(context, env)
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS sessions (session_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS nonces (nonce TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS wallet_list (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL, body TEXT NOT NULL);
    `)
  }

  // Every await comes before the nonce is checked, so two sign-ins with one nonce can't both pass.
  async signIn(accountId: string, text: string, signature: string): Promise<SignInResult> {
    const account = parseAccountId(accountId)
    const challenge = parseSignInText(text)

    if (!account || !challenge) return { ok: false, error: unreadableSignInMessage }

    const session = base64urlnopad.encode(crypto.getRandomValues(new Uint8Array(sessionBytes)))
    const sessionHash = await sha256Hex(session)
    const now = Date.now()
    const problem =
      signInProblem(challenge, this.env.PORTAL_ORIGIN, now) ??
      (this.nonceUsed(challenge.nonce) ? usedSignInMessage : null) ??
      signatureProblem(() => verifySignIn(account, text, signature))

    if (problem) return { ok: false, error: problem }

    const expiresAt = now + sessionSeconds * 1000
    const nonceExpiresAt = signInExpiresAt(challenge)

    this.sql.exec(
      'INSERT INTO nonces (nonce, expires_at) VALUES (?, ?)',
      challenge.nonce,
      nonceExpiresAt,
    )
    if (challenge.signOutOthers) this.sql.exec('DELETE FROM sessions')
    this.sql.exec(
      'INSERT INTO sessions (session_hash, expires_at) VALUES (?, ?)',
      sessionHash,
      expiresAt,
    )

    // The alarm already set may be a session's end, a month away.
    const alarm = await this.ctx.storage.getAlarm()

    if (alarm === null || alarm > nonceExpiresAt) await this.ctx.storage.setAlarm(nonceExpiresAt)

    return { ok: true, answer: { session, expiresAt } }
  }

  hasSession(sessionHash: string): boolean {
    return (
      this.sql
        .exec(
          'SELECT 1 FROM sessions WHERE session_hash = ? AND expires_at > ?',
          sessionHash,
          Date.now(),
        )
        .toArray().length > 0
    )
  }

  signOut(sessionHash: string): void {
    this.sql.exec('DELETE FROM sessions WHERE session_hash = ?', sessionHash)
  }

  readList(sessionHash: string): WalletList | null {
    return this.hasSession(sessionHash) ? this.list() : null
  }

  // Only over the version the writer read, so two browsers can't drop each other's wallets.
  writeList(sessionHash: string, write: WalletListWrite): ListWriteAnswer | null {
    if (!this.hasSession(sessionHash)) return null

    const current = this.list()

    if (current.version !== write.version) return { ok: false, current }

    const version = current.version + 1

    this.sql.exec(
      'INSERT OR REPLACE INTO wallet_list (id, version, body) VALUES (1, ?, ?)',
      version,
      write.body,
    )

    return { ok: true, version }
  }

  override async alarm(): Promise<void> {
    const now = Date.now()

    this.sql.exec('DELETE FROM sessions WHERE expires_at <= ?', now)
    this.sql.exec('DELETE FROM nonces WHERE expires_at <= ?', now)

    const { next } = this.sql
      .exec<{ next: number | null }>(
        'SELECT MIN(expires_at) AS next FROM (SELECT expires_at FROM sessions UNION ALL SELECT expires_at FROM nonces)',
      )
      .one()

    if (next !== null) await this.ctx.storage.setAlarm(next)
  }

  private get sql(): SqlStorage {
    return this.ctx.storage.sql
  }

  private nonceUsed(nonce: string): boolean {
    return this.sql.exec('SELECT 1 FROM nonces WHERE nonce = ?', nonce).toArray().length > 0
  }

  private list(): WalletList {
    const row = this.sql
      .exec<{ version: number; body: string }>('SELECT version, body FROM wallet_list')
      .toArray()[0]

    return row ? { version: row.version, body: row.body } : { version: 0, body: null }
  }
}

// A signature that can't be checked, such as a legacy one for a Taproot address, says why.
function signatureProblem(verifies: () => boolean): string | null {
  try {
    return verifies() ? null : wrongSignatureMessage
  } catch (error) {
    return error instanceof Error ? error.message : wrongSignatureMessage
  }
}
