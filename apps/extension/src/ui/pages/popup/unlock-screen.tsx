import { Button, Notice, SaffronMark, TextInput } from '@saffron/ui'
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { RemoteAppState } from '../../../shared/wallet-types'
import { HeroLayout } from '../../components/hero-layout'
import { evaluatePasskey, passkeysSupported } from '../../passkeys/webauthn'
import { lockFailure } from '../../session/lock'
import {
  applyStateFrom,
  appState,
  errorMessage,
  perform,
  takePasskeyPrompt,
} from '../../stores/app'
import { dropNewWalletRequest, resetToStart } from '../../stores/start-screen'
import { ResetSheet } from './reset-sheet'

// A window a site opened offers no reset: two clicks a page lures there would wipe Saffron.
export function UnlockScreen({ offersReset = true }: { offersReset?: boolean }) {
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [unlocking, setUnlocking] = useState<'password' | 'passkey' | null>(null)
  const [resetOpen, setResetOpen] = useState(false)
  const mounted = useRef(true)
  const vault = appState.value?.vault
  const passkeys = vault?.passkeys ?? []
  const canUsePasskey = passkeys.length > 0 && passkeysSupported()

  useLayoutEffect(() => {
    dropNewWalletRequest()

    // Chrome can mount the toolbar popup before it gives the window focus.
    const prompt = () => unlockWithPasskey(false)
    if (takePasskeyPrompt() && canUsePasskey) {
      if (document.hasFocus()) prompt()
      else window.addEventListener('focus', prompt, { once: true })
    }

    return () => {
      window.removeEventListener('focus', prompt)
      mounted.current = false
    }
  }, [])

  async function finishUnlock(
    unlock: (isStale: () => boolean) => Promise<RemoteAppState | null>,
    method: 'password' | 'passkey',
    showsError = true,
  ) {
    setUnlocking(method)
    setError(null)

    try {
      const applied = await applyStateFrom(unlock)

      if (applied && appState.value?.vault.unlocked) resetToStart()
    } catch (caught) {
      if (mounted.current && showsError) setError(errorMessage(caught))
    } finally {
      if (mounted.current) setUnlocking(null)
    }
  }

  function unlockWithPassword(event: Event) {
    event.preventDefault()
    finishUnlock(() => perform('vault.unlock', { password }), 'password')
  }

  function unlockWithPasskey(showsError = true) {
    finishUnlock(
      async (isStale) => {
        const { credentialId, prfOutput } = await evaluatePasskey(passkeys)

        if (!mounted.current || isStale()) return null

        return perform('vault.unlockWithPasskey', { credentialId, prfOutput })
      },
      'passkey',
      showsError,
    )
  }

  return (
    <form onSubmit={unlockWithPassword} class="h-full">
      <HeroLayout
        mark={<SaffronMark size={48} />}
        title="Welcome back"
        description="Unlock Saffron to see your wallets."
        actions={
          <>
            {lockFailure.value && (
              <Notice>Saffron locked, but some session data may remain. {lockFailure.value}</Notice>
            )}
            {vault?.hasPassword && (
              <>
                <TextInput
                  label="Password"
                  type="password"
                  value={password}
                  autoFocus
                  onValueChange={setPassword}
                />
                <Button
                  type="submit"
                  fullWidth
                  loading={unlocking === 'password'}
                  disabled={password === '' || unlocking !== null}
                >
                  Unlock
                </Button>
              </>
            )}
            {canUsePasskey && (
              <Button
                variant={vault?.hasPassword ? 'secondary' : 'primary'}
                fullWidth
                loading={unlocking === 'passkey'}
                disabled={unlocking !== null}
                onClick={() => unlockWithPasskey()}
              >
                Unlock with passkey
              </Button>
            )}
            {error && <Notice>{error}</Notice>}
            {offersReset && (
              <Button variant="ghost" size="small" onClick={() => setResetOpen(true)}>
                <span class="text-content-muted">
                  {vault?.hasPassword ? 'Forgot your password?' : 'Lost your passkey?'}
                </span>
              </Button>
            )}
          </>
        }
      />
      {offersReset && <ResetSheet open={resetOpen} onClose={() => setResetOpen(false)} />}
    </form>
  )
}
