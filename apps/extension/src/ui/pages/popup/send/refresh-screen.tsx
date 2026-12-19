import { Button, formatBitcoin } from '@saffron/ui'
import { useState } from 'preact/hooks'
import type { SpendOption } from '../../../../shared/wallet-types'
import { FeePicker } from '../../../components/fee-picker'
import { Screen } from '../../../components/screen'
import { SyncErrorCard } from '../../../components/sync-error-card'
import { usePeriodicSync } from '../../../hooks/periodic-sync'
import { errorMessage, perform, syncError } from '../../../stores/app'
import { recentFeeOptions } from '../../../stores/fee-estimates'
import { currentScreen, navigateFrom } from '../../../stores/navigation'
import { SpendPathPicker } from './spend-path-picker'

export function RefreshScreen({ pathIndex }: { pathIndex: number }) {
  const [feeRate, setFeeRate] = useState<number | null>(null)
  const [spendOption, setSpendOption] = useState<SpendOption | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [preparing, setPreparing] = useState(false)
  const ready = feeRate !== null && spendOption !== null && BigInt(spendOption.ready) > 0n

  usePeriodicSync('sending')

  async function review(event: Event) {
    event.preventDefault()

    if (!ready || feeRate === null || spendOption === null) return

    const origin = currentScreen.value

    setPreparing(true)
    setProblem(null)

    try {
      const preview = await perform('send.prepareRefresh', {
        feeRate,
        pathIndex: spendOption.pathIndex,
      })

      navigateFrom(origin, { name: 'review', preview, feeOptions: recentFeeOptions() })
    } catch (caught) {
      setProblem(errorMessage(caught))
    } finally {
      setPreparing(false)
    }
  }

  if (syncError.value) {
    return (
      <Screen title="Refresh coins" walletHeader="full">
        <SyncErrorCard />
      </Screen>
    )
  }

  return (
    <form class="contents" onSubmit={review}>
      <Screen
        title="Refresh coins"
        walletHeader="full"
        error={problem}
        footer={
          <Button type="submit" fullWidth loading={preparing} disabled={!ready}>
            Review
          </Button>
        }
      >
        <p class="text-sm leading-relaxed text-content-muted" data-testid="refresh-amount">
          Sends {spendOption ? `${formatBitcoin(BigInt(spendOption.ready))} BTC, ` : ''}everything
          this path can spend, back to this wallet. Timelocks restart.
        </p>
        <SpendPathPicker preferred={pathIndex} only={[pathIndex]} onSelect={setSpendOption} />
        <FeePicker onRateChange={setFeeRate} />
      </Screen>
    </form>
  )
}
