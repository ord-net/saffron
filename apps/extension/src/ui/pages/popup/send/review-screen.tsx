import type { FeeOptions } from '@saffron/chain'
import { Button, Notice } from '@saffron/ui'
import { useRef, useState } from 'preact/hooks'
import type { SendPreview } from '../../../../shared/wallet-types'
import { Screen } from '../../../components/screen'
import { SendReview } from '../../../components/send-review'
import { sentTitle } from '../../../format/fee-bump'
import { ledgerOwnOutputsMessage, ledgerPassMessage } from '../../../format/ledger'
import { scrollToEndMessage, useReviewEnd } from '../../../hooks/review-end'
import { useSettledWindow } from '../../../hooks/settled-window'
import { signOnLedger } from '../../../ledger/ledger-device'
import { activeWallet, errorMessage, perform } from '../../../stores/app'
import { replaceScreen } from '../../../stores/navigation'
import { cancelSend } from '../../../stores/send-cancel'
import { clearSendDrafts } from '../../../stores/send-draft'

export function ReviewScreen({
  preview,
  feeOptions = null,
}: {
  preview: SendPreview
  feeOptions?: FeeOptions | null
}) {
  const [error, setError] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const [recipientChecked, setRecipientChecked] = useState(false)
  const [ledgerStep, setLedgerStep] = useState<string | null>(null)
  const cancelling = useRef(false)
  // Review takes the place of the step before it, its Confirm where that step's button stood, so
  // the second click of a double-click there would confirm a review nobody read.
  const settled = useSettledWindow()
  const reviewEnd = useReviewEnd()
  const onLedger = activeWallet.value?.kind === 'ledger'
  const asksToScroll = !sending && !reviewEnd.shown

  async function confirm() {
    setSending(true)
    setError(null)

    try {
      const signatures = onLedger
        ? await signOnLedger(preview.planId, recipientChecked, (lane, position, count) =>
            setLedgerStep(ledgerPassMessage(lane, position, count)),
          )
        : null

      setLedgerStep(null)

      const { txid } = await perform('send.confirm', {
        planId: preview.planId,
        recipientChecked,
        signatures,
      })

      clearSendDrafts()
      replaceScreen({ name: 'sent', txid, title: sentTitle(preview) })
    } catch (caught) {
      setError(errorMessage(caught))
      setLedgerStep(null)
      setSending(false)
    }
  }

  // Back cancels too, and a second press waits for the first. While the send goes out there is no
  // Back, as Cancel is off.
  async function cancel() {
    if (sending || cancelling.current) return

    cancelling.current = true
    setError(null)

    try {
      await cancelSend()
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      cancelling.current = false
    }
  }

  return (
    <Screen
      title="Review"
      walletHeader="minimal"
      showBack={!sending}
      onBack={cancel}
      error={error}
      scrollArea={reviewEnd.area}
      footer={
        <>
          {onLedger && preview.outputs.some((output) => output.own) && (
            <Notice tone="info">{ledgerOwnOutputsMessage}</Notice>
          )}
          {ledgerStep && <Notice tone="info">{ledgerStep}</Notice>}
          {asksToScroll && (
            <p id="review-scroll" class="text-center text-xs text-content-muted">
              {scrollToEndMessage(onLedger ? 'sign' : 'send')}
            </p>
          )}
          <div class="grid grid-cols-2 gap-2">
            <Button variant="secondary" onClick={cancel} disabled={sending}>
              {preview.bump?.kind === 'cancel' ? 'Back' : 'Cancel'}
            </Button>
            <Button
              loading={sending}
              disabled={preview.needsRecipientCheck && !recipientChecked}
              aria-disabled={!settled.settled || !reviewEnd.shown}
              aria-describedby={asksToScroll ? 'review-scroll' : undefined}
              // A click never focuses it, so a refused one can't leave a key on it.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                if (!settled.allowsPress() || !reviewEnd.allowsPress()) return

                confirm()
              }}
            >
              {onLedger ? 'Sign on Ledger' : 'Confirm and send'}
            </Button>
          </div>
        </>
      }
    >
      <div ref={reviewEnd.content} class="flex flex-col gap-3">
        <SendReview
          popup
          preview={preview}
          feeOptions={feeOptions}
          recipientChecked={recipientChecked}
          onRecipientChecked={setRecipientChecked}
        />
      </div>
    </Screen>
  )
}
