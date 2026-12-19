import { maximumInscriptionsPerCoin, type WalletLayout } from '@saffron/core'
import {
  Badge,
  formatBitcoin,
  formatFeeRate,
  formatSats,
  groupClass,
  InscriptionNames,
  inscriptionNoun,
  Notice,
} from '@saffron/ui'
import type {
  ApprovalPsbt,
  ApprovalView,
  SpentInscriptionNames,
} from '../../../shared/approval-types'
import { CoinAmount } from '../../components/coin-row'
import { ledgerListingNotice, ledgerPsbtPassMessage } from '../../format/ledger'
import { firstOutputCount, useFirstRows } from '../../hooks/first-rows'
import { signPsbtsOnLedger } from '../../ledger/ledger-device'
import type { ApprovalActions } from './approval-app'
import { ApprovalInscriptionList, eagerApprovalThumbnails } from './approval-inscriptions'
import { ApprovalLayout, Section } from './approval-layout'
import { signOnLedgerLabel, useLedgerStep } from './ledger-step'
import { OutputRow, ownLabelOf } from './output-address'

type PsbtView = Extract<ApprovalView, { kind: 'sign-psbt' }>

export function PsbtApproval({ view, actions }: { view: PsbtView; actions: ApprovalActions }) {
  const ledgerStep = useLedgerStep()
  const several = view.psbts.length > 1
  const { ledger } = view
  const specialSighashOnLedger =
    ledger !== null && view.psbts.some((psbt) => psbt.commitment !== 'whole')

  async function approve(walletId: string) {
    const signatures = ledger
      ? await ledgerStep.signing((show) =>
          signPsbtsOnLedger(ledger, (psbtPosition, lane, position, count) =>
            show(ledgerPsbtPassMessage(psbtPosition, ledger.psbts.length, lane, position, count)),
          ),
        )
      : null

    await actions.approve(walletId, { ledger: signatures })
  }

  const allListings =
    view.psbts.length > 0 && view.psbts.every((psbt) => psbt.commitment === 'listing')
  let remainingEager = eagerApprovalThumbnails

  return (
    <ApprovalLayout
      origin={view.origin}
      title={several ? `Sign ${view.psbts.length} PSBTs` : 'Sign PSBT'}
      approveLabel={approveLabelOf(view)}
      walletId={view.walletId}
      walletName={view.walletName}
      status={ledgerStep.step}
      actions={{ ...actions, approve }}
      {...(allListings ? { headerBadge: 'Listing' } : {})}
    >
      {several && <Summary psbts={view.psbts} layout={view.layout} />}
      {specialSighashOnLedger && <Notice tone="warning">{ledgerListingNotice}</Notice>}
      {view.psbts.map((psbt, position) => {
        const listedThumbnails =
          psbt.commitment === 'listing'
            ? psbt.listings.reduce((sum, item) => sum + item.inscriptions.length, 0)
            : 0
        const eagerForPsbt = Math.min(remainingEager, listedThumbnails)
        remainingEager -= eagerForPsbt

        return (
          // Two PSBTs can share a txid, and a window's PSBTs never move.
          <div key={position} class="flex flex-col gap-3" data-testid="approval-psbt">
            {several && (
              <div class="flex items-center justify-between gap-2">
                <h2 class="text-sm font-semibold">PSBT {position + 1}</h2>
                <Badge
                  tone={
                    psbt.dangerNotices.length > 0
                      ? 'danger'
                      : psbt.commitment === 'partial'
                        ? 'warning'
                        : 'neutral'
                  }
                >
                  {commitmentLabelOf(psbt.commitment)}
                </Badge>
              </div>
            )}
            {psbt.commitment === 'listing' ? (
              <>
                <Warnings warnings={psbt.ownNotices} danger={psbt.dangerNotices} />
                <Warnings warnings={psbt.otherNotices} />
                <OwnInscriptionLists psbts={[psbt]} />
                <ListingDetails psbt={psbt} layout={view.layout} eagerCount={eagerForPsbt} />
              </>
            ) : (
              <TransactionDetails psbt={psbt} layout={view.layout} />
            )}
            {psbt.batchInputSources && (
              <details>
                <summary class="cursor-pointer text-sm font-medium">Transaction inputs</summary>
                <p class="text-xs text-content-muted">
                  {psbt.batchInputSources
                    .map(
                      ({ psbt, outputs }) =>
                        `${outputs} ${outputs === 1 ? 'output' : 'outputs'} from PSBT ${psbt}`,
                    )
                    .join(', ')}
                </p>
                <InputRows inputs={psbt.inputs} txid={psbt.txid} />
                <p class="text-xs text-content-muted">
                  Unconfirmed outputs may contain unindexed inscriptions or runes.
                </p>
              </details>
            )}
          </div>
        )
      })}
    </ApprovalLayout>
  )
}

function commitmentLabelOf(commitment: ApprovalPsbt['commitment']): string {
  if (commitment === 'listing') return 'Listing'
  if (commitment === 'partial') return 'Proposed'

  return 'Whole transaction'
}

// Only independent whole transactions can be summed. An incoming payment can settle separately.
function Summary({ psbts, layout }: { psbts: ApprovalPsbt[]; layout: WalletLayout }) {
  const canTotal = psbts.every(
    ({ commitment, sharesInput, batchInputSources, leaving }) =>
      commitment === 'whole' && !sharesInput && !batchInputSources && leaving !== null,
  )
  let wholeSpend = 0n
  const payments: { number: number; proposed: boolean; leaving: string | null }[] = []
  for (const [position, { commitment, leaving }] of psbts.entries()) {
    if (canTotal && leaving !== null) {
      const amount = BigInt(leaving)
      if (amount > 0n) wholeSpend += amount
    } else if (commitment !== 'listing') {
      payments.push({ number: position + 1, proposed: commitment === 'partial', leaving })
    }
  }
  const listed = psbts.flatMap((psbt, position) =>
    psbt.listings.map((listing) => ({ position, listing })),
  )
  const warnings = psbts.flatMap((psbt, position) =>
    psbt.ownNotices.map((warning) => `PSBT ${position + 1}: ${warning}`),
  )
  const dangerWarnings = psbts.flatMap((psbt, position) =>
    psbt.dangerNotices.map((warning) => `PSBT ${position + 1}: ${warning}`),
  )
  const { shown, showAll } = useFirstRows(listed)

  if (wholeSpend === 0n && !payments.length && !listed.length && !warnings.length) return null

  return (
    <div class="flex flex-col gap-3" data-testid="approval-summary">
      {wholeSpend > 0n && (
        <section class={`px-3.5 py-3 ${groupClass}`}>
          <h2 class="text-xs font-medium text-content-muted">Whole transactions</h2>
          <dl class="mt-1.5 text-sm">
            <LeavingRow leaving={wholeSpend} testId="approval-summary-leaving" />
          </dl>
        </section>
      )}
      {payments.length > 0 && (
        <Section label="Payments">
          <ul class={`flex flex-col divide-y divide-line text-sm ${groupClass}`}>
            {payments.map(({ number, proposed, leaving }) => (
              <li key={number} class="flex justify-between gap-3 px-3.5 py-2.5">
                <span>
                  PSBT {number}
                  {proposed && ' (proposed)'}
                </span>
                {leaving === null ? (
                  'Spend unknown'
                ) : (
                  <span class="font-medium tabular-nums">
                    <CoinAmount sats={-BigInt(leaving)} signed /> BTC
                  </span>
                )}
              </li>
            ))}
          </ul>
        </Section>
      )}
      <Warnings warnings={warnings} danger={dangerWarnings} />
      <OwnInscriptionLists psbts={psbts} numbered />
      {listed.length > 0 && (
        <Section label="Lists in all">
          <ul
            class={`flex flex-col divide-y divide-line ${groupClass}`}
            data-testid="approval-summary-listings"
          >
            {shown.map(({ position, listing }) => (
              <li
                key={`${position} ${listing.outpoint}`}
                class="flex flex-col gap-1.5 px-3.5 py-2.5 text-xs"
              >
                <span class="flex justify-between gap-3">
                  <span class="min-w-0 font-medium">
                    PSBT {position + 1} lists {listedCoin(listing)}
                  </span>
                  <span class="shrink-0 font-semibold tabular-nums">
                    for {formatBitcoin(BigInt(listing.payment.value))} BTC
                  </span>
                </span>
                {listing.inscriptionCount > 0 && (
                  <InscriptionNames
                    inscriptions={listing.inscriptions.slice(0, 1)}
                    count={listing.inscriptionCount}
                  />
                )}
                <span class="text-content-muted">
                  Paid to: {ownLabelOf(listing.payment.own, layout)}
                </span>
              </li>
            ))}
          </ul>
          {showAll}
        </Section>
      )}
    </div>
  )
}

// A coin with inscriptions is named by its first, below; a plain one by what it holds.
function listedCoin({ value, inscriptionCount }: ApprovalPsbt['listings'][number]): string {
  if (inscriptionCount === 0) return `a coin of ${formatBitcoin(BigInt(value))} BTC`

  return `a coin with ${inscriptionCount.toLocaleString('en-US')} ${inscriptionNoun(inscriptionCount)}`
}

function approveLabelOf({ ledger, broadcasts }: PsbtView): string {
  if (ledger) return broadcasts ? 'Sign on Ledger and broadcast' : signOnLedgerLabel

  return broadcasts ? 'Sign and broadcast' : 'Sign'
}

type DetailsProps = { psbt: ApprovalPsbt; layout: WalletLayout }

function listedTitle(inscriptionCount: number): string {
  if (inscriptionCount === 0) return 'A coin'
  if (inscriptionCount === 1) return 'A coin with this inscription'

  return `A coin with these ${inscriptionCount.toLocaleString('en-US')} ${inscriptionNoun(inscriptionCount)}`
}

// A site sizes what a PSBT lists and sends, so its warnings, and a whole transaction's cost, come
// before those lists: first those about the wallet's own coins, then the few about others'.
function ListingDetails({ psbt, layout, eagerCount = 0 }: DetailsProps & { eagerCount?: number }) {
  let remainingEager = eagerCount

  return (
    <>
      {psbt.listings.map((listing) => {
        const eagerForCoin = Math.min(remainingEager, listing.inscriptions.length)
        remainingEager -= eagerForCoin

        return (
          <div key={listing.outpoint} class="flex flex-col gap-3">
            <Section label="Lists">
              <div
                class={`flex flex-col gap-2.5 px-3.5 py-3 text-xs ${groupClass}`}
                data-testid="approval-listing"
              >
                <p class="flex justify-between gap-3">
                  <span class="min-w-0 font-medium text-content-muted">
                    {listedTitle(listing.inscriptionCount)}
                  </span>
                  <span class="shrink-0 font-medium tabular-nums">
                    {formatBitcoin(BigInt(listing.value))} BTC
                  </span>
                </p>
                {listing.inscriptionCount > 0 && (
                  <ApprovalInscriptionList
                    inscriptions={listing.inscriptions}
                    count={listing.inscriptionCount}
                    size="small"
                    eagerCount={eagerForCoin}
                  />
                )}
              </div>
            </Section>
            <Section label="For">
              <ul class={groupClass} data-testid="approval-listing-payment">
                <OutputRow output={listing.payment} layout={layout} />
              </ul>
              <p class="text-xs text-content-muted">
                Anyone can take it by paying this, until it moves.
                {psbt.commitment === 'partial' &&
                  ' The sale can go through even if the other proposed payments never happen.'}
              </p>
            </Section>
          </div>
        )
      })}
    </>
  )
}

function InputRows({ inputs, txid }: Pick<ApprovalPsbt, 'inputs' | 'txid'>) {
  const { shown, showAll } = useFirstRows(inputs, txid, firstOutputCount)
  return (
    <>
      <ul class={`flex flex-col divide-y divide-line ${groupClass}`}>
        {shown.map((input) => (
          <li key={input.index} class="flex flex-col gap-1 px-3.5 py-2.5 text-xs">
            <span class="font-medium tabular-nums">
              Input {input.index}
              {input.value !== null && ` · ${formatBitcoin(BigInt(input.value))} BTC`}
            </span>
            <span class="break-all font-mono text-content-muted">{input.outpoint}</span>
            {input.inscriptionCount > 0 && (
              <InscriptionNames
                inscriptions={(input.inscriptions ?? [])
                  .slice(0, maximumInscriptionsPerCoin)
                  .map((id) => ({ id, number: null }))}
                count={input.inscriptionCount}
              />
            )}
          </li>
        ))}
      </ul>
      {showAll}
    </>
  )
}

function TransactionDetails({ psbt, layout }: DetailsProps) {
  const partial = psbt.commitment === 'partial'
  const signing = psbt.inputs.filter(({ signs }) => signs)
  const { shown, showAll } = useFirstRows(psbt.outputs, psbt.txid, firstOutputCount)
  const signingTotal = signing.reduce((total, input) => total + BigInt(input.value ?? 0), 0n)
  const leaving = psbt.leaving === null ? null : BigInt(psbt.leaving)

  return (
    <>
      {partial && <Warnings warnings={psbt.ownNotices} danger={psbt.dangerNotices} />}
      <div class={groupClass}>
        {leaving !== null && (
          <div class="px-3.5 py-3">
            <span class="text-xs font-medium text-content-muted">
              {leaving < 0n
                ? 'This wallet gets'
                : partial
                  ? 'Proposed spend'
                  : 'Leaves this wallet'}
            </span>
            <p
              class="mt-1 text-[22px] leading-tight font-semibold tracking-tight tabular-nums"
              data-testid="approval-leaving"
            >
              {formatBitcoin(leaving < 0n ? -leaving : leaving)}{' '}
              <span class="text-[15px] font-medium text-content-muted">BTC</span>
            </p>
          </div>
        )}
        <dl
          class={`flex flex-col gap-2 px-3.5 py-2.5 text-xs ${
            leaving !== null
              ? 'rounded-b-[calc(var(--saffron-radius-group)-1px)] border-t border-line balance-parts'
              : ''
          }`}
        >
          {psbt.fee !== null && (
            <div class="flex items-baseline justify-between gap-3">
              <dt class="text-content-muted">Fee</dt>
              <dd class="text-right tabular-nums">
                <span class="font-medium">{formatSats(BigInt(psbt.fee))} SATS</span>
                {psbt.feeRate !== null && (
                  <span class="text-content-muted">, about {formatFeeRate(psbt.feeRate)}</span>
                )}
              </dd>
            </div>
          )}
          <div class="flex items-baseline justify-between gap-3">
            <dt class="text-content-muted">You sign</dt>
            <dd class="text-right font-medium tabular-nums" data-testid="approval-signing">
              {signing.length} of {psbt.inputs.length} inputs, {formatBitcoin(signingTotal)} BTC
            </dd>
          </div>
        </dl>
      </div>
      {partial && signing.length > 0 && (
        <Section label="Signed inputs">
          <InputRows inputs={signing} txid={psbt.txid} />
        </Section>
      )}
      {!partial && <Warnings warnings={psbt.ownNotices} danger={psbt.dangerNotices} />}
      <OwnInscriptionLists psbts={[psbt]} />
      <Warnings warnings={psbt.otherNotices} />
      {psbt.listings.length > 0 && <ListingDetails psbt={psbt} layout={layout} />}
      <Section label={partial ? 'Proposed outputs' : 'Sends'}>
        <ul
          class={`flex flex-col divide-y divide-line ${groupClass}`}
          data-testid="approval-outputs"
        >
          {shown.map((output) => (
            <OutputRow key={output.index} output={output} layout={layout}>
              {partial && <span class="text-xs text-content-muted">Output {output.index}</span>}
              {output.inscriptions.length > 0 && (
                <div
                  class="mt-0.5 flex flex-col gap-1.5 rounded-control border border-edge/70 sunk px-2.5 py-2 text-xs"
                  data-testid="approval-output-inscriptions"
                >
                  <span class="text-content-muted">With</span>
                  <ApprovalInscriptionList
                    inscriptions={output.inscriptions}
                    count={output.inscriptionCount}
                    size="small"
                  />
                </div>
              )}
            </OutputRow>
          ))}
        </ul>
        {showAll}
      </Section>
    </>
  )
}

function LeavingRow({ leaving, testId }: { leaving: bigint; testId: string }) {
  return (
    <div class="flex justify-between gap-3">
      <dt class="text-content-muted">{leaving < 0n ? 'This wallet gets' : 'Leaves this wallet'}</dt>
      <dd class="font-semibold tabular-nums" data-testid={testId}>
        {formatBitcoin(leaving < 0n ? -leaving : leaving)} BTC
      </dd>
    </div>
  )
}

function Warnings({ warnings, danger = [] }: { warnings: string[]; danger?: readonly string[] }) {
  const highRisk = danger.length > 0 ? new Set(danger) : null

  return (
    <>
      {warnings.map((warning, position) => (
        <Notice key={position} tone={highRisk?.has(warning) ? 'danger' : 'warning'}>
          {warning}
        </Notice>
      ))}
    </>
  )
}

type OwnInscriptionListsProps = {
  psbts: ApprovalPsbt[]
  numbered?: boolean // by PSBT as well as by input, where several are named together
}

// Name the wallet's inscriptions beside their warnings. A carrier can go to fees, and the
// site controls which inputs land first in an output's list of at most 20 inscriptions.
function OwnInscriptionLists({ psbts, numbered = false }: OwnInscriptionListsProps) {
  const labelled = (spentBy: (psbt: ApprovalPsbt) => SpentInscriptionNames[]) =>
    psbts.flatMap((psbt, position) =>
      spentBy(psbt).map((coin) => {
        const input = numbered ? `PSBT ${position + 1}, input ${coin.input}` : `Input ${coin.input}`
        const label =
          coin.proposedOutput === undefined
            ? input
            : `${input} → proposed output ${coin.proposedOutput}`
        return { ...coin, label }
      }),
    )

  return (
    <>
      <InscriptionList
        title="Your inscriptions at risk"
        coins={labelled(({ atRiskInscriptions }) => atRiskInscriptions)}
        testId="approval-at-risk-inscriptions"
      />
      <InscriptionList
        title="Yours, going to someone else"
        coins={labelled(({ leavingInscriptions }) => leavingInscriptions)}
        testId="approval-leaving-inscriptions"
      />
      <InscriptionList
        title="Yours, going to one of your payment addresses"
        coins={labelled(({ unprotectedInscriptions }) => unprotectedInscriptions)}
        testId="approval-unprotected-inscriptions"
      />
      <InscriptionList
        title="Yours, that can get child inscriptions"
        coins={labelled(({ possibleParents }) => possibleParents)}
        testId="approval-possible-parents"
      />
    </>
  )
}

type InscriptionListProps = {
  title: string
  coins: (SpentInscriptionNames & { label: string })[]
  testId: string
}

function InscriptionList({ title, coins, testId }: InscriptionListProps) {
  if (coins.length === 0) return null

  return (
    <Section label={title}>
      <ul class={`flex flex-col divide-y divide-line ${groupClass}`} data-testid={testId}>
        {coins.map(({ label, inscriptions, inscriptionCount }) => (
          <li key={label} class="flex flex-col gap-2 px-3.5 py-2.5 text-xs">
            <span class="font-medium text-content-muted">{label}</span>
            <ApprovalInscriptionList
              inscriptions={inscriptions}
              count={inscriptionCount}
              size="small"
            />
          </li>
        ))}
      </ul>
    </Section>
  )
}
