import { highFeeWarning } from '@saffron/core'
import {
  AddressText,
  formatBitcoin,
  formatFeeRate,
  groupClass,
  InscriptionNames,
  Notice,
} from '@saffron/ui'
import type { ApprovalView } from '../../../shared/approval-types'
import { firstOutputCount, useFirstRows } from '../../hooks/first-rows'
import type { ApprovalActions } from './approval-app'
import { ApprovalLayout, Section } from './approval-layout'
import { OutputRow } from './output-address'

type BroadcastView = Extract<ApprovalView, { kind: 'broadcast' }>

export function BroadcastApproval({
  view,
  actions,
}: {
  view: BroadcastView
  actions: ApprovalActions
}) {
  const { shown, showAll } = useFirstRows(view.outputs, view.txid, firstOutputCount)
  const feeWarning = view.fee ? highFeeWarning(view.fee.rate, { estimated: false }) : null

  // The site sizes the outputs, so the warning comes before them.
  return (
    <ApprovalLayout
      origin={view.origin}
      title="Broadcast"
      approveLabel="Broadcast"
      walletId={view.walletId}
      walletName={view.walletName}
      actions={actions}
    >
      {view.spendsOwn && <Notice tone="warning">It spends coins of {view.walletName}.</Notice>}
      <Section label="Network fee">
        <p class="text-sm tabular-nums" data-testid="approval-broadcast-fee">
          {view.fee
            ? `${formatBitcoin(BigInt(view.fee.amount))} BTC, ${formatFeeRate(view.fee.rate)}`
            : 'Unknown'}
        </p>
      </Section>
      {feeWarning && <Notice tone="danger">{feeWarning}</Notice>}
      {view.inscriptionWarnings.map((warning) => (
        <Notice key={warning} tone="warning">
          {warning}
        </Notice>
      ))}
      {view.inscriptionTransfers.map(
        ({ input, address, message, inscriptions, inscriptionCount }) => (
          <Notice key={input} tone="warning">
            <div class="flex flex-col gap-1">
              <p>{message}</p>
              {address !== null && <AddressText address={address} />}
              {address === null && inscriptionCount > 1 && (
                <p>{inscriptionCount.toLocaleString('en-US')} inscriptions</p>
              )}
              <InscriptionNames inscriptions={inscriptions} count={inscriptionCount} />
            </div>
          </Notice>
        ),
      )}
      <Section label="Pays">
        <ul class={`flex flex-col divide-y divide-line ${groupClass}`}>
          {shown.map((output, position) => (
            <OutputRow key={`${position}-${output.address}`} output={output} layout={null} />
          ))}
        </ul>
        {showAll}
      </Section>
      <Section label="Transaction ID">
        <p>
          <AddressText address={view.txid} testId="approval-txid" />
        </p>
      </Section>
    </ApprovalLayout>
  )
}
