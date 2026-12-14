import { Tabs } from '@saffron/ui'
import { useEffect, useRef, useState } from 'preact/hooks'
import { SyncErrorCard } from '../../../components/sync-error-card'
import { SyncingPlaceholder } from '../../../components/syncing-placeholder'
import { WalletHeader } from '../../../components/wallet-header'
import { useCollections } from '../../../hooks/collections'
import { usePeriodicSync } from '../../../hooks/periodic-sync'
import { ScreenPlaceContext, useScreenPlace } from '../../../hooks/screen-place'
import { snapshot, syncError } from '../../../stores/app'
import { prefetchFees } from '../../../stores/fee-estimates'
import {
  type HomeTab,
  homeTabLabels,
  homeTabWaits,
  offeredHomeTabs,
  shownHomeTab,
  storedHomeTab,
  storeHomeTab,
} from '../../../stores/home-tab'
import { ActivityTab } from './activity-tab'
import { BackupReminder } from './backup-reminder'
import { BalanceSummary } from './balance-summary'
import { CoinsTab } from './coins-tab'
import { HomeDock } from './home-dock'
import { InscriptionsTab } from './inscriptions-tab'
import { RefreshNotice } from './refresh-notice'

export function HomeScreen() {
  const [tab, setTab] = useState<HomeTab>(storedHomeTab)
  const offeredTabs = offeredHomeTabs(snapshot.value)
  const shownTab = shownHomeTab(tab, offeredTabs)
  const inFront = useScreenPlace() === 'front'

  // Kept on the page behind another screen, Home asks for nothing, and asks again as it comes back.
  usePeriodicSync('browsing', inFront)
  useCollections(inFront && shownTab !== 'inscriptions')
  useEffect(() => {
    if (inFront) prefetchFees()
  }, [inFront, snapshot.value?.syncedAt])

  // A tab the wallet's snapshot doesn't offer stays away: Home keeps the one it showed instead, so an
  // inscription arriving later doesn't pull Home to it. A wallet with no snapshot yet changes nothing,
  // and neither does a snapshot that comes while Home is behind another screen: the one it comes
  // back to decides.
  useEffect(() => {
    if (!inFront || shownTab === tab || !snapshot.value) return

    storeHomeTab(shownTab)
    setTab(shownTab)
  }, [inFront, shownTab, tab])

  return (
    <div class="flex h-full flex-col">
      <header class="shrink-0">
        <WalletHeader />
      </header>

      {!syncError.value && <HomeDock />}
      <main class="flex flex-1 flex-col gap-4 overflow-y-auto px-4 pb-4">
        <BackupReminder />
        {syncError.value ? (
          <SyncErrorCard />
        ) : (
          <>
            <BalanceSummary />
            <RefreshNotice />
            <div>
              <Tabs
                label="Wallet contents"
                selected={shownTab}
                onSelect={(next: HomeTab) => {
                  storeHomeTab(next)
                  setTab(next)
                }}
                tabs={offeredTabs.map((value) => ({
                  value,
                  label: homeTabLabels[value],
                  mark: homeTabWaits(value, snapshot.value) && <WaitingDot />,
                }))}
                panelClass="pt-2.5"
              >
                {offeredTabs.includes('inscriptions') && (
                  <KeptInscriptions selected={shownTab === 'inscriptions'} />
                )}
                {!snapshot.value && <SyncingPlaceholder />}
                {snapshot.value && shownTab === 'activity' && <ActivityTab />}
                {snapshot.value && shownTab === 'coins' && <CoinsTab />}
              </Tabs>
            </div>
          </>
        )}
      </main>
    </div>
  )
}

// Amber, the colour of what waits, with words for a screen reader.
function WaitingDot() {
  return (
    <>
      <span class="block size-1.5 rounded-full bg-warning" aria-hidden="true" />
      <span class="sr-only"> has a pending transaction</span>
    </>
  )
}

// Keep drawn tiles in place after the first visit. A hidden tab follows the same frame
// rules as Home behind another screen, including dropping every frame behind a send.
function KeptInscriptions({ selected }: { selected: boolean }) {
  const place = useScreenPlace()
  const opened = useRef(false)

  if (selected) opened.current = true
  if (!opened.current) return null

  return (
    <div hidden={!selected}>
      <ScreenPlaceContext.Provider value={!selected && place === 'front' ? 'behind' : place}>
        <InscriptionsTab />
      </ScreenPlaceContext.Provider>
    </div>
  )
}
