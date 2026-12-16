import { parseHTML } from 'linkedom'
import { h, render } from 'preact'
import { act } from 'preact/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { keepSaffronWallets, saffronWallets } from '../src/account/saffron-wallets'
import { currentSession, startSession } from '../src/account/session'
import { loadWalletList } from '../src/account/wallet-list'
import { startEngine } from '../src/engine/engine-client'
import { App } from '../src/ui/app'
import { pickedBackup } from '../src/ui/shell/picked-backup'
import { saffronSession } from './session-fixture'

vi.mock('../src/engine/engine-client', () => ({ startEngine: vi.fn() }))
vi.mock('../src/account/wallet-list', async (original) => ({
  ...(await original<typeof import('../src/account/wallet-list')>()),
  loadWalletList: vi.fn(),
}))

const { window, document } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>',
)

Object.assign(globalThis, { window, document })

function root(): Element {
  const container = document.querySelector('#root')

  if (!container) throw new Error('The test document has no root')

  return container
}

describe('the portal app', () => {
  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    localStorage.clear()
    await act(() => {
      currentSession.value = null
      render(null, root())
    })
  })

  // The first wallet page would otherwise wait for the engine to arrive and compile.
  it('starts the engine as a signed-in page shows, while the list is read, and not before sign-in', async () => {
    await act(() => {
      render(h(App, {}), root())
    })

    expect(startEngine).not.toHaveBeenCalled()

    await act(() => {
      currentSession.value = saffronSession
    })

    expect(startEngine).toHaveBeenCalledTimes(1)
    expect(loadWalletList).toHaveBeenCalledWith(saffronSession)
    expect(root().textContent).toContain('Loading your wallets…')
  })

  it.each([204, 503])('keeps the browser warning as sign-out returns %i', async (status) => {
    let answer = () => {}
    const response = new Promise<Response>((resolve) => {
      answer = () => resolve(new Response(null, { status }))
    })
    const requests = vi.fn(() => response)

    vi.stubGlobal('location', { origin: 'https://portal.saffron.money' })
    vi.stubGlobal('fetch', requests)
    startSession(saffronSession)
    keepSaffronWallets(saffronSession.account, [
      { saffronWalletId: 'a', name: 'Vault', secret: null, backup: null },
    ])
    await act(() => {
      render(h(App, {}), root())
    })

    pickedBackup.value = { name: 'vault.txt', contents: '' }
    vi.spyOn(localStorage, 'removeItem').mockImplementation(() => {
      throw new Error('Storage unavailable')
    })
    const menu = root().querySelector<HTMLElement>('[role="menu"][aria-label="Account"]')
    if (!menu) throw new Error('Missing account menu')

    menu.hidePopover = vi.fn()
    await act(async () => {
      menu.querySelector('button')?.click()
    })

    expect(currentSession.value).toBeNull()
    expect(saffronWallets.value).toEqual([])
    expect(pickedBackup.value).toBeNull()
    expect(requests).toHaveBeenCalledOnce()
    expect(requests).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ method: 'DELETE', keepalive: true }),
    )
    const browserWarning = "This browser couldn't clear all session data"
    const pending = 'Waiting for the relay to confirm sign-out…'

    expect(root().textContent).toContain(browserWarning)
    expect(root().textContent).toContain(pending)
    answer()
    await vi.waitFor(() => expect(root().textContent).not.toContain(pending))
    expect(root().textContent).toContain(browserWarning)
    expect(root().textContent?.includes("The relay didn't confirm sign-out")).toBe(status === 503)
  })
})
