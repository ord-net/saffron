import type { FeeOptions } from '@saffron/chain'
import { assetRiskWords, relativeFeeWarning } from '@saffron/core'
import {
  AddressText,
  AmountDisplay,
  Checkbox,
  changeWaitsAgainMessage,
  describeInscriptions,
  formatBitcoin,
  formatFeeRate,
  formatSats,
  groupClass,
  InscriptionNames,
  inscriptionNoun,
  Notice,
  waitsAgain,
} from '@saffron/ui'
import type { ComponentChildren } from 'preact'
import type { BumpPreview, PreviewOutput, SendPreview } from '../../shared/wallet-types'
import { assetHome, bumpTitles } from '../format/fee-bump'
import { recipientNote } from '../format/recipient-check'
import { hasLargePostage } from '../format/send-cost'
import { describeSpendPath } from '../format/spend-path'
import { activeWallet } from '../stores/app'

// The popup's Review stands under the wallet's bar, so its parts stand closer there, and a plain
// send fits with nothing to scroll.
const popupSpacing = { gap: 'gap-3', card: 'py-3', rows: '[&>div]:py-2' }
const windowSpacing = { gap: 'gap-4', card: 'py-4', rows: '[&>div]:py-2.5' }

// What a send does, as Review and a site's Send window show it: what it does to inscriptions and
// timelocked change comes before what it costs, so it is read first. In the popup the fee and
// rate share a row. A site approval also shows the transaction's size.
export function SendReview({
  preview,
  recipientChecked,
  onRecipientChecked,
  feeOptions = null,
  popup = false,
}: {
  preview: SendPreview
  recipientChecked: boolean
  onRecipientChecked: (checked: boolean) => void
  feeOptions?: FeeOptions | null
  popup?: boolean
}) {
  const cancels = preview.bump?.kind === 'cancel'
  const sendsInscription = preview.kind === 'inscription' && !cancels
  const note = recipientNote(preview.recipientCheck, preview.kind, preview.spendPath)
  const comparedRate =
    preview.bump && 'packageFeeRate' in preview.bump
      ? (preview.bump.packageFeeRate ?? preview.feeRate)
      : preview.feeRate
  const feeWarning = feeOptions ? relativeFeeWarning(comparedRate, feeOptions) : null
  const change = preview.outputs.find((output) => output.kind === 'change')
  const postage = BigInt(preview.amount)
  const [sentCoin] = preview.inputs
  const carriers = preview.inputs.filter((input) => input.inscriptionCount > 0)
  const carriedCount = carriers.reduce((sum, input) => sum + input.inscriptionCount, 0)
  const carriedIds = carriers.flatMap((input) => input.inscriptions.map(({ id }) => id))
  const pendingCount = preview.inputs.filter((input) => input.pendingLeaves).length
  const spacing = popup ? popupSpacing : windowSpacing
  const returnedCount = cancels
    ? preview.outputs.filter((output) => output.kind !== 'change').length
    : 0

  return (
    <>
      {preview.bump ? (
        <BumpSummary preview={preview} bump={preview.bump} />
      ) : (
        <section class={`flex flex-col ${spacing.gap}`}>
          <div data-testid="amount-card" class={`@container flex overflow-hidden ${groupClass}`}>
            <div class={`flex flex-col gap-2 pl-4 ${spacing.card}`}>
              <span class="text-[13px] text-content-muted">
                {sendsInscription ? 'Sending an inscription with' : 'Sending'}
              </span>
              <AmountDisplay sats={BigInt(preview.amount)} shrinks />
            </div>
          </div>
          <div class="flex flex-col gap-1">
            <span class="text-xs text-content-muted">To</span>
            <AddressText address={preview.recipient} testId="review-recipient" />
          </div>
          <Notice tone={note.tone}>
            <span data-testid="recipient-note">{note.text}</span>
            {preview.recipientCheck.kind === 'lookalike' && (
              <span class="mt-2 block">
                <AddressText address={preview.recipientCheck.similar} />
              </span>
            )}
          </Notice>
          {preview.needsRecipientCheck && (
            <label class="flex items-center gap-2 text-sm">
              <Checkbox checked={recipientChecked} onCheckedChange={onRecipientChecked} />I checked
              this address
            </label>
          )}
        </section>
      )}

      {waitsAgain(change !== undefined, preview.spendPath?.older ?? null) && (
        <Notice tone="warning">{changeWaitsAgainMessage}</Notice>
      )}

      {sendsInscription && sentCoin && (
        <Notice tone="info">
          <span class="mb-1.5 block">Moves to the recipient:</span>
          <InscriptionNames
            inscriptions={sentCoin.inscriptions}
            count={sentCoin.inscriptionCount}
            testId="review-sent-inscriptions"
          />
        </Notice>
      )}

      {hasLargePostage(preview) && (
        <Notice tone="warning">
          This inscription sits on {formatBitcoin(postage)} BTC, which goes to the recipient with
          it.
        </Notice>
      )}

      {returnedCount > 0 && (
        <Notice tone="info">
          Returns{' '}
          {returnedCount === 1 ? 'a coin' : `${returnedCount.toLocaleString('en-US')} coins`} that
          may carry inscriptions, or that you locked, whole to{' '}
          {assetHome(activeWallet.value?.layout)}
          {carriedCount > 0 && `, with ${describeInscriptions(carriedIds, carriedCount)}`}.
        </Notice>
      )}

      {!sendsInscription && carriesAway(preview.bump) && carriedCount > 0 && (
        <Notice tone="warning">
          {carriedLead(preview)} {describeInscriptions(carriedIds, carriedCount)}.{' '}
          {carriedCount > 1 ? 'They' : 'It'} may end up with the recipient.
          {!preview.picked && !preview.bump && ' Lock the coin in Coins to keep it out of sends.'}
        </Notice>
      )}

      {pendingCount > 0 && <Notice tone="warning">{pendingCoinsWarning(pendingCount)}</Notice>}

      {preview.warnings.map((warning) => (
        <Notice key={warning.outpoint} tone="warning">
          {warning.inscriptionCount.toLocaleString('en-US')}{' '}
          {inscriptionNoun(warning.inscriptionCount)} on{' '}
          {preview.picked ? 'a coin you picked' : 'a payment coin'} could{' '}
          {assetRiskWords[warning.outcome]}.{' '}
          {preview.picked
            ? 'Leave that coin out to keep them.'
            : 'Lock that coin in Coins to keep it out of sends.'}
        </Notice>
      ))}

      {feeWarning && <Notice tone={feeWarning.tone}>{feeWarning.message}</Notice>}

      <dl class={`flex flex-col divide-y divide-line px-3.5 text-sm ${spacing.rows} ${groupClass}`}>
        <Row label="Network fee">
          {formatSats(BigInt(preview.fee))} SATS
          {popup && <span class="ml-2 text-content-muted">{formatFeeRate(preview.feeRate)}</span>}
        </Row>
        {!popup && <Row label="Fee rate">{formatFeeRate(preview.feeRate)}</Row>}
        {sendsInscription && (
          <Row label="Postage (goes to recipient)">{formatBitcoin(postage)} BTC</Row>
        )}
        {preview.spendPath && <Row label="Spend with">{describeSpendPath(preview.spendPath)}</Row>}
        {!popup && <Row label="Size">{preview.virtualSize} vB</Row>}
        <Row label="Inputs">
          {preview.inputs.length}
          {preview.picked && ', picked by you'}
        </Row>
        {change && <Row label="Change">{formatBitcoin(BigInt(change.value))} BTC</Row>}
        <Row label={sendsInscription || preview.bump ? 'Total leaving wallet' : 'Total'}>
          <strong>{formatBitcoin(BigInt(preview.leaving))} BTC</strong>
        </Row>
      </dl>
    </>
  )
}

// A speed up pays the recipient what the send did, inscriptions it carried included; other bumps
// pay only the wallet.
function carriesAway(bump: BumpPreview | null): boolean {
  return bump === null || bump.kind === 'speed-up'
}

// What a pending coin holds isn't known until it confirms and ord indexes it.
function pendingCoinsWarning(count: number): string {
  if (count === 1) {
    return 'This send spends a pending coin. Inscriptions on it, if any, may go to the recipient or to the fee.'
  }

  return `This send spends ${count.toLocaleString('en-US')} pending coins. Inscriptions on them, if any, may go to the recipient or to the fee.`
}

function carriedLead(preview: SendPreview): string {
  if (preview.bump) return 'This send spends a coin carrying'

  return preview.picked
    ? 'This send spends coins you picked that carry'
    : 'This send spends a payment coin carrying'
}

// A bump replaces the stuck send, so the review shows what it pays and where its outputs go.
function BumpSummary({ preview, bump }: { preview: SendPreview; bump: BumpPreview }) {
  return (
    <section class="flex flex-col gap-3">
      <span class="text-[13px] text-content-muted">{bumpTitles[bump.kind]}</span>
      <p class="text-sm" data-testid="bump-summary">
        {bumpSummary(preview, bump)}
      </p>
      <ul class={`flex flex-col divide-y divide-line ${groupClass}`} aria-label="Outputs">
        {preview.outputs.map((output, position) => (
          <li key={`${position}-${output.address}`} class="flex flex-col gap-1 px-3.5 py-2.5">
            <span class="text-[13px] text-content-muted">
              {outputLabel(output)}: {formatBitcoin(BigInt(output.value))} BTC
            </span>
            <AddressText address={output.address} />
          </li>
        ))}
      </ul>
    </section>
  )
}

function bumpSummary(preview: SendPreview, bump: BumpPreview): string {
  switch (bump.kind) {
    case 'consolidate':
      return `Combines ${preview.inputs.length.toLocaleString('en-US')} coins into one.`
    case 'child':
      return `Pays ${formatFeeRate(preview.feeRate)} itself for the transaction paying ${formatFeeRate(bump.stuckFeeRate)}, so the two pay ${formatFeeRate(bump.packageFeeRate)} together.`
    default:
      if (bump.packageFeeRate !== null) {
        return `Replaces the transaction paying ${formatFeeRate(bump.stuckFeeRate)} with one paying ${formatFeeRate(bump.packageFeeRate)}, each together with the transaction it pays for.`
      }

      return `Replaces the send paying ${formatFeeRate(bump.stuckFeeRate)} with one paying ${formatFeeRate(preview.feeRate)}.`
  }
}

const outputLabels: Record<PreviewOutput['kind'], string> = {
  recipient: 'Pays',
  inscription: 'Inscription to',
  change: 'Change',
}

function outputLabel(output: PreviewOutput): string {
  if (!output.own) return outputLabels[output.kind]

  return output.kind === 'inscription' ? 'Inscription to your address' : 'To your address'
}

function Row({ label, children }: { label: string; children: ComponentChildren }) {
  return (
    <div class="flex items-center justify-between gap-3">
      <dt class="shrink-0 text-content-muted">{label}</dt>
      <dd class="text-right tabular-nums">{children}</dd>
    </div>
  )
}
