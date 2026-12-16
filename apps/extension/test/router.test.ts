import { mayHaveGoneOutMessage, UnknownBroadcastError } from '@saffron/core'
import { describe, expect, it, vi } from 'vitest'
import { createRouter, type OperationHandlers } from '../src/background/router'
import { LockedError } from '../src/background/services/session'
import { messageVersion, type OperationResponse } from '../src/messaging/operations'

const context = { extensionId: 'saffron-id', extensionOrigin: 'chrome-extension://saffron-id/' }
const trustedSender = { id: 'saffron-id', url: 'chrome-extension://saffron-id/popup.html' }
const healthResult = { network: 'regtest' as const, esploraHeight: 1, ordHeight: 1, problems: [] }
const request = { version: messageVersion, operation: 'chain.health', payload: null }

function routerWith(handler: OperationHandlers['chain.health']) {
  return createRouter({ 'chain.health': handler }, context)
}

function dispatch(router: ReturnType<typeof routerWith>, message: unknown, sender = trustedSender) {
  return new Promise<{ handled: boolean; response?: OperationResponse }>((resolve) => {
    const handled = router(message, sender, (response) => resolve({ handled, response }))

    if (!handled) resolve({ handled })
  })
}

describe('background router', () => {
  it('answers a valid request from an extension page', async () => {
    const result = await dispatch(
      routerWith(async () => healthResult),
      request,
    )

    expect(result).toEqual({ handled: true, response: { ok: true, result: healthResult } })
  })

  it('returns handler errors as a failed response', async () => {
    const result = await dispatch(
      routerWith(async () => {
        throw new Error('ord is down')
      }),
      request,
    )

    expect(result.response).toEqual({ ok: false, error: 'ord is down' })
  })

  it('marks a locked wallet in the failed response', async () => {
    const result = await dispatch(
      routerWith(async () => {
        throw new LockedError()
      }),
      request,
    )

    expect(result.response).toEqual({ ok: false, error: 'Saffron is locked', code: 'locked' })
  })

  it('tells the approval window when the broadcast may have gone out', async () => {
    const router = createRouter(
      {
        'approval.approve': async () => {
          throw new UnknownBroadcastError(mayHaveGoneOutMessage)
        },
      },
      context,
    )
    const result = await dispatch(router, { ...request, operation: 'approval.approve' })

    expect(result.response).toEqual({
      ok: false,
      error: mayHaveGoneOutMessage,
      code: 'broadcast-unknown',
    })
  })

  it('refuses a wallet operation from a page showing another wallet than the active one', async () => {
    const router = createRouter(
      { 'send.cancel': async () => null, 'wallet.sync': vi.fn(async () => null as never) },
      { ...context, activeWalletId: async () => 'wallet-b' },
    )
    const sync = { version: messageVersion, operation: 'wallet.sync', payload: null }

    expect((await dispatch(router, { ...sync, shownWalletId: 'wallet-a' })).response).toMatchObject(
      {
        ok: false,
        code: 'wallet-changed',
      },
    )
    expect((await dispatch(router, { ...sync, shownWalletId: 'wallet-b' })).response).toEqual({
      ok: true,
      result: null,
    })
    expect(
      (await dispatch(router, { ...sync, operation: 'send.cancel', shownWalletId: null })).response,
    ).toEqual({ ok: true, result: null })
  })

  it.each([
    ['a web page', { id: 'saffron-id', url: 'https://evil.example/' }],
    ['another extension', { id: 'other-id', url: 'chrome-extension://other-id/page.html' }],
    ['a sender without a URL', { id: 'saffron-id' }],
  ])('ignores messages from %s', async (_name, sender) => {
    const handler = vi.fn(async () => healthResult)
    const result = await dispatch(routerWith(handler), request, sender as typeof trustedSender)

    expect(result.handled).toBe(false)
    expect(handler).not.toHaveBeenCalled()
  })

  it.each([
    ['an unknown operation', { ...request, operation: 'wallet.drain' }],
    ['a prototype key', { ...request, operation: 'toString' }],
    ['a request from another build', { ...request, version: 'another-build' }],
    ['a request from a build before build ids', { ...request, version: 1 }],
    ['a non-object', 'chain.health'],
  ])('ignores %s', async (_name, message) => {
    const handler = vi.fn(async () => healthResult)
    const result = await dispatch(routerWith(handler), message)

    expect(result.handled).toBe(false)
    expect(handler).not.toHaveBeenCalled()
  })
})
