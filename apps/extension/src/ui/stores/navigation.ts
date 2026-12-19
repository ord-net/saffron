import { computed, signal } from '@preact/signals'
import type { FeeOptions } from '@saffron/chain'
import type { SendPreview, StuckBump } from '../../shared/wallet-types'

import type { ContactDraft } from './contact-draft'

export type WalletSource = 'create' | 'import-mnemonic' | 'import-private-key' | 'ledger'

export type ImportSource = Extract<WalletSource, 'import-mnemonic' | 'import-private-key'>

// An inscription send that starts filled in: back to the wallet's ordinals address, to move it off
// a payment address, or along a path without a relative lock, which starts every lock on its coin
// again.
export type SendPreset = { recipient: string; pathIndex: number | null }

export type Screen =
  | { name: 'home' }
  | { name: 'receive' }
  | { name: 'send' }
  | { name: 'refresh'; pathIndex: number }
  | { name: 'send-inscription'; inscriptionId: string; preset?: SendPreset }
  // feeOptions: the rates the step before Review read, which Review weighs the fee against. Popup
  // memory keeps them with it, so they stay however long Review is open, and when it opens again.
  | { name: 'review'; preview: SendPreview; feeOptions: FeeOptions | null }
  | { name: 'bump'; kind: StuckBump; txid: string }
  | { name: 'consolidate' }
  | { name: 'sent'; txid: string; title: string }
  | { name: 'inscription'; inscriptionId: string }
  | { name: 'collection'; slug: string }
  | { name: 'wallets' }
  | { name: 'scan-addresses' }
  | { name: 'add-miniscript'; parentWalletId: string; allowSeedSwitch?: boolean }
  | { name: 'recovery-phrase'; walletId: string }
  | { name: 'wallet-details'; walletId: string }
  | { name: 'address-book'; contactDraft?: ContactDraft }
  | { name: 'settings' }
  | { name: 'welcome' }
  | { name: 'show-mnemonic' }
  | { name: 'confirm-mnemonic' }
  | { name: 'import-wallet'; source: ImportSource }
  | { name: 'connect-ledger' }
  | { name: 'set-password' }

// They hold a new wallet's draft, such as a new recovery phrase or an imported secret, in memory
// only.
export const onboardingScreens: ReadonlySet<Screen['name']> = new Set([
  'welcome',
  'show-mnemonic',
  'confirm-mnemonic',
  'import-wallet',
  'connect-ledger',
  'set-password',
])

// The screens of a send under way: its forms and its Review.
export const sendScreens: ReadonlySet<Screen['name']> = new Set([
  'send',
  'send-inscription',
  'refresh',
  'bump',
  'consolidate',
  'review',
])

// Where a screen on the page stands: in front, or kept behind the screen in front, hidden. Behind
// a send it keeps no sandbox frame.
export type ScreenPlace = 'front' | 'behind' | 'behind-send'

const home: Screen = { name: 'home' }
const stack = signal<Screen[]>([home])

export const screenStack = computed<readonly Screen[]>(() => stack.value)
export const currentScreen = computed(() => stack.value.at(-1) ?? home)
export const canGoBack = computed(() => stack.value.length > 1)

// Where Home stands while it is on the stack. A send's screens stay on the stack under what they
// open, such as the address book or the sent screen, so Home is behind a send until they are all
// left.
export const homePlace = computed<ScreenPlace | null>(() => {
  const screens = stack.value

  if (!screens.some((screen) => screen.name === 'home')) return null
  if (currentScreen.value.name === 'home') return 'front'

  return screens.some((screen) => sendScreens.has(screen.name)) ? 'behind-send' : 'behind'
})

export function navigate(screen: Screen): void {
  stack.value = [...stack.value, screen]
}

// Opens what a screen asked for and waited on, such as a send's Review, unless the user left that
// screen meanwhile.
export function navigateFrom(origin: Screen, screen: Screen): void {
  if (currentScreen.value !== origin) return

  navigate(screen)
}

export function replaceScreen(screen: Screen): void {
  stack.value = [...stack.value.slice(0, -1), screen]
}

export function goBack(): void {
  if (stack.value.length > 1) stack.value = stack.value.slice(0, -1)
}

export function resetTo(screen: Screen): void {
  stack.value = [screen]
}

export function restoreStack(screens: Screen[]): void {
  stack.value = screens.length > 0 ? screens : [home]
}
