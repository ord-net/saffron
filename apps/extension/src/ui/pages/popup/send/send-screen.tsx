import {
  AmountInput,
  Button,
  formatBitcoin,
  groupClass,
  Notice,
  parseBitcoinAmount,
} from '@saffron/ui'
import { useMemo, useState } from 'preact/hooks'
import {
  customFeeHandoffMessage,
  localRatesNote,
  maximumHandoffMessage,
  pickedCoinsHandoffMessage,
  portalRateMessage,
} from '../../../../shared/spend-path'
import type { CosignedPath, SnapshotUtxo, SpendOption } from '../../../../shared/wallet-types'
import { customRateAdvice, FeePicker } from '../../../components/fee-picker'
import { Screen } from '../../../components/screen'
import { useSecrets } from '../../../components/secret-fields'
import { SyncErrorCard } from '../../../components/sync-error-card'
import { parseFeeRate } from '../../../format/fee-rate'
import { useMaximumAmount } from '../../../hooks/maximum-amount'
import { usePeriodicSync } from '../../../hooks/periodic-sync'
import { usePortalOpener } from '../../../hooks/portal-opener'
import { useReadAhead } from '../../../hooks/read-ahead'
import {
  activeWallet,
  errorMessage,
  perform,
  snapshot,
  snapshotSyncedAt,
  syncError,
} from '../../../stores/app'
import { recentFeeOptions } from '../../../stores/fee-estimates'
import { currentScreen, navigateFrom } from '../../../stores/navigation'
import {
  bitcoinDraftKey,
  emptySendDraft,
  type SendDraft,
  sendDrafts,
  updateDraft,
} from '../../../stores/send-draft'
import { CoinPicker, CoinPickerLink, currentPicks, pickedValue } from './coin-picker'
import { ContinueInPortal } from './continue-in-portal'
import { useRecipientInput } from './recipient-input'
import { SpendPathPicker } from './spend-path-picker'

const title = 'Send bitcoin'
const noUtxos: readonly SnapshotUtxo[] = []

export function SendScreen() {
  const { recipient, amount, sendMax, fee, pathIndex, coins, coinPicker } =
    sendDrafts.value[bitcoinDraftKey] ?? emptySendDraft
  const change = (fields: Partial<SendDraft>) => updateDraft(bitcoinDraftKey, fields)
  // The path picker is off screen while choosing coins. Its available balance belongs to the
  // snapshot we left, and a restored coin picker has not read the path yet.
  const syncedAt = snapshotSyncedAt.value
  const [pickerVisit, setPickerVisit] = useState<{ syncedAt?: number | undefined } | null>(
    coinPicker ? {} : null,
  )
  const [preparing, setPreparing] = useState(false)
  const portal = usePortalOpener(activeWallet.value?.id ?? null)
  const destination = useRecipientInput(
    recipient,
    (value) => change({ recipient: value }),
    'bitcoin',
    { autoFocus: pickerVisit === null, disabled: preparing || portal.opening },
  )
  const [feeRate, setFeeRate] = useState<number | null>(() =>
    fee.speed === 'custom'
      ? parseFeeRate(fee.customRate)
      : (recentFeeOptions()?.[fee.speed] ?? null),
  )
  const [problem, setProblem] = useState<string | null>(null)
  const [spendOption, setSpendOption] = useState<SpendOption | null>(null)
  const [cosignedPath, setCosignedPath] = useState<CosignedPath | null>(null)
  const secrets = useSecrets(spendOption)
  const hasPaths = activeWallet.value?.kind === 'miniscript'
  const utxos = snapshot.value?.utxos ?? noUtxos
  const picks = useMemo(() => (coins ? currentPicks(coins, utxos) : null), [coins, utxos])
  const pickedTotal = useMemo(() => (picks ? pickedValue(picks, utxos) : null), [picks, utxos])
  const dropped = coins && picks ? coins.outpoints.length - picks.outpoints.length : 0
  const chosenPath = spendOption ?? cosignedPath
  const available = hasPaths ? chosenPath?.ready : snapshot.value?.balances.available
  const waiting = BigInt(chosenPath?.waiting ?? 0)
  const amountHint =
    pickedTotal !== null
      ? `Picked: ${formatBitcoin(pickedTotal)} BTC`
      : cosignedPath && sendMax
        ? maximumHandoffMessage
        : available === undefined
          ? undefined
          : `Available: ${formatBitcoin(BigInt(available))} BTC${waiting > 0n ? `, ${formatBitcoin(waiting)} BTC waiting` : ''}`
  const parsed = sendMax || amount === '' ? null : parseBitcoinAmount(amount)
  const sats = parsed?.sats ?? null
  const amountError = parsed?.error ?? null
  const sendable =
    !coinPicker &&
    destination.valid &&
    feeRate !== null &&
    (!hasPaths || spendOption !== null) &&
    (!picks || picks.outpoints.length > 0)
  const ready = sendable && (sendMax || (sats ?? 0n) > 0n) && secrets.complete
  const pickedForPortal = cosignedPath !== null && picks !== null
  const portalFee = fee.speed === 'custom' ? null : fee.speed
  const customFeeForPortal = cosignedPath !== null && portalFee === null
  const canContinueInPortal =
    cosignedPath !== null &&
    !pickedForPortal &&
    !customFeeForPortal &&
    (recipient.trim() === '' || destination.valid) &&
    (sendMax || amount.trim() === '' || amountError === null)
  const maximum = useMaximumAmount(
    sendMax && sendable
      ? {
          recipient: recipient.trim(),
          feeRate,
          pathIndex: spendOption?.pathIndex ?? null,
          coins: picks,
        }
      : null,
  )

  usePeriodicSync('sending')
  useReadAhead(
    cosignedPath === null && ready && feeRate !== null
      ? {
          kind: 'bitcoin',
          recipient: recipient.trim(),
          amount: sendMax ? 'max' : String(sats),
          feeRate,
          pathIndex: spendOption?.pathIndex ?? null,
          coins: picks,
        }
      : null,
  )

  async function review(event: Event) {
    event.preventDefault()

    if (cosignedPath !== null) {
      if (!canContinueInPortal || portalFee === null) return

      await portal.handOver(
        bitcoinDraftKey,
        {
          kind: 'bitcoin',
          recipient: recipient.trim(),
          amount: sendMax ? '' : amount,
          sendMax,
          pathIndex: cosignedPath.pathIndex,
          fee: portalFee,
        },
        cosignedPath,
      )
      return
    }

    if (!ready || feeRate === null) return

    const origin = currentScreen.value

    setPreparing(true)
    setProblem(null)

    try {
      const preview = await perform('send.prepareBitcoin', {
        recipient: recipient.trim(),
        amount: sendMax ? 'max' : String(sats),
        feeRate,
        pathIndex: spendOption?.pathIndex ?? null,
        preimages: secrets.preimages,
        coins: picks,
      })

      navigateFrom(origin, { name: 'review', preview, feeOptions: recentFeeOptions() })
    } catch (caught) {
      setProblem(errorMessage(caught))
    } finally {
      setPreparing(false)
    }
  }

  if (destination.picker) return destination.picker

  if (syncError.value) {
    return (
      <Screen title={title} walletHeader="full">
        <SyncErrorCard />
      </Screen>
    )
  }

  if (coinPicker) {
    return (
      <CoinPicker
        coins={coinPicker.picks}
        applied={coins !== null}
        utxos={utxos}
        available={!hasPaths || pickerVisit?.syncedAt === syncedAt ? available : undefined}
        target={sats !== null && sats > 0n ? sats : null}
        sendMax={sendMax}
        onChange={(picks) => change({ coinPicker: { picks } })}
        onBack={() => change({ coinPicker: null })}
        onApply={(coins) => change({ coins, coinPicker: null })}
      />
    )
  }

  return (
    <form class="contents" onSubmit={review}>
      <Screen
        title={title}
        walletHeader="full"
        error={cosignedPath ? portal.error : problem}
        footer={
          cosignedPath ? (
            <ContinueInPortal
              portal={portal}
              path={cosignedPath}
              opening={portal.opening}
              disabled={!canContinueInPortal}
            />
          ) : (
            <Button type="submit" fullWidth loading={preparing} disabled={!ready}>
              Review
            </Button>
          )
        }
      >
        {destination.field}
        <div class={`send-amount @container shrink-0 px-4 py-4 ${groupClass}`}>
          <AmountInput
            size="large"
            editableMaximum
            amount={amount}
            maximum={sendMax ? maximum : null}
            error={amountError}
            hint={amountHint}
            onAmountChange={(value) => change({ amount: value, sendMax: false })}
            onMaximumChange={(pressed) => change({ sendMax: pressed })}
          />
        </div>
        {hasPaths && (
          <SpendPathPicker
            preferred={pathIndex}
            only={null}
            refusal={portal.error}
            onSelect={(option) => {
              setSpendOption(option)
              if (option) change({ pathIndex: option.pathIndex })
            }}
            onSelectCosigned={(path) => {
              setCosignedPath(path)
              if (path) change({ pathIndex: path.pathIndex })
            }}
          />
        )}
        {!cosignedPath && secrets.fields}
        <FeePicker
          inlineCustom
          initial={fee}
          withoutEstimates={cosignedPath ? portalRateMessage : customRateAdvice}
          ratesNote={cosignedPath ? localRatesNote : null}
          onRateChange={setFeeRate}
          onChoiceChange={(choice) => change({ fee: choice })}
        />
        {customFeeForPortal && <Notice tone="info">{customFeeHandoffMessage}</Notice>}
        {(!cosignedPath || pickedForPortal) && (
          <CoinPickerLink
            picks={picks}
            dropped={dropped}
            autoFocus={pickerVisit !== null}
            disabled={preparing}
            onClick={() => {
              setPickerVisit({ syncedAt })
              change({ coinPicker: { picks: coins } })
            }}
          />
        )}
        {pickedForPortal && <Notice tone="info">{pickedCoinsHandoffMessage}</Notice>}
      </Screen>
    </form>
  )
}
