import { browser } from 'wxt/browser'
import { sessionKeys } from '../../shared/storage-keys'
import { readStorageEntries, writeStorage } from '../storage/extension-storage'
import { hasSessionKey } from './session'

type LockState = 'locked' | 'unlocked'

const toolbarIcons = { 16: '/icon/16.png', 32: '/icon/32.png' } as const
const lockedToolbarIcons = { 16: '/icon-locked/16.png', 32: '/icon-locked/32.png' } as const

let turn: Promise<unknown> = Promise.resolve()

// While Saffron is locked its toolbar icon is grey and faded, so a glance tells whether it's open.
// One call at a time, so the icon is that of the state the last call read.
export function showLockState(): Promise<void> {
  const next = turn.then(show)

  turn = next.catch(() => undefined)

  return next
}

// Session storage keeps the state last shown, and Chrome forgets the icon it was given only when
// it forgets session storage. So a service worker that starts finds the state shown already, and
// loads no icon ahead of answering the page that woke it.
async function show(): Promise<void> {
  const kept = await readStorageEntries<string>('session', [
    sessionKeys.dataKey,
    sessionKeys.shownLockState,
  ])
  const state: LockState = hasSessionKey(kept[sessionKeys.dataKey]) ? 'unlocked' : 'locked'

  if (kept[sessionKeys.shownLockState] === state) return

  const unlocked = state === 'unlocked'

  await Promise.all([
    browser.action.setTitle({ title: unlocked ? 'Saffron' : 'Saffron (locked)' }),
    browser.action.setIcon({ path: unlocked ? toolbarIcons : lockedToolbarIcons }),
  ])
  await writeStorage('session', sessionKeys.shownLockState, state)
}
