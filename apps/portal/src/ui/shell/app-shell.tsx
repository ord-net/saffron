import { Notice } from '@saffron/ui'
import type { ComponentChildren } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import type { PortalSession } from '../../account/session'
import { signOut } from '../../account/sign-in'
import { leaveWallet } from '../../account/wallet-secrets'
import { walletIdOf } from '../../events/wallet-keys'
import { OpenBackup } from '../components/open-backup'
import { errorMessage } from '../error-message'
import { leaveWalletPage } from '../navigation'
import type { Route } from '../routes'
import { clearWalletSummary } from '../use-wallet-summaries'
import { CommandPalette } from './command-palette'
import { backupProblem, dropPickedBackup, pickedBackup } from './picked-backup'
import { TopBar } from './top-bar'
import { VaultRail } from './vault-rail'

type AppShellProps = { session: PortalSession; route: Route; children: ComponentChildren }

// The desktop wallet rail beside the workspace column (header + content), collapsing to a single
// column on narrower windows, with Cmd+K available across every signed-in page.
export function AppShell({ session, route, children }: AppShellProps) {
  const [problem, setProblem] = useState<string | null>(null)
  const backup = pickedBackup.value

  // Another page closes what this one showed above it.
  useEffect(() => {
    dropPickedBackup()
    setProblem(null)
  }, [route])

  function forget(secret: string) {
    setProblem(null)
    leaveWallet(secret)
      .then(() => {
        clearWalletSummary(secret)
        leaveWalletPage(walletIdOf(secret))
      })
      .catch((caught: unknown) => setProblem(errorMessage(caught)))
  }

  return (
    <div class="min-h-dvh bg-canvas lg:flex">
      <VaultRail route={route} />
      <div class="flex min-w-0 flex-1 flex-col">
        <TopBar
          session={session}
          route={route}
          onSignOut={() => signOut(session)}
          onForget={forget}
        />
        <main class="flex-1">
          <div class="mx-auto flex w-full max-w-[54rem] flex-col gap-7 px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
            {problem && <Notice>{problem}</Notice>}
            {backupProblem.value && <Notice>{backupProblem.value}</Notice>}
            {backup ? <OpenBackup file={backup} onCancel={dropPickedBackup} /> : children}
          </div>
        </main>
      </div>
      <CommandPalette />
    </div>
  )
}
