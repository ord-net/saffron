import { redirectMessage } from '@saffron/chain'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { deleteSession, readWalletList } from '../src/account/account-api'
import { saffronSession } from './session-fixture'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('account API calls', () => {
  it('asks for no HTTP cache and follows no redirects', async () => {
    const fetches = vi.fn(async () => Response.json({ version: 0, body: null }))

    vi.stubGlobal('location', { origin: 'https://portal.saffron.money' })
    vi.stubGlobal('fetch', fetches)

    expect(await readWalletList(saffronSession)).toEqual({ version: 0, body: null })
    expect(fetches).toHaveBeenCalledWith(
      `https://portal.saffron.money/accounts/${saffronSession.account}/wallets`,
      expect.objectContaining({
        method: 'GET',
        cache: 'no-store',
        redirect: 'manual',
      }),
    )
  })

  // The sign-in page shows before the relay answers a sign-out.
  it('lets a sign-out reach the relay after its tab closes', async () => {
    const fetches = vi.fn(async () => new Response(null, { status: 204 }))

    vi.stubGlobal('location', { origin: 'https://portal.saffron.money' })
    vi.stubGlobal('fetch', fetches)
    await deleteSession(saffronSession)

    expect(fetches).toHaveBeenCalledWith(
      `https://portal.saffron.money/accounts/${saffronSession.account}/sessions`,
      expect.objectContaining({ method: 'DELETE', keepalive: true }),
    )
  })

  it('accepts a conflict only for a wallet list write, never as confirmation of sign-out', async () => {
    vi.stubGlobal('location', { origin: 'https://portal.saffron.money' })
    vi.stubGlobal('fetch', async () => Response.json({ error: 'Conflict' }, { status: 409 }))

    await expect(deleteSession(saffronSession)).rejects.toThrow('Conflict')
  })

  it('refuses a redirect from the relay', async () => {
    vi.stubGlobal('location', { origin: 'https://portal.saffron.money' })
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(null, { status: 302, headers: { Location: 'https://other.example' } }),
      ),
    )

    await expect(readWalletList(saffronSession)).rejects.toThrow(redirectMessage)
  })
})
