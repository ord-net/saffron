import { DurableObject } from 'cloudflare:workers'
import { isCount } from '@saffron/core'
import { base64urlnopad } from '@scure/base'
import type { Env } from './env'
import { sameDigest, sha256Hex } from './hashes'
import {
  authorSecretBytes,
  type ClientMessage,
  keepAlive,
  maximumEventsLength,
  minimumCountedLength,
  parseClientMessage,
  type ServerMessage,
  signInAgainMessage,
  walletAuthor,
  walletIdOfPath,
} from './protocol'

type Join = Extract<ClientMessage, { type: 'join' }>

type Attachment = { author: null } | { author: string; account: string; sessionHash: string }

// One per wallet. The first join claims the wallet with its write token, stored only as a
// hash; every later join must bring the same token, and every join a session of a signed-in
// account. Each socket must join before it can post, and each post keeps who posted it, by an
// author keyed with a secret the wallet keeps, which the socket is told when it joins.
// A wallet with a message is kept for good; one nobody posts in goes after EMPTY_WALLET_SECONDS.
export class WalletEvents extends DurableObject<Env> {
  private handling = Promise.resolve()

  constructor(context: DurableObjectState, env: Env) {
    super(context, env)
    this.createTables()
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair(keepAlive.request, keepAlive.response),
    )
  }

  override async fetch(request: Request): Promise<Response> {
    const walletId = walletIdOfPath(new URL(request.url).pathname)

    if (!walletId) return new Response('Not found', { status: 404 })

    const pair = new WebSocketPair()
    const attachment: Attachment = { author: null }

    this.ctx.acceptWebSocket(pair[1])
    pair[1].serializeAttachment(attachment)

    if (this.isEmpty() && (await this.ctx.storage.getAlarm()) === null) await this.expireEmpty()

    return new Response(null, { status: 101, webSocket: pair[0] })
  }

  override webSocketMessage(socket: WebSocket, data: string | ArrayBuffer): Promise<void> {
    return this.inOrder(() => this.handleMessage(socket, data))
  }

  override alarm(): Promise<void> {
    return this.inOrder(async () => {
      if (!this.isEmpty()) return

      for (const socket of this.ctx.getWebSockets()) closeSocket(socket, 1000, 'This link expired')

      await this.ctx.storage.deleteAll()
      this.createTables()
    })
  }

  // During a post's session checks, a join mustn't miss the post and expiry mustn't
  // delete the claim. Run joins, posts and expiry in the order they arrived.
  private inOrder(handle: () => Promise<void>): Promise<void> {
    const handled = this.handling.then(handle)

    this.handling = handled.catch(() => undefined)

    return handled
  }

  private async handleMessage(socket: WebSocket, data: string | ArrayBuffer): Promise<void> {
    const message = typeof data === 'string' ? parseClientMessage(data) : null

    if (!message) return refuse(socket, 'The relay could not read that message')
    if (message.type === 'join') return this.join(socket, message)

    const author = attachmentOf(socket).author

    if (author === null) return refuse(socket, 'Join before posting')

    return this.post(socket, author, message.body)
  }

  private async join(socket: WebSocket, { token, after, account, session }: Join): Promise<void> {
    const [tokenHash, sessionHash] = await Promise.all([sha256Hex(token), sha256Hex(session)])

    if (!(await this.env.ACCOUNTS.getByName(account).hasSession(sessionHash))) {
      return refuse(socket, signInAgainMessage)
    }
    if (socket.readyState !== WebSocket.OPEN) return

    const claimed = this.ctx.storage.sql
      .exec<{ token_hash: string }>('SELECT token_hash FROM claim')
      .toArray()[0]

    if (claimed && !sameDigest(claimed.token_hash, tokenHash)) {
      return refuse(socket, "This link doesn't match")
    }

    if (!claimed) {
      this.ctx.storage.sql.exec('INSERT INTO claim (id, token_hash) VALUES (1, ?)', tokenHash)
    }

    const author = this.authorOf(account)
    const attachment: Attachment = { author, account, sessionHash }

    socket.serializeAttachment(attachment)

    const messages = this.ctx.storage.sql.exec<{ sequence: number; author: string; body: string }>(
      'SELECT sequence, author, body FROM messages WHERE sequence > ? ORDER BY sequence',
      after,
    )

    for (const { sequence, author: poster, body } of messages) {
      send(socket, { type: 'message', sequence, author: poster, body })
    }

    send(socket, { type: 'ready', author })
  }

  // The wallet takes its secret at its first join.
  private authorOf(account: string): string {
    const stored = this.ctx.storage.sql
      .exec<{ secret: string }>('SELECT secret FROM author_secret')
      .toArray()[0]

    if (stored) return walletAuthor(base64urlnopad.decode(stored.secret), account)

    const secret = crypto.getRandomValues(new Uint8Array(authorSecretBytes))

    this.ctx.storage.sql.exec(
      'INSERT INTO author_secret (id, secret) VALUES (1, ?)',
      base64urlnopad.encode(secret),
    )

    return walletAuthor(secret, account)
  }

  // Check each joined session once per post, even when several tabs share it.
  private async currentPeers(sender: WebSocket): Promise<Set<WebSocket>> {
    const checks = new Map<string, Promise<boolean>>()
    const peers = new Set<WebSocket>()
    // The portal can leave the wallet just after posting. Check the sender even if it left.
    const sockets = new Set([sender, ...this.ctx.getWebSockets()])

    await Promise.all(
      Array.from(sockets, async (peer) => {
        if (peer !== sender && peer.readyState !== WebSocket.OPEN) return

        const member = attachmentOf(peer)

        if (member.author === null) return

        const { account, sessionHash } = member

        // A socket joined before the relay kept the session hash must sign in again.
        if (!account || !sessionHash) return refuse(peer, signInAgainMessage)

        let check = checks.get(sessionHash)

        if (!check) {
          check = this.env.ACCOUNTS.getByName(account).hasSession(sessionHash)
          checks.set(sessionHash, check)
        }

        if (await check) peers.add(peer)
        else refuse(peer, signInAgainMessage)
      }),
    )

    return peers
  }

  private async post(socket: WebSocket, author: string, body: string): Promise<void> {
    let peers: Set<WebSocket>

    try {
      peers = await this.currentPeers(socket)
    } catch {
      return refuse(
        socket,
        'The relay could not check wallet sessions. Your message was not saved.',
        1011,
      )
    }

    if (!peers.has(socket)) return

    const { used } = this.ctx.storage.sql
      .exec<{ used: number }>(
        'SELECT COALESCE(SUM(MAX(LENGTH(body), ?)), 0) AS used FROM messages',
        minimumCountedLength,
      )
      .one()
    const counted = Math.max(body.length, minimumCountedLength)

    if (used + counted > maximumEventsLength) return refuse(socket, 'This wallet is full')

    const { sequence } = this.ctx.storage.sql
      .exec<{ sequence: number }>(
        'INSERT INTO messages (author, body) VALUES (?, ?) RETURNING sequence',
        author,
        body,
      )
      .one()

    for (const peer of peers) {
      if (peer.readyState === WebSocket.OPEN) {
        send(peer, { type: 'message', sequence, author, body })
      }
    }

    if (sequence === 1) await this.ctx.storage.deleteAlarm()
  }

  private isEmpty(): boolean {
    return this.ctx.storage.sql.exec('SELECT 1 FROM messages LIMIT 1').toArray().length === 0
  }

  private async expireEmpty(): Promise<void> {
    const seconds = this.env.EMPTY_WALLET_SECONDS

    if (!isCount(seconds) || seconds === 0) {
      throw new Error('EMPTY_WALLET_SECONDS must be a positive whole number')
    }

    await this.ctx.storage.setAlarm(Date.now() + seconds * 1000)
  }

  private createTables(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS claim (id INTEGER PRIMARY KEY CHECK (id = 1), token_hash TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS author_secret (id INTEGER PRIMARY KEY CHECK (id = 1), secret TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (sequence INTEGER PRIMARY KEY AUTOINCREMENT, author TEXT NOT NULL, body TEXT NOT NULL);
    `)
  }
}

function attachmentOf(socket: WebSocket): Attachment {
  return socket.deserializeAttachment() as Attachment
}

function send(socket: WebSocket, message: ServerMessage): void {
  socket.send(JSON.stringify(message))
}

function closeSocket(socket: WebSocket, code: number, message: string): void {
  // A post already waiting in the queue mustn't outlive a refusal or an expired claim.
  socket.serializeAttachment({ author: null } satisfies Attachment)
  socket.close(code, message)
}

function refuse(socket: WebSocket, message: string, code = 1008): void {
  if (socket.readyState !== WebSocket.OPEN) return

  send(socket, { type: 'error', message })
  closeSocket(socket, code, message)
}
