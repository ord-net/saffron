import { h } from 'preact'
import { act } from 'preact/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import { sandboxFinished } from '../src/sandbox/content'
import { lockedAppState } from '../src/shared/locked-state'
import { pageKeys, sessionKeys } from '../src/shared/storage-keys'
import type { AppState, WalletSnapshot } from '../src/shared/wallet-types'
import { InscriptionIcon } from '../src/ui/components/inscription-media'
import { firstRowCount } from '../src/ui/hooks/first-rows'
import { syncIntervals } from '../src/ui/hooks/periodic-sync'
import { ScreenPlaceContext } from '../src/ui/hooks/screen-place'
import { CoinSheet } from '../src/ui/pages/popup/home/coin-sheet'
import { PopupApp } from '../src/ui/pages/popup/popup-app'
import { appState, resetSyncTracking } from '../src/ui/stores/app'
import {
  currentScreen,
  goBack,
  homePlace,
  navigate,
  resetTo,
  restoreStack,
  type Screen,
  type ScreenPlace,
} from '../src/ui/stores/navigation'
import { frameGeneration } from '../src/ui/stores/sandbox-frames'
import { clearSendDrafts } from '../src/ui/stores/send-draft'
import { theme } from '../src/ui/stores/theme'
import {
  buttonNamed,
  click,
  feeOptions,
  mountBelowTheFold,
  remoteWalletState,
  requestsFor,
  screen,
  scrollNear,
  serve,
  settle,
  show,
  snapshotInscription,
  snapshotUtxo,
  walletSnapshot,
  walletState,
} from './popup-render'

const total = firstRowCount + 20
const coins = Array.from({ length: total }, (_, position) =>
  snapshotUtxo({ outpoint: `${position.toString(16).padStart(64, '0')}:0` }),
)
const pictures = Array.from({ length: 3 }, (_, position) =>
  snapshotInscription({ id: `picture${position}i0`, number: position, contentType: 'image/png' }),
)
const held = { utxos: coins, inscriptions: pictures }

const receive: Screen = { name: 'receive' }
const send: Screen = { name: 'send' }

// The popup as it opens on a wallet whose last snapshot is in session storage. Every sync is
// answered with that snapshot, a moment newer.
async function showPopup(snapshot: Partial<WalletSnapshot> = held) {
  let syncedAt = 1

  await fakeBrowser.storage.session.set({
    [sessionKeys.snapshot('first', 'regtest')]: walletSnapshot(snapshot),
  })

  const served = serve((request) => {
    if (request.operation === 'app.state') return { ok: true, result: remoteWalletState() }
    if (request.operation === 'fees.estimate') return { ok: true, result: feeOptions }
    if (request.operation !== 'wallet.sync') return 'hold'

    syncedAt += 1

    return { ok: true, result: walletSnapshot({ ...snapshot, syncedAt }) }
  })

  await show(h(PopupApp, { remembers: false }))
  await settle()

  return served
}

// A snapshot another sync left in session storage, newer than any the popup's own syncs bring.
async function land(snapshot: Partial<WalletSnapshot>, syncedAt: number): Promise<void> {
  await act(() =>
    fakeBrowser.storage.session.set({
      [sessionKeys.snapshot('first', 'regtest')]: walletSnapshot({ ...snapshot, syncedAt }),
    }),
  )
  await settle()
}

async function open(next: Screen): Promise<void> {
  await act(() => navigate(next))
  await settle()
}

async function back(): Promise<void> {
  await act(() => goBack())
  await settle()
}

function selectedTab(): string | null | undefined {
  return screen().querySelector('[role="tab"][aria-selected="true"]')?.textContent
}

function title(): string | undefined {
  return screen().querySelector('h1')?.textContent
}

function balance(): Element | null {
  return screen().querySelector('[data-testid="total-balance"]')
}

// The part of Home that scrolls.
function homeLists(): HTMLElement {
  const lists = balance()?.closest('main')

  if (!lists) throw new Error('Home is not on the page')

  return lists as HTMLElement
}

function homeIsHidden(): boolean {
  return homeLists().closest('[hidden]') !== null
}

function rows(list: string): number {
  return screen().querySelectorAll(`[aria-label="${list}"] li`).length
}

function tileFrames(): HTMLIFrameElement[] {
  return [...screen().querySelectorAll<HTMLIFrameElement>('[aria-label="Inscriptions"] iframe')]
}

// linkedom loads no frames, so a test stands in for the sandbox page's window, its load, and its
// answer once it has drawn.
async function load(frame: HTMLIFrameElement): Promise<void> {
  Object.defineProperty(frame, 'contentWindow', { value: { postMessage: vi.fn() } })
  await act(() => {
    frame.dispatchEvent(new window.Event('load'))
  })
  await settle()
}

async function draw(frame: HTMLIFrameElement): Promise<void> {
  await load(frame)
  await act(() => {
    window.dispatchEvent(
      Object.assign(new window.Event('message'), {
        source: frame.contentWindow,
        data: sandboxFinished,
      }),
    )
  })
}

async function showDrawnTiles(): Promise<HTMLIFrameElement[]> {
  await showPopup()
  await click(buttonNamed('Inscriptions'))

  const frames = tileFrames()

  for (const frame of frames) await draw(frame)

  return frames
}

beforeEach(() => {
  fakeBrowser.reset()
  resetSyncTracking()
  resetTo({ name: 'home' })
  appState.value = null
  vi.stubGlobal('fetch', async () => new Response(new Uint8Array([1])))
})

afterEach(async () => {
  await show(null)
  mountBelowTheFold(false)
  clearSendDrafts()
  resetTo({ name: 'home' })
  appState.value = null
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('Inscriptions behind another Home tab', () => {
  it('keeps drawn tiles across Activity and Coins until the last inscription leaves', async () => {
    const drawn = await showDrawnTiles()

    await click(buttonNamed('Activity'))
    await click(buttonNamed('Coins'))

    expect(tileFrames()).toHaveLength(pictures.length)
    for (const frame of drawn) expect(frame.closest('[hidden]')).not.toBeNull()

    await click(buttonNamed('Inscriptions'))

    for (const [index, frame] of drawn.entries()) {
      expect(tileFrames()[index]).toBe(frame)
      expect(frame.closest('[hidden]')).toBeNull()
    }

    await click(buttonNamed('Activity'))
    await land({ ...held, inscriptions: [] }, 100)

    expect(buttonNamed('Inscriptions')).toBeUndefined()
    expect(tileFrames()).toEqual([])
  })

  it('drops every frame when Send opens from Activity and waits for Inscriptions to return', async () => {
    const drawn = await showDrawnTiles()

    await click(buttonNamed('Activity'))
    expect(tileFrames()).toHaveLength(pictures.length)

    await open(send)
    await vi.waitFor(() => expect(title()).toBe('Send bitcoin'))
    expect(screen().querySelector('iframe')).toBeNull()

    await back()
    expect(selectedTab()).toBe('Activity')
    expect(tileFrames()).toEqual([])

    await click(buttonNamed('Inscriptions'))
    expect(tileFrames()).toHaveLength(pictures.length)
    expect(tileFrames().some((frame) => drawn.includes(frame))).toBe(false)
  })
})

describe('Home, behind a screen opened from it', () => {
  it.each([
    ['Receive', receive, 'Receive'],
    ['Send', send, 'Send bitcoin'],
  ])('stays on the page, hidden, behind %s', async (_name, opened, heading) => {
    await showPopup()

    expect(homeIsHidden()).toBe(false)

    await open(opened)

    await vi.waitFor(() => expect(title()).toBe(heading))
    expect(homeIsHidden()).toBe(true)

    await back()

    expect(homeIsHidden()).toBe(false)
  })

  it.each([
    ['Receive', receive],
    ['Send', send],
  ])('comes back from %s scrolled to where it was left', async (_name, opened) => {
    await showPopup()
    homeLists().scrollTop = 240

    await open(opened)
    await back()

    expect(homeLists().scrollTop).toBe(240)
  })

  it.each([
    ['Receive', receive],
    ['Send', send],
  ])('comes back from %s with a list shown whole still whole', async (_name, opened) => {
    await showPopup()
    await click(buttonNamed('Coins'))
    await click(buttonNamed(`Show all ${total}`))

    expect(rows('Coins')).toBe(total)

    await open(opened)
    await back()

    expect(rows('Coins')).toBe(total)
    expect(buttonNamed(`Show all ${total}`)).toBeUndefined()
  })

  it('comes back with the inscriptions it had drawn, in the frames that drew them', async () => {
    const drawn = await showDrawnTiles()

    expect(drawn).toHaveLength(pictures.length)

    await open(receive)

    expect(tileFrames()).toEqual(drawn)

    await back()

    expect(tileFrames()).toEqual(drawn)
    expect(tileFrames().every((frame, position) => frame === drawn[position])).toBe(true)
  })

  it('drops a frame still loading as it is hidden, and frames it again once back in front', async () => {
    await showPopup()
    await click(buttonNamed('Inscriptions'))

    const [first, ...loading] = tileFrames()

    if (!first) throw new Error('No tile is framed')

    await draw(first)
    await open(receive)

    expect(tileFrames()).toEqual([first])

    await back()

    expect(tileFrames()).toHaveLength(pictures.length)
    expect(tileFrames()[0]).toBe(first)
    expect(
      tileFrames()
        .slice(1)
        .some((frame) => loading.includes(frame)),
    ).toBe(false)
  })

  it('has no frame in the page behind a send, and frames its inscriptions again after it', async () => {
    const drawn = await showDrawnTiles()

    await open(send)

    await vi.waitFor(() => expect(title()).toBe('Send bitcoin'))
    expect(screen().querySelector('iframe')).toBeNull()

    await back()

    expect(tileFrames()).toHaveLength(pictures.length)
    expect(tileFrames().some((frame) => drawn.includes(frame))).toBe(false)
  })

  it('frames again after a send only the inscriptions near what it shows', async () => {
    await showDrawnTiles()
    await open(send)
    mountBelowTheFold()
    await back()

    expect(tileFrames()).toEqual([])

    const [tile] = screen().querySelectorAll('[aria-label="Inscriptions"] li')

    if (!tile) throw new Error('No tile')

    await scrollNear(tile)

    expect(tileFrames()).toHaveLength(1)
  })

  it('gives up the frames it kept as a send opens from a screen it was already behind', async () => {
    const [first] = pictures
    const drawn = await showDrawnTiles()

    if (!first) throw new Error('No inscription')

    await open({ name: 'inscription', inscriptionId: first.id })

    expect(homePlace.value).toBe('behind')
    expect(tileFrames()).toEqual(drawn)

    await open({ name: 'send-inscription', inscriptionId: first.id })

    expect(homePlace.value).toBe('behind-send')
    expect(tileFrames()).toEqual([])
  })

  it('has no frame behind what a send opens either', async () => {
    await showDrawnTiles()
    await open(send)
    await open({ name: 'address-book' })

    expect(homePlace.value).toBe('behind-send')
    expect(screen().querySelector('iframe')).toBeNull()
  })

  it('makes no frame as the theme changes behind another screen, and frames in that theme once back', async () => {
    await showDrawnTiles()
    await open({ name: 'settings' })

    const made = vi.spyOn(document, 'createElementNS')

    try {
      await act(() => {
        theme.value = 'light'
      })
      await settle()

      expect(made.mock.calls.filter(([, tag]) => tag === 'iframe')).toEqual([])
      expect(screen().querySelector('iframe')).toBeNull()

      await back()

      expect(tileFrames()).toHaveLength(pictures.length)
      expect(tileFrames().map((frame) => frame.getAttribute('src'))).toEqual(
        pictures.map(() => expect.stringContaining('theme=light')),
      )
    } finally {
      made.mockRestore()
      theme.value = 'dark'
    }
  })

  it('frames nothing behind another screen once a stalled page frames again, and frames once back', async () => {
    const drawn = await showDrawnTiles()
    const generation = frameGeneration.value

    await open(receive)

    try {
      await act(() => {
        frameGeneration.value = null
      })

      expect(screen().querySelector('iframe')).toBeNull()

      await act(() => {
        frameGeneration.value = (generation ?? 0) + 1
      })
      await settle()

      expect(screen().querySelector('iframe')).toBeNull()

      await back()

      expect(tileFrames()).toHaveLength(pictures.length)
      expect(tileFrames().some((frame) => drawn.includes(frame))).toBe(false)
    } finally {
      frameGeneration.value = generation
    }
  })

  it('asks again, once back in front, for an inscription whose content did not load', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new Error('ord is unreachable')
    })
    await showPopup()
    await click(buttonNamed('Inscriptions'))
    await settle()

    expect(tileFrames()).toEqual([])

    vi.stubGlobal('fetch', async () => new Response(new Uint8Array([1])))
    await open(receive)

    expect(tileFrames()).toEqual([])

    await back()

    expect(tileFrames()).toHaveLength(pictures.length)
  })

  it('keeps the tab it was left on when a sync behind another screen finds no inscriptions and the next finds them', async () => {
    await showPopup()
    await click(buttonNamed('Inscriptions'))
    await open(receive)
    await land({ ...held, inscriptions: [] }, 100)
    await land(held, 101)
    await back()

    expect(selectedTab()).toBe('Inscriptions')
    expect(localStorage.getItem(pageKeys.homeTab)).toBe('inscriptions')
  })

  it('takes no sync turn while it is behind, and syncs as it comes back', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })

    const { requests } = await showPopup()

    expect(requestsFor(requests, 'wallet.sync')).toBe(1)

    await open({ name: 'wallets' })
    await act(() => {
      vi.advanceTimersByTime(syncIntervals.browsing * 3)
    })
    await settle()

    expect(requestsFor(requests, 'wallet.sync')).toBe(1)

    await back()

    expect(requestsFor(requests, 'wallet.sync')).toBe(2)
  })

  it('reads the fee rates ahead as it opens and again as it comes back, not while it is behind', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })

    const { requests } = await showPopup()
    const syncs = requestsFor(requests, 'wallet.sync')

    expect(requestsFor(requests, 'fees.estimate')).toBe(1)

    // The rates are old enough to be read again after a sync, and Receive's own sync lands one.
    vi.advanceTimersByTime(syncIntervals.browsing)
    await open(receive)

    expect(requestsFor(requests, 'wallet.sync')).toBe(syncs + 1)
    expect(requestsFor(requests, 'fees.estimate')).toBe(1)

    await back()

    expect(requestsFor(requests, 'fees.estimate')).toBe(2)
  })

  // Home asks for collections itself on every tab but Inscriptions, which asks for its own.
  it.each(['Coins', 'Inscriptions'])(
    'asks for no collections while it is behind on its %s tab, though a sync lands',
    async (tab) => {
      const { requests } = await showPopup()

      await click(buttonNamed(tab))

      const asked = requestsFor(requests, 'collections.refresh')

      expect(asked).toBeGreaterThan(0)

      await open(send)
      await vi.waitFor(() => expect(requestsFor(requests, 'wallet.sync')).toBe(2))
      await settle()

      expect(requestsFor(requests, 'collections.refresh')).toBe(asked)
    },
  )
})

describe('what Home keeps', () => {
  async function showAll(): Promise<void> {
    await showPopup()
    await click(buttonNamed('Coins'))
    await click(buttonNamed(`Show all ${total}`))
    homeLists().scrollTop = 240
  }

  it('is shown as it was left by Done, on the sent screen of a send', async () => {
    await showAll()
    await open(send)
    await open({ name: 'sent', txid: 'ab'.repeat(32), title: 'Bitcoin sent' })
    await vi.waitFor(() => expect(buttonNamed('Done')).toBeDefined())
    await click(buttonNamed('Done'))
    await settle()

    expect(homeIsHidden()).toBe(false)
    expect(rows('Coins')).toBe(total)
    expect(homeLists().scrollTop).toBe(240)
  })

  it('is gone after a lock', async () => {
    await showAll()

    const unlocked = appState.value as AppState

    await open(receive)
    await act(() => {
      appState.value = { ...lockedAppState(unlocked.vault, unlocked.settings), snapshot: null }
    })

    expect(balance()).toBeNull()

    await act(() => {
      resetTo({ name: 'home' })
      appState.value = unlocked
    })
    await settle()

    expect(rows('Coins')).toBe(firstRowCount)
    expect(homeLists().scrollTop).toBe(0)
  })

  it('is gone when the wallet changes behind another screen', async () => {
    await showAll()

    const first = appState.value as AppState
    const second = { ...first.wallets[0], id: 'second', name: 'second' }

    await open({ name: 'wallets' })
    await act(() => {
      appState.value = {
        ...first,
        wallets: [...first.wallets, second] as AppState['wallets'],
        activeWalletId: 'second',
        snapshot: walletSnapshot({ ...held, walletId: 'second' }),
      }
    })

    expect(balance()).toBeNull()

    await back()

    expect(rows('Coins')).toBe(firstRowCount)
    expect(homeLists().scrollTop).toBe(0)
  })

  it('is gone when the wallet changes while Home is in front', async () => {
    await showAll()

    const first = appState.value as AppState
    const second = { ...first.wallets[0], id: 'second', name: 'second' }

    await act(() => {
      appState.value = {
        ...first,
        wallets: [...first.wallets, second] as AppState['wallets'],
        activeWalletId: 'second',
        snapshot: walletSnapshot({ ...held, walletId: 'second' }),
      }
    })
    await settle()

    expect(rows('Coins')).toBe(firstRowCount)
    expect(homeLists().scrollTop).toBe(0)
  })

  it('is not on the page of a popup that opens again on a send, until Back shows it', async () => {
    restoreStack([{ name: 'home' }, send])
    await showPopup()

    await vi.waitFor(() => expect(title()).toBe('Send bitcoin'))
    expect(balance()).toBeNull()

    await back()

    expect(homeIsHidden()).toBe(false)
  })
})

describe("a coin row's square", () => {
  it('asks again for content that did not load once its screen is back in front', async () => {
    const [inscription] = pictures

    if (!inscription) throw new Error('No inscription')

    const squareAt = (place: ScreenPlace) =>
      h(ScreenPlaceContext.Provider, { value: place }, h(InscriptionIcon, { inscription }))

    vi.stubGlobal('fetch', async () => {
      throw new Error('ord is unreachable')
    })
    await show(squareAt('front'))
    await settle()

    expect(screen().querySelector('iframe')).toBeNull()

    vi.stubGlobal('fetch', async () => new Response(new Uint8Array([1])))
    await show(squareAt('behind'))

    expect(screen().querySelector('iframe')).toBeNull()

    await show(squareAt('front'))
    await settle()

    expect(screen().querySelector('iframe')).not.toBeNull()
  })
})

describe("a coin's sheet", () => {
  it('closes as an inscription of the coin opens, so it is not left open over that page', async () => {
    const inscription = pictures[0]
    const coin = snapshotUtxo({ inscriptionCount: 1 })
    const closed = vi.fn()

    if (!inscription) throw new Error('No inscription')

    appState.value = walletState({ utxos: [coin], inscriptions: [inscription] })
    await show(h(CoinSheet, { coin, inscriptions: [inscription], onClose: closed }))
    await click(buttonNamed('#0'))

    expect(closed).toHaveBeenCalled()
    expect(currentScreen.value).toEqual({ name: 'inscription', inscriptionId: inscription.id })
  })
})
