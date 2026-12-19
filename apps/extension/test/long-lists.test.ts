import { h } from 'preact'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import { firstRowCount } from '../src/ui/hooks/first-rows'
import { HomeScreen } from '../src/ui/pages/popup/home/home-screen'
import { SendScreen } from '../src/ui/pages/popup/send/send-screen'
import { appState, resetSyncTracking } from '../src/ui/stores/app'
import { clearSendDrafts } from '../src/ui/stores/send-draft'
import {
  buttonNamed,
  click,
  screen,
  serve,
  settle,
  show,
  snapshotInscription,
  snapshotUtxo,
  walletState,
} from './popup-render'

const total = firstRowCount + 50
const coins = Array.from({ length: total }, (_, position) =>
  snapshotUtxo({ outpoint: `${position.toString(16).padStart(64, '0')}:0` }),
)
const inscriptions = Array.from({ length: total }, (_, position) =>
  snapshotInscription({
    id: `inscription${position}i0`,
    number: position,
    contentType: 'image/png',
  }),
)

function rows(list: string): number {
  return screen().querySelectorAll(`[aria-label="${list}"] li`).length
}

describe('a long list', () => {
  beforeEach(() => {
    fakeBrowser.reset()
    resetSyncTracking()
    serve(() => 'hold')
    appState.value = walletState({ utxos: coins, inscriptions })
  })

  afterEach(async () => {
    clearSendDrafts()
    await show(null)
  })

  it.each([
    ['Inscriptions', 'Inscriptions'],
    ['Coins', 'Coins'],
  ])("draws the first rows of Home's %s tab, and the rest on request", async (tab, list) => {
    await show(h(HomeScreen, {}))
    await click(buttonNamed(tab))

    expect(rows(list)).toBe(firstRowCount)

    await click(buttonNamed(`Show all ${total}`))

    expect(rows(list)).toBe(total)
    expect(buttonNamed(`Show all ${total}`)).toBeUndefined()
  })

  it('keeps a list shown whole whole as coins join it', async () => {
    await show(h(HomeScreen, {}))
    await click(buttonNamed('Coins'))
    await click(buttonNamed(`Show all ${total}`))

    const joined = snapshotUtxo({ outpoint: `${'f'.repeat(64)}:0` })

    appState.value = walletState({ utxos: [...coins, joined], inscriptions })
    await settle()

    expect(rows('Coins')).toBe(total + 1)
    expect(screen().textContent).not.toContain('Show all')
  })

  it("draws the first of Send's coins to pick, and the rest on request", async () => {
    await show(h(SendScreen, {}))
    await settle()
    await click(buttonNamed('CoinsAutomatic'))

    expect(rows('Coins to spend')).toBe(firstRowCount)

    await click(buttonNamed(`Show all ${total}`))

    expect(rows('Coins to spend')).toBe(total)
  })

  it('draws a short list whole, with nothing to show', async () => {
    appState.value = walletState({ utxos: coins.slice(0, firstRowCount), inscriptions })
    await show(h(HomeScreen, {}))
    await click(buttonNamed('Coins'))

    expect(rows('Coins')).toBe(firstRowCount)
    expect(screen().textContent).not.toContain('Show all')
  })
})
