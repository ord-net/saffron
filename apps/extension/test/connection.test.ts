import { h } from 'preact'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import type { ChainHealthResult } from '../src/messaging/operations'
import type { AppState } from '../src/shared/wallet-types'
import { ConnectionCard } from '../src/ui/pages/popup/connection-card'
import { SettingsScreen } from '../src/ui/pages/popup/settings-screen'
import { appState } from '../src/ui/stores/app'
import { connection, refreshConnection } from '../src/ui/stores/connection'
import { type HeldRequest, screen, serve, settle, show, walletState } from './popup-render'

const health: ChainHealthResult = {
  network: 'regtest',
  esploraHeight: 812,
  ordHeight: 810,
  problems: [{ kind: 'ord-behind', blocksBehind: 2 }],
}

let held: HeldRequest[]

function withServers(esploraUrl: string): AppState {
  const state = walletState()

  return {
    ...state,
    settings: {
      ...state.settings,
      endpoints: { regtest: { esploraUrl, ordUrl: 'http://127.0.0.1:8080' } },
    },
  }
}

async function checkAgain(): Promise<void> {
  refreshConnection()
  await settle()
}

describe('connections in Settings', () => {
  beforeEach(async () => {
    fakeBrowser.reset()
    appState.value = walletState()
    serve(() => ({ ok: true, result: health }))
    await refreshConnection()
    fakeBrowser.reset()
    held = serve(() => 'hold').held
  })

  afterEach(async () => {
    await show(null)
    connection.value = { status: 'checking', previous: null }
  })

  it('keeps the last heights while it checks the same servers again', async () => {
    await show(h(ConnectionCard, {}))
    await checkAgain()

    expect(held).toHaveLength(1)
    expect(screen().textContent).toContain('812')
    expect(screen().textContent).toContain('ord is 2 blocks behind Esplora')
  })

  it('checks the new servers when Settings learns they changed', async () => {
    await show(h(SettingsScreen, {}))
    await settle()
    appState.value = withServers('http://127.0.0.1:3003')
    await settle()

    expect(held.filter(({ request }) => request.operation === 'chain.health')).toHaveLength(2)
    expect(screen().textContent).not.toContain('812')
  })

  it("hides the previous wallet's Disconnect buttons while loading the next list", async () => {
    await show(h(SettingsScreen, {}))
    await settle()
    const lists = () => held.filter(({ request }) => request.operation === 'sites.list')
    lists()[0]?.respond({ ok: true, result: ['https://site.example'] })
    await settle()
    expect(screen().textContent).toContain('https://site.example')

    appState.value = { ...walletState(), activeWalletId: 'second' }
    await settle()
    expect(lists().at(-1)?.request.shownWalletId).toBe('second')
    expect(screen().textContent).not.toContain('https://site.example')
  })

  it.each([
    { ok: true, result: health },
    { ok: false, error: 'Old servers unavailable' },
  ] as const)('ignores a late health check from the old servers (ok=$ok)', async (reply) => {
    await show(h(ConnectionCard, {}))
    await checkAgain()
    appState.value = withServers('http://127.0.0.1:3003')
    await checkAgain()

    held[1]?.respond({
      ok: true,
      result: { ...health, esploraHeight: 940, ordHeight: 940, problems: [] },
    })
    await settle()
    held[0]?.respond(reply)
    await settle()

    expect(screen().textContent).toContain('Connected')
    expect(screen().textContent).toContain('940')
  })

  it.each([
    ['other servers', () => withServers('http://127.0.0.1:3003')],
    [
      'another network',
      (): AppState => ({
        ...walletState(),
        settings: { ...walletState().settings, network: 'mainnet' },
      }),
    ],
  ])('drops the last heights and problems while it checks %s', async (_name, next) => {
    appState.value = next()
    await show(h(ConnectionCard, {}))
    await checkAgain()

    expect(held).toHaveLength(1)
    expect(screen().textContent).not.toContain('812')
    expect(screen().textContent).not.toContain('behind')
  })
})
