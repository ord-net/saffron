import {
  Button,
  Checkbox,
  ChevronLeftIcon,
  CopyButton,
  groupClass,
  Notice,
  SaffronMark,
  TextInput,
} from '@saffron/ui'
import { useState } from 'preact/hooks'
import { signOutStatus } from '../../account/session'
import { freshSignInText, signInWith, signInWithSignature } from '../../account/sign-in'
import { saffronInBrowser } from '../../saffron'
import type { Signer } from '../../signers/signer'
import { signerChoices } from '../../signers/signers'
import { iconButtonClass } from '../components/icon-button-class'
import { errorMessage } from '../error-message'
import { ThemeToggle } from '../shell/theme-toggle'

type Way = Signer['id'] | 'signature'

// Saffron signs with a key it makes for this portal; any other wallet signs with an address's key.
export function SignInPage() {
  const [working, setWorking] = useState<Way | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pasting, setPasting] = useState(false)
  const [signOutOthers, setSignOutOthers] = useState(false)
  const { lead, rest } = signerChoices(true)
  const offered = lead ? [lead, ...rest] : rest
  const hasSaffron = saffronInBrowser() !== null

  async function signIn(way: Way, action: () => Promise<void>) {
    setWorking(way)
    setError(null)

    try {
      await action()
    } catch (caught) {
      setError(errorMessage(caught))
      setWorking(null)
    }
  }

  function openManualSignIn() {
    setError(null)
    setPasting(true)
  }

  function closeManualSignIn() {
    setError(null)
    setPasting(false)
  }

  return (
    <div class="flex min-h-dvh flex-col bg-canvas">
      <header class="flex h-14 shrink-0 items-center justify-end px-4 lg:px-8">
        <ThemeToggle />
      </header>
      <main class="flex flex-1 flex-col items-center justify-center px-5 pt-2 pb-12">
        <section class="flex w-full max-w-sm flex-col items-center gap-6">
          <div class="flex flex-col items-center gap-3 text-center">
            <SaffronMark size={44} />
            <h1 class="text-[22px] leading-tight font-semibold tracking-tight">Saffron portal</h1>
          </div>

          {signOutStatus.value?.browserFailed && (
            <Notice>
              This browser couldn't clear all session data. Reopening the portal may show your
              wallets.
            </Notice>
          )}
          {signOutStatus.value?.relay === 'pending' && (
            <Notice tone="info">Waiting for the relay to confirm sign-out…</Notice>
          )}
          {signOutStatus.value?.relay === 'failed' && (
            <Notice>
              The relay didn't confirm sign-out. Your session may stay active there until it
              expires. To end it, select <strong>Sign out other sessions</strong> and sign in with
              the same account.
            </Notice>
          )}
          <div class={`w-full overflow-hidden ${groupClass}`}>
            {pasting ? (
              <SignatureSignIn
                signOutOthers={signOutOthers}
                working={working === 'signature'}
                error={error}
                onBack={closeManualSignIn}
                onClearError={() => setError(null)}
                onSignIn={(text, address, signature) =>
                  signIn('signature', () => signInWithSignature(text, address, signature))
                }
              />
            ) : (
              <>
                <div class="flex flex-col gap-2.5 p-5 sm:p-6">
                  {error && <Notice>{error}</Notice>}
                  {offered.map((signer) => (
                    <Button
                      key={signer.id}
                      variant={signer === lead ? 'primary' : 'secondary'}
                      fullWidth
                      loading={working === signer.id}
                      disabled={working !== null && working !== signer.id}
                      onClick={() => signIn(signer.id, () => signInWith(signer, signOutOthers))}
                    >
                      Sign in with {signer.name}
                    </Button>
                  ))}
                  <Button
                    variant={lead ? 'secondary' : 'primary'}
                    fullWidth
                    disabled={working !== null}
                    onClick={openManualSignIn}
                  >
                    Sign with another wallet
                  </Button>
                  <label class="flex cursor-pointer items-center gap-2 pt-1 text-sm">
                    <Checkbox
                      checked={signOutOthers}
                      disabled={working !== null}
                      onCheckedChange={setSignOutOthers}
                    />
                    Sign out other sessions
                  </label>
                </div>
                {!hasSaffron && (
                  <p class="border-t border-line bg-sub-band px-5 py-3 text-center text-[12.5px] text-content-muted">
                    Add Saffron to this browser to sign in with it.
                  </p>
                )}
              </>
            )}
          </div>
        </section>
      </main>
    </div>
  )
}

type SignatureSignInProps = {
  signOutOthers: boolean
  working: boolean
  error: string | null
  onBack: () => void
  onClearError: () => void
  onSignIn: (text: string, address: string, signature: string) => void
}

function SignatureSignIn({
  signOutOthers,
  working,
  error,
  onBack,
  onClearError,
  onSignIn,
}: SignatureSignInProps) {
  const [text, setText] = useState(() => freshSignInText(signOutOthers))
  const [address, setAddress] = useState('')
  const [signature, setSignature] = useState('')

  function submit(event: Event) {
    event.preventDefault()

    if (working || address.trim() === '' || signature.trim() === '') return

    onSignIn(text, address, signature)
  }

  function refreshText() {
    setText(freshSignInText(signOutOthers))
    onClearError()
  }

  return (
    <form onSubmit={submit}>
      <div class="flex items-center gap-1 border-b border-line px-5 py-3 sm:px-6">
        <button
          type="button"
          aria-label="Back"
          disabled={working}
          onClick={onBack}
          class={`-ml-2 ${iconButtonClass}`}
        >
          <ChevronLeftIcon size={18} />
        </button>
        <h2 class="text-[14px] font-semibold">Sign with another wallet</h2>
      </div>
      <div class="flex flex-col gap-4 p-5 sm:p-6">
        {error && <Notice>{error}</Notice>}
        <div class="flex flex-col gap-2">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="text-xs font-medium text-content-muted">Sign this text</span>
            <div class="flex items-center gap-1">
              <Button variant="ghost" size="small" disabled={working} onClick={refreshText}>
                New text
              </Button>
              <CopyButton value={text} label="Copy" variant="secondary" size="small" />
            </div>
          </div>
          <pre
            data-testid="sign-in-text"
            class="sunk overflow-x-auto rounded-control border border-line p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap"
          >
            {text}
          </pre>
          <p class="text-xs text-content-muted">Valid 5 minutes. Sign with the address below.</p>
        </div>
        <TextInput
          label="Address"
          value={address}
          monospace
          disabled={working}
          onValueChange={setAddress}
        />
        <TextInput
          label="Signature"
          value={signature}
          monospace
          disabled={working}
          onValueChange={setSignature}
        />
        <Button
          type="submit"
          fullWidth
          loading={working}
          disabled={address.trim() === '' || signature.trim() === ''}
        >
          Sign in
        </Button>
      </div>
    </form>
  )
}
