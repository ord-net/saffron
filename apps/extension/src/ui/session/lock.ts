import { signal } from '@preact/signals'
import { browser } from 'wxt/browser'
import { sessionKeys } from '../../shared/storage-keys'
import {
  appState,
  clearUnlockedState,
  errorMessage,
  onLockedTransition,
  perform,
  refreshAppState,
  resetSyncTracking,
} from '../stores/app'
import { forgetFeeEstimates } from '../stores/fee-estimates'
import { clearSendDrafts } from '../stores/send-draft'
import { resetToStart } from '../stores/start-screen'
import { closesOnBlur } from '../stores/surface'
import { clearDraft } from '../stores/wallet-draft'

// Why the last Lock, from a button or the shortcut, failed. The popup shows it above any screen.
export const lockFailure = signal<string | null>(null)
let lockingInThisPage = false
let lockedDuringRequest = false

// The toolbar's popup closes once Saffron locked. The side panel, and the popup's page in a tab,
// stay open at the unlock screen.
export async function lockNow(): Promise<void> {
  if (lockingInThisPage) return

  lockFailure.value = null
  lockingInThisPage = true
  lockedDuringRequest = false

  try {
    await perform('vault.lock', null)
    lockingInThisPage = false
    lockedDuringRequest = false
    cleanupOnLock()
    clearUnlockedState()

    if (await closesOnBlur()) {
      window.close()
      return
    }

    await refreshAppState()
  } catch (error) {
    const observedLock = lockedDuringRequest

    lockingInThisPage = false
    lockedDuringRequest = false

    if (observedLock) {
      cleanupOnLock()
      clearUnlockedState()
      refreshAppState().catch(() => undefined)
    }

    lockFailure.value = errorMessage(error)
  } finally {
    lockingInThisPage = false
    lockedDuringRequest = false
  }
}

function cleanupOnLock(): void {
  clearDraft()
  resetToStart()
  clearSendDrafts()
  forgetFeeEstimates()
  resetSyncTracking()
}

// Follows a lock or an unlock done in another of Saffron's windows.
export function watchLock(): () => void {
  const stopTransitionCleanup = onLockedTransition(cleanupOnLock)
  const onChanged = (changes: Record<string, { newValue?: unknown }>) => {
    const change = changes[sessionKeys.dataKey]

    if (!change) return
    if (change.newValue) {
      // Only reset when an existing locked vault unlocks, never during first-vault creation.
      const wasLocked = Boolean(appState.value?.vault.exists && !appState.value.vault.unlocked)

      refreshAppState()
        .then((applied) => {
          if (applied && wasLocked && appState.value?.vault.unlocked) resetToStart()
        })
        .catch(() => undefined)
      return
    }

    if (lockingInThisPage) {
      lockedDuringRequest = true
      return
    }

    cleanupOnLock()
    clearUnlockedState()
    refreshAppState().catch(() => undefined)
  }

  browser.storage.session.onChanged.addListener(onChanged)

  return () => {
    stopTransitionCleanup()
    browser.storage.session.onChanged.removeListener(onChanged)
  }
}

// Cmd+L or Ctrl+L locks Saffron from any screen.
export function watchLockShortcut(): void {
  document.addEventListener('keydown', (event) => {
    if (event.key.toLowerCase() !== 'l' || event.altKey || event.shiftKey) return
    if (!(event.metaKey || event.ctrlKey) || !appState.value?.vault.unlocked) return

    event.preventDefault()
    lockNow()
  })
}
