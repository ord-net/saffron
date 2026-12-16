import { useState } from 'preact/hooks'
import { OperationError } from '../../../messaging/client'
import type { ApprovalView, SiteSendChoice } from '../../../shared/approval-types'
import { useSecrets } from '../../components/secret-fields'
import { SendReview } from '../../components/send-review'
import { defaultPath, SpendPathChoices, type SpendPathRow } from '../../components/spend-path-list'
import { ledgerPassMessage } from '../../format/ledger'
import { signPsbtsOnLedger } from '../../ledger/ledger-device'
import type { ApprovalActions } from './approval-app'
import { ApprovalLayout, Section } from './approval-layout'
import { signOnLedgerLabel, useLedgerStep } from './ledger-step'

type SendView = Extract<ApprovalView, { kind: 'send' }>

// A miniscript wallet's send offers each path its seed completes alone, with that path's fee, and
// asks for the chosen path's secrets.
export function SendApproval({ view, actions }: { view: SendView; actions: ApprovalActions }) {
  const rows = view.sends.flatMap(rowOf)
  const [pathIndex, setPathIndex] = useState(
    // Every listed path can make the send, so after a plain one, one that needs no secret.
    () => defaultPath(rows, ({ summary }) => summary.hashes.length === 0)?.pathIndex ?? null,
  )
  const [pathFixed, setPathFixed] = useState(false)
  const [recipientChecked, setRecipientChecked] = useState(false)
  const send = view.sends.find((choice) => choice.pathIndex === pathIndex) ?? view.sends[0]
  const secrets = useSecrets(secretsPathOf(send))
  const ledgerStep = useLedgerStep()
  const { ledger } = view

  if (!send) return null

  const { preview } = send

  async function approve(walletId: string) {
    const signatures = ledger
      ? await ledgerStep.signing((show) =>
          signPsbtsOnLedger(ledger, (_, lane, position, count) =>
            show(ledgerPassMessage(lane, position, count)),
          ),
        )
      : null

    // Keep the attempted path on screen while sending. Once it may have gone out,
    // even a refusal on a later attempt must leave that same transaction selected.
    setPathFixed(true)
    try {
      await actions.approve(walletId, {
        recipientChecked,
        ledger: signatures,
        pathIndex: send?.pathIndex ?? null,
        preimages: secrets.preimages,
      })
    } catch (error) {
      setPathFixed(
        pathFixed || (error instanceof OperationError && error.code === 'broadcast-unknown'),
      )
      throw error
    }
  }

  return (
    <ApprovalLayout
      origin={view.origin}
      title={preview.kind === 'inscription' ? 'Send inscription' : 'Send bitcoin'}
      approveLabel={ledger ? signOnLedgerLabel : 'Send'}
      walletId={view.walletId}
      walletName={view.walletName}
      ready={(!preview.needsRecipientCheck || recipientChecked) && secrets.complete}
      status={ledgerStep.step}
      actions={{ ...actions, approve }}
    >
      {rows.length > 0 && (
        <Section label="Spend with">
          <SpendPathChoices
            rows={rows}
            selected={pathIndex}
            onSelect={pathFixed ? null : setPathIndex}
          />
        </Section>
      )}
      {secrets.fields}
      <SendReview
        preview={preview}
        recipientChecked={recipientChecked}
        onRecipientChecked={setRecipientChecked}
      />
    </ApprovalLayout>
  )
}

function rowOf({ pathIndex, preview }: SiteSendChoice): SpendPathRow[] {
  if (pathIndex === null || !preview.spendPath) return []

  return [{ pathIndex, summary: preview.spendPath, sats: preview.fee, satsLabel: 'fee' }]
}

function secretsPathOf(send: SiteSendChoice | undefined) {
  if (!send || send.pathIndex === null || !send.preview.spendPath) return null

  return { pathIndex: send.pathIndex, hashes: send.preview.spendPath.hashes }
}
