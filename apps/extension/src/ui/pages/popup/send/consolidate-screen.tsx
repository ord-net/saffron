import { Button } from '@saffron/ui'
import { useState } from 'preact/hooks'
import type { SpendOption } from '../../../../shared/wallet-types'
import { FeePicker } from '../../../components/fee-picker'
import { Screen } from '../../../components/screen'
import { useSecrets } from '../../../components/secret-fields'
import { SyncErrorCard } from '../../../components/sync-error-card'
import { bumpTitles } from '../../../format/fee-bump'
import { usePeriodicSync } from '../../../hooks/periodic-sync'
import { activeWallet, errorMessage, perform, syncError } from '../../../stores/app'
import { recentFeeOptions } from '../../../stores/fee-estimates'
import { currentScreen, navigateFrom } from '../../../stores/navigation'
import { SpendPathPicker } from './spend-path-picker'

const title = bumpTitles.consolidate

export function ConsolidateScreen() {
  const [feeRate, setFeeRate] = useState<number | null>(null)
  const [spendOption, setSpendOption] = useState<SpendOption | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [preparing, setPreparing] = useState(false)
  const secrets = useSecrets(spendOption)
  const hasPaths = activeWallet.value?.kind === 'miniscript'
  const ready = feeRate !== null && (!hasPaths || spendOption !== null) && secrets.complete

  usePeriodicSync('sending')

  async function review(event: Event) {
    event.preventDefault()

    if (!ready || feeRate === null) return

    const origin = currentScreen.value

    setPreparing(true)
    setProblem(null)

    try {
      const preview = await perform('send.prepareConsolidation', {
        feeRate,
        pathIndex: spendOption?.pathIndex ?? null,
        preimages: secrets.preimages,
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
      <Screen title={title} walletHeader="full">
        <SyncErrorCard />
      </Screen>
    )
  }

  return (
    <form class="contents" onSubmit={review}>
      <Screen
        title={title}
        walletHeader="full"
        error={problem}
        footer={
          <Button type="submit" fullWidth loading={preparing} disabled={!ready}>
            Review
          </Button>
        }
      >
        <p class="text-sm leading-relaxed text-content-muted">
          Combines every plain coin Send can spend into one, so later sends spend fewer coins. Coins
          with inscriptions, pending ones, and coins Saffron or you protect stay as they are.
        </p>
        {hasPaths && (
          <SpendPathPicker
            preferred={null}
            only={null}
            cosigners={false}
            onSelect={setSpendOption}
          />
        )}
        {secrets.fields}
        <FeePicker onRateChange={setFeeRate} />
      </Screen>
    </form>
  )
}
