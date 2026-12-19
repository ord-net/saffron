import type { FeeOptions } from '@saffron/chain'
import { maximumFeeRate } from '@saffron/core'
import {
  ArrowDownIcon,
  ArrowUpIcon,
  Badge,
  Button,
  CloseIcon,
  formatFeeRate,
  groupClass,
  Notice,
  SwapIcon,
  shortTransactionId,
  trackClass,
  trackCornerClass,
} from '@saffron/ui'
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { ActivityEntry, SpendOption, StuckBump } from '../../../../shared/wallet-types'
import { CoinAmount } from '../../../components/coin-row'
import { Screen } from '../../../components/screen'
import { useSecrets } from '../../../components/secret-fields'
import { SyncErrorCard } from '../../../components/sync-error-card'
import {
  type ActivityDirection,
  activityDirection,
  activityDirectionLabels,
} from '../../../format/activity'
import {
  beatsStuckRate,
  bumpPresets,
  bumpRateDelta,
  bumpRateProblem,
  formatRateNumber,
  isTooLowForBump,
  minimumStepRate,
  stepBumpRate,
  suggestedBumpRate,
} from '../../../format/bump-rate'
import { bumpTitles, cancelNotice } from '../../../format/fee-bump'
import { parseFeeRate, stepFeeRate } from '../../../format/fee-rate'
import { usePeriodicSync } from '../../../hooks/periodic-sync'
import { activeWallet, errorMessage, perform, snapshot, syncError } from '../../../stores/app'
import { estimateFees, recentFeeOptions } from '../../../stores/fee-estimates'
import { currentScreen, navigateFrom } from '../../../stores/navigation'
import { SpendPathPicker } from './spend-path-picker'

const operations = {
  'speed-up': 'send.prepareSpeedUp',
  cancel: 'send.prepareCancel',
  child: 'send.prepareChild',
} as const

const presetGridColumns: Record<number, string> = {
  1: 'grid-cols-1',
  2: 'grid-cols-2',
  3: 'grid-cols-3',
  4: 'grid-cols-4',
}

export function BumpScreen({ kind, txid }: { kind: StuckBump; txid: string }) {
  const entry = snapshot.value?.activity.find((item) => item.txid === txid) ?? null
  const bump = entry?.bump ?? null
  const stuckRate = bump?.feeRate ?? null
  const syncedAt = snapshot.value?.syncedAt

  const [estimates, setEstimates] = useState<FeeOptions | null>(recentFeeOptions)
  const [estimateError, setEstimateError] = useState<string | null>(null)
  const [rateInput, setRateInput] = useState<string>(() => {
    const initial = suggestedBumpRate(stuckRate, recentFeeOptions())

    return initial === null ? '' : String(initial)
  })
  const [spendOption, setSpendOption] = useState<SpendOption | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [preparing, setPreparing] = useState(false)
  const edited = useRef(false)
  const rateInputId = useId()
  const rateErrorId = useId()

  const secrets = useSecrets(spendOption)
  const hasPaths = activeWallet.value?.kind === 'miniscript'
  const title = bumpTitles[kind]
  const parsedRate = parseFeeRate(rateInput)
  const rateProblem = bumpRateProblem(rateInput, parsedRate, stuckRate)
  const tooLow = isTooLowForBump(parsedRate, stuckRate)
  const validRate = parsedRate !== null && beatsStuckRate(parsedRate, stuckRate) ? parsedRate : null
  const delta = bumpRateDelta(validRate, stuckRate)
  const presets = bumpPresets(stuckRate, estimates)
  const floor = minimumStepRate(stuckRate)
  const suggested = suggestedBumpRate(stuckRate, estimates)
  const atFloor = parsedRate !== null && parsedRate <= floor
  const atCeiling = parsedRate !== null && parsedRate >= maximumFeeRate
  const ready = validRate !== null && (!hasPaths || spendOption !== null) && secrets.complete

  usePeriodicSync('sending')

  useLayoutEffect(() => {
    let active = true

    estimateFees()
      .then((loaded) => {
        if (!active) return

        setEstimates(loaded)
        setEstimateError(null)
      })
      .catch((caught) => {
        if (!active) return

        setEstimates(null)
        setEstimateError(errorMessage(caught))
      })

    return () => {
      active = false
    }
  }, [syncedAt])

  useEffect(() => {
    edited.current = false
    setProblem(null)
    setRateInput(suggested === null ? '' : String(suggested))
  }, [txid])

  useEffect(() => {
    if (edited.current || suggested === null) return

    setRateInput(String(suggested))
  }, [suggested])

  function editRate(next: string) {
    edited.current = true
    setRateInput(next)
    setProblem(null)
  }

  function stepRate(deltaStep: 1 | -1) {
    editRate(stepBumpRate(rateInput, deltaStep, stuckRate, suggested ?? floor))
  }

  function handleRateKey(event: KeyboardEvent) {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return

    event.preventDefault()
    editRate(
      stepFeeRate(rateInput, event.key === 'ArrowUp' ? 1 : -1, event.shiftKey, suggested ?? floor),
    )
  }

  async function review(event: Event) {
    event.preventDefault()

    if (!ready || validRate === null) return

    const origin = currentScreen.value

    setPreparing(true)
    setProblem(null)

    try {
      const preview = await perform(operations[kind], {
        txid,
        feeRate: validRate,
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

  const presetColumns = presetGridColumns[presets.length] ?? 'grid-cols-4'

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
        {entry && <BumpTransactionCard entry={entry} kind={kind} />}

        <div class={`overflow-hidden ${groupClass}`}>
          <div class="flex flex-col gap-2.5 p-3.5">
            <div class="flex items-center justify-between gap-2">
              <label for={rateInputId} class="text-[12.5px] font-medium text-content-muted">
                New fee rate
              </label>
              {tooLow ? (
                <Badge tone="danger">Too low</Badge>
              ) : (
                delta !== null && (
                  <Badge tone="success">
                    <span class="tabular-nums" data-testid="bump-rate-delta">
                      +{formatFeeRate(delta)}
                    </span>
                  </Badge>
                )
              )}
            </div>

            <div class="flex items-center justify-between gap-2.5">
              <div class="flex min-w-0 flex-1 items-baseline gap-1.5">
                <input
                  id={rateInputId}
                  type="text"
                  inputMode="decimal"
                  aria-invalid={rateProblem !== null}
                  aria-describedby={rateProblem !== null ? rateErrorId : undefined}
                  placeholder={suggested !== null ? String(suggested) : undefined}
                  value={rateInput}
                  onInput={(event) => editRate(event.currentTarget.value)}
                  onKeyDown={handleRateKey}
                  class={[
                    'w-auto min-w-[1.5ch] max-w-full border-b bg-transparent py-0.5 text-[34px] leading-[1.05] font-semibold tracking-tight tabular-nums outline-none [field-sizing:content] placeholder:text-content-faint',
                    rateProblem !== null
                      ? 'border-danger text-danger'
                      : 'border-transparent text-content focus:border-line',
                  ].join(' ')}
                />
                <span class="shrink-0 text-sm font-medium text-content-muted">sat/vB</span>
              </div>

              <div class="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  aria-label="Decrease fee rate"
                  disabled={atFloor}
                  onClick={() => stepRate(-1)}
                  class="sunk flex size-[30px] items-center justify-center rounded-[calc(var(--saffron-radius-control)-2px)] border border-edge text-[15px] font-medium text-content transition-colors hover:border-content-faint hover:bg-surface-raised disabled:cursor-not-allowed disabled:opacity-35"
                >
                  {'\u2212'}
                </button>
                <button
                  type="button"
                  aria-label="Increase fee rate"
                  disabled={atCeiling}
                  onClick={() => stepRate(1)}
                  class="sunk flex size-[30px] items-center justify-center rounded-[calc(var(--saffron-radius-control)-2px)] border border-edge text-[15px] font-medium text-content transition-colors hover:border-content-faint hover:bg-surface-raised disabled:cursor-not-allowed disabled:opacity-35"
                >
                  +
                </button>
              </div>
            </div>

            {rateProblem !== null && (
              <p id={rateErrorId} class="text-xs text-danger">
                {rateProblem}
              </p>
            )}
          </div>

          {presets.length > 0 && (
            <div class="balance-parts border-t border-line px-3.5 pt-[11px] pb-3">
              <div class={`grid gap-0.5 ${presetColumns} ${trackClass}`}>
                {presets.map((preset) => {
                  const selected = validRate !== null && Math.abs(validRate - preset.rate) < 0.005

                  return (
                    <button
                      key={`${preset.label}-${preset.rate}`}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => editRate(String(preset.rate))}
                      class={[
                        'flex h-10 flex-col items-center justify-center gap-0.5 border px-0.5 text-[12.5px] font-medium transition-colors',
                        trackCornerClass,
                        selected
                          ? 'border-bitcoin/28 bg-bitcoin/14 text-bitcoin'
                          : 'border-transparent text-content-muted hover:text-content',
                      ].join(' ')}
                    >
                      <span>{preset.label}</span>
                      <span
                        class={`text-[11px] font-normal tabular-nums ${selected ? 'text-bitcoin/85' : 'text-content-muted'}`}
                      >
                        {formatRateNumber(preset.rate)}
                      </span>
                    </button>
                  )
                })}
              </div>
            </div>
          )}
        </div>

        {estimateError && (
          <Notice>Couldn&apos;t estimate fees ({estimateError}). Enter a fee rate above.</Notice>
        )}

        {hasPaths && (
          <SpendPathPicker
            preferred={null}
            only={null}
            cosigners={false}
            onSelect={setSpendOption}
          />
        )}
        {secrets.fields}

        {kind === 'cancel' && <Notice tone="warning">{cancelNotice}</Notice>}
      </Screen>
    </form>
  )
}

function BumpTransactionCard({ entry, kind }: { entry: ActivityEntry; kind: StuckBump }) {
  const direction = activityDirection(entry)
  const bump = entry.bump

  return (
    <div class={`flex items-center gap-3 px-3.5 py-3 ${groupClass}`}>
      <BumpMark direction={direction} kind={kind} />
      <div class="flex min-w-0 flex-1 flex-col gap-1">
        <div class="flex items-baseline justify-between gap-2">
          <div class="flex min-w-0 items-center gap-1.5 text-[13.5px] leading-tight font-medium">
            <span>{activityDirectionLabels[direction]}</span>
            {bump?.withParent && <Badge tone="neutral">With parent</Badge>}
          </div>
          <span
            class={`shrink-0 text-[13.5px] leading-tight font-semibold tabular-nums ${direction === 'received' ? 'text-success' : ''}`}
          >
            <CoinAmount sats={BigInt(entry.netValue)} signed textClass="text-[13.5px]" /> BTC
          </span>
        </div>
        <div class="flex items-center justify-between gap-2">
          <span
            class="min-w-0 truncate font-mono text-[11.5px] leading-tight text-content-faint"
            title={entry.txid}
          >
            {shortTransactionId(entry.txid)}
          </span>
          {bump && (
            <Badge tone="warning">
              <span class="tabular-nums" data-testid="bump-stuck-rate">
                {formatFeeRate(bump.feeRate)}
              </span>
            </Badge>
          )}
        </div>
      </div>
    </div>
  )
}

function BumpMark({ direction, kind }: { direction: ActivityDirection; kind: StuckBump }) {
  const cancel = kind === 'cancel'
  const tone = cancel
    ? 'bg-danger/10 text-danger ring-danger/30'
    : direction === 'received'
      ? 'bg-success/15 text-success ring-success/25'
      : direction === 'sent'
        ? 'bg-bitcoin/14 text-bitcoin ring-bitcoin/28'
        : 'bg-content/8 text-content ring-edge'
  const icon = cancel ? (
    <CloseIcon size={15} />
  ) : direction === 'received' ? (
    <ArrowDownIcon size={16} />
  ) : direction === 'sent' ? (
    <ArrowUpIcon size={16} />
  ) : (
    <SwapIcon size={16} />
  )

  return (
    <span
      class={`flex size-9 shrink-0 items-center justify-center rounded-full ring-1 ring-inset ${tone}`}
      aria-hidden="true"
    >
      {icon}
    </span>
  )
}
