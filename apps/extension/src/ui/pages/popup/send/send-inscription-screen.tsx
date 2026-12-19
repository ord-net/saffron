import { Button, formatSats, groupClass, Notice } from '@saffron/ui'
import { useState } from 'preact/hooks'
import { inscriptionGoneMessage } from '../../../../shared/missing-inscription'
import {
  customFeeHandoffMessage,
  localRatesNote,
  portalRateMessage,
} from '../../../../shared/spend-path'
import type { CosignedPath, SpendOption } from '../../../../shared/wallet-types'
import { customRateAdvice, FeePicker } from '../../../components/fee-picker'
import { InscriptionMedia } from '../../../components/inscription-media'
import { Screen } from '../../../components/screen'
import { useSecrets } from '../../../components/secret-fields'
import { SyncErrorCard } from '../../../components/sync-error-card'
import { shortInscriptionLabel } from '../../../format/inscriptions'
import { usePeriodicSync } from '../../../hooks/periodic-sync'
import { usePortalOpener } from '../../../hooks/portal-opener'
import { useReadAhead } from '../../../hooks/read-ahead'
import { activeWallet, errorMessage, perform, snapshot, syncError } from '../../../stores/app'
import { recentFeeOptions } from '../../../stores/fee-estimates'
import { currentScreen, navigateFrom, type SendPreset } from '../../../stores/navigation'
import {
  emptySendDraft,
  inscriptionDraftKey,
  type SendDraft,
  sendDrafts,
  updateDraft,
} from '../../../stores/send-draft'
import { ContinueInPortal } from './continue-in-portal'
import { useRecipientInput } from './recipient-input'
import { SpendPathPicker } from './spend-path-picker'

export function SendInscriptionScreen({
  inscriptionId,
  preset,
}: {
  inscriptionId: string
  preset: SendPreset | null
}) {
  const draftName = inscriptionDraftKey(inscriptionId)
  const start = { ...emptySendDraft, recipient: preset?.recipient ?? '' }
  const { recipient, fee, pathIndex } = sendDrafts.value[draftName] ?? start
  const change = (fields: Partial<SendDraft>) => updateDraft(draftName, fields, start)
  const [preparing, setPreparing] = useState(false)
  const portal = usePortalOpener(activeWallet.value?.id ?? null)
  const recipientInput = useRecipientInput(
    recipient,
    (value) => change({ recipient: value }),
    'inscription',
    { disabled: preparing || portal.opening },
  )
  const [feeRate, setFeeRate] = useState<number | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [spendOption, setSpendOption] = useState<SpendOption | null>(null)
  const [cosignedPath, setCosignedPath] = useState<CosignedPath | null>(null)
  const secrets = useSecrets(spendOption)
  const hasPaths = activeWallet.value?.kind === 'miniscript'
  const inscription = snapshot.value?.inscriptions.find((item) => item.id === inscriptionId)
  const coin = snapshot.value?.utxos.find((utxo) => utxo.outpoint === inscription?.outpoint)
  const ready =
    inscription !== undefined &&
    recipientInput.valid &&
    feeRate !== null &&
    (!hasPaths || spendOption !== null) &&
    secrets.complete
  const portalFee = fee.speed === 'custom' ? null : fee.speed
  const customFeeForPortal = cosignedPath !== null && portalFee === null
  const canContinueInPortal =
    cosignedPath !== null &&
    !customFeeForPortal &&
    inscription !== undefined &&
    (recipient.trim() === '' || recipientInput.valid)

  usePeriodicSync('sending')
  useReadAhead(
    cosignedPath === null && ready && feeRate !== null
      ? {
          kind: 'inscription',
          inscriptionId,
          recipient: recipient.trim(),
          feeRate,
          pathIndex: spendOption?.pathIndex ?? null,
        }
      : null,
  )

  async function review(event: Event) {
    event.preventDefault()

    if (cosignedPath !== null) {
      if (!canContinueInPortal || portalFee === null) return

      await portal.handOver(
        draftName,
        {
          kind: 'inscription',
          recipient: recipient.trim(),
          inscriptionId,
          outpoint: inscription.outpoint,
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
      const preview = await perform('send.prepareInscription', {
        inscriptionId,
        recipient: recipient.trim(),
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

  if (recipientInput.picker) return recipientInput.picker

  if (syncError.value) {
    return (
      <Screen title="Send inscription" walletHeader="full">
        <SyncErrorCard />
      </Screen>
    )
  }

  return (
    <form class="contents" onSubmit={review}>
      <Screen
        title="Send inscription"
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
        {inscription ? (
          <div class={`flex shrink-0 items-center gap-3 p-3 ${groupClass}`}>
            <div class="w-[54px] shrink-0 [&>div]:rounded-control" aria-hidden="true">
              <InscriptionMedia
                key={inscription.id}
                inscription={inscription}
                variant="thumbnail"
              />
            </div>
            <div class="min-w-0">
              <p class="break-all text-[19px] leading-tight font-semibold" title={inscription.id}>
                {shortInscriptionLabel(inscription)}
              </p>
              <p class="text-xs text-content-muted tabular-nums">
                <span class="sr-only">Postage: </span>
                {formatSats(BigInt(inscription.postage))} SATS
              </p>
            </div>
          </div>
        ) : (
          <Notice tone="info">{inscriptionGoneMessage}</Notice>
        )}
        {coin && coin.inscriptionCount > 1 && (
          <Notice tone="warning">
            All {coin.inscriptionCount.toLocaleString('en-US')} inscriptions on this coin go to the
            recipient.
          </Notice>
        )}
        {recipientInput.field}
        {hasPaths && (
          <SpendPathPicker
            preferred={pathIndex ?? preset?.pathIndex ?? null}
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
      </Screen>
    </form>
  )
}
