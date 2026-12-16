import type { ChainEndpoints } from '@saffron/chain'
import { buildNetwork } from '../../config/network'
import { canTrustPortal, isOwnPortal } from '../../config/portal'
import { type AutoLock, autoLockChoices } from '../../shared/auto-lock'
import { localKeys } from '../../shared/storage-keys'
import { type Surface, surfaces } from '../../shared/surface'
import {
  type InscriptionAddresses,
  inscriptionAddressChoices,
  type Settings,
  type WalletNetwork,
} from '../../shared/wallet-types'
import { readStorage, writeStorage } from '../storage/extension-storage'

export const defaultAutoLockMinutes = 15 satisfies AutoLock
export const defaultToolbarOpens = 'popup' satisfies Surface

const defaultSettings: Omit<Settings, 'network'> = {
  autoLockMinutes: defaultAutoLockMinutes,
  toolbarOpens: defaultToolbarOpens,
  endpoints: {},
  trustedPortals: [],
  defaultPortal: null,
  collections: true,
  inscriptionAddresses: 'primary',
}
const switchedOffListeners = new Set<() => void>()
let pendingChange: Promise<unknown> = Promise.resolve()

export function settingsFromStored(stored: Partial<Settings> | null | undefined): Settings {
  return withBuildPortals({ ...defaultSettings, ...stored, network: buildNetwork() })
}

// The network is the build's, whatever an earlier build stored as one.
export async function loadSettings(): Promise<Settings> {
  return settingsFromStored(await readStorage<Partial<Settings>>('local', localKeys.settings))
}

// A portal only another build may trust, such as a local one a development build trusted, is
// dropped. So is this build's own, which an earlier build kept once the user signed in there.
function withBuildPortals(settings: Settings): Settings {
  const trustedPortals = settings.trustedPortals.filter(
    (portal) => canTrustPortal(portal) && !isOwnPortal(portal),
  )
  const { defaultPortal } = settings

  return {
    ...settings,
    trustedPortals,
    defaultPortal: defaultPortal && trustedPortals.includes(defaultPortal) ? defaultPortal : null,
  }
}

export async function setAutoLockMinutes(minutes: AutoLock): Promise<void> {
  if (!autoLockChoices.some((choice) => choice === minutes)) {
    throw new Error('Choose one of the offered auto-lock times')
  }

  await changeSettings((settings) => ({ ...settings, autoLockMinutes: minutes }))
}

export async function setToolbarOpens(surface: Surface): Promise<void> {
  if (!surfaces.includes(surface)) throw new Error('Choose the popup or the side panel')

  await changeSettings((settings) => ({ ...settings, toolbarOpens: surface }))
}

// A read of the collections API under way as they are switched off asks nothing more.
export function onCollectionsSwitchedOff(listener: () => void): void {
  switchedOffListeners.add(listener)
}

export async function setCollections(enabled: boolean): Promise<void> {
  await changeSettings((settings) => ({ ...settings, collections: enabled }))

  if (!enabled) for (const listener of switchedOffListeners) listener()
}

export async function setInscriptionAddresses(addresses: InscriptionAddresses): Promise<void> {
  if (!inscriptionAddressChoices.includes(addresses)) {
    throw new Error('Choose the primary address or all addresses')
  }

  await changeSettings((settings) => ({ ...settings, inscriptionAddresses: addresses }))
}

export async function saveEndpoints(
  network: WalletNetwork,
  endpoints: ChainEndpoints | null,
  beforeSave?: (current: Settings) => void,
): Promise<void> {
  await changeSettings((settings) => {
    beforeSave?.(settings)
    const { [network]: _replaced, ...others } = settings.endpoints

    return { ...settings, endpoints: endpoints ? { ...others, [network]: endpoints } : others }
  })
}

// One change at a time, each over what the one before it wrote, so two under way together can't
// write over each other: a portal taken off the list isn't put back by a change to another setting.
export function changeSettings(change: (settings: Settings) => Settings): Promise<void> {
  const changed = pendingChange.then(async () =>
    writeStorage('local', localKeys.settings, change(await loadSettings())),
  )

  pendingChange = changed.catch(() => undefined)

  return changed
}

// Resolves once every settings change queued so far has landed or failed.
export function settingsChangesSettled(): Promise<unknown> {
  return pendingChange
}
