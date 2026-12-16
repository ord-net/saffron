import { KeyIcon, Notice, Select, WalletIcon } from '@saffron/ui'
import { useState } from 'preact/hooks'
import type { ApprovalView } from '../../../shared/approval-types'
import type { ApprovalActions } from './approval-app'
import { ApprovalLayout } from './approval-layout'

type SignInView = Extract<ApprovalView, { kind: 'portal-sign-in' }>

export function SignInApproval({ view, actions }: { view: SignInView; actions: ApprovalActions }) {
  const [walletId, setWalletId] = useState(view.seeds[0]?.walletId ?? null)
  const seed = view.seeds.find((candidate) => candidate.walletId === walletId)

  return (
    <ApprovalLayout
      origin={view.origin}
      title={view.trusted ? 'Review sign-in' : 'Sign in to a new portal'}
      portalCard
      footerNote={
        view.signOutOthers
          ? "Signing in will end this account's other sessions on this portal."
          : 'Open your portal account to set up shared wallets and review payments with your cosigners.'
      }
      approveLabel="Sign in"
      walletId={walletId}
      problem={view.problem}
      actions={actions}
    >
      <div class="rounded-b-group border-x border-b border-edge bg-group px-4">
        {!view.trusted && (
          <div class="border-t border-edge py-3" data-testid="approval-new-portal">
            <Notice tone="warning">
              Signing in trusts this portal to ask Saffron for your miniscript wallets' keys and
              backups.
            </Notice>
          </div>
        )}
        <dl>
          <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-t border-edge py-3">
            <dt class="flex items-center gap-2 text-xs font-medium text-content-muted">
              <KeyIcon size={14} />
              Sign in as
            </dt>
            <dd class="flex min-w-0 max-w-full flex-col items-end gap-0.5 text-right text-sm font-medium [overflow-wrap:anywhere] [&_select]:max-w-full [&>span]:max-w-full">
              {seed && view.seeds.length > 1 ? (
                <Select
                  label="Sign in as"
                  options={view.seeds.map((choice) => ({
                    value: choice.walletId,
                    label: choice.name,
                  }))}
                  selected={seed.walletId}
                  onSelect={setWalletId}
                />
              ) : (
                (seed?.name ?? 'None')
              )}
              {seed?.fingerprint && (
                <span
                  class="font-mono text-xs font-normal text-content-muted"
                  title="Master key fingerprint"
                  data-testid="approval-seed-fingerprint"
                >
                  {seed.fingerprint}
                </span>
              )}
            </dd>
          </div>
          {seed && (
            <div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1.5 border-t border-edge py-3">
              <dt class="flex items-center gap-2 text-xs font-medium text-content-muted">
                <WalletIcon size={14} />
                Miniscript wallets the portal sees
              </dt>
              <dd
                class="ml-auto min-w-0 text-right text-sm font-medium [overflow-wrap:anywhere]"
                data-testid="approval-miniscript-wallets"
              >
                {seed.miniscriptWallets.length === 0 ? (
                  'None'
                ) : (
                  <ul class="flex flex-col gap-1">
                    {seed.miniscriptWallets.map((wallet) => (
                      <li key={wallet.walletId}>{wallet.name}</li>
                    ))}
                  </ul>
                )}
              </dd>
            </div>
          )}
        </dl>
      </div>
    </ApprovalLayout>
  )
}
