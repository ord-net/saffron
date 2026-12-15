import * as vault from '@saffron/vault'
import { prfSaltLength } from '@saffron/vault'
import { base64 } from '@scure/base'
import { h } from 'preact'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import { recoveryPhrase } from '../src/background/services/recovery-phrase'
import {
  addPasskey,
  createVault,
  createVaultWithPasskey,
  keptMethodMessage,
  LockedError,
  lock,
  removePasskey,
  removePassword,
  setPassword,
  unlock,
  unlockWithPasskey,
  vaultStatus,
} from '../src/background/services/session'
import { resetVault } from '../src/background/services/vault-reset'
import { addMnemonicWallet } from '../src/background/services/wallets'
import type { IdentityProof, PasskeySummary } from '../src/shared/wallet-types'
import { formatDate } from '../src/ui/format/time'
import { UnlockMethods } from '../src/ui/pages/popup/unlock-methods'
import {
  addPasskeySheetTitle,
  describePasskey,
  enrolledPasskeyLabel,
  passkeyMethodLabel,
  platformBiometric,
  usePasskeyInsteadLabel,
} from '../src/ui/passkeys/labels'
import { enrollPasskey } from '../src/ui/passkeys/webauthn'
import { appState } from '../src/ui/stores/app'
import {
  click,
  inputEvent,
  screen,
  serve,
  settle,
  show,
  stubDialog,
  submitEvent,
  walletState,
} from './popup-render'
import { mnemonic, vaultPassword as password } from './service-setup'

function passkey(credentialId: string, fill: number) {
  return {
    credentialId,
    prfSalt: base64.encode(new Uint8Array(prfSaltLength)),
    prfOutput: base64.encode(new Uint8Array(32).fill(fill)),
    label: credentialId,
  }
}

const phone = passkey('phone', 7)
const laptop = passkey('laptop', 8)
const withPhone: IdentityProof = { credentialId: 'phone', prfOutput: phone.prfOutput }

async function passkeyIds(): Promise<string[]> {
  return (await vaultStatus()).passkeys.map(({ credentialId }) => credentialId)
}

// Being unlocked isn't enough: whoever is at an unlocked Saffron could add a passkey of their own,
// which then shows the recovery phrase and unlocks Saffron for good.
describe('changing how Saffron unlocks', () => {
  beforeEach(async () => {
    await lock()
    fakeBrowser.reset()
    await createVault(password)
  })

  it('adds a passkey only for the password, or a passkey of the vault, given again', async () => {
    await expect(addPasskey(phone, { password: 'wrong password!' })).rejects.toThrow(
      'Incorrect password',
    )
    expect(await passkeyIds()).toEqual([])

    await addPasskey(phone, { password })

    await expect(
      addPasskey(laptop, { credentialId: 'laptop', prfOutput: laptop.prfOutput }),
    ).rejects.toThrow()
    expect(await passkeyIds()).toEqual(['phone'])

    await addPasskey(laptop, withPhone)

    expect(await passkeyIds()).toEqual(['phone', 'laptop'])
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('adds no passkey to a vault that was reset while its key was sealed for it', async () => {
    const seal = vault.addPasskey

    vi.spyOn(vault, 'addPasskey').mockImplementationOnce(async (...args) => {
      await resetVault()
      return seal(...args)
    })

    await expect(addPasskey(phone, { password })).rejects.toBeInstanceOf(LockedError)
    expect(await fakeBrowser.storage.local.get(null)).toEqual({})
  })

  it.each([
    ['unlock', () => unlockWithPasskey('phone', phone.prfOutput)],
    ['show the recovery phrase', (id: string) => recoveryPhrase(id, withPhone)],
    ['add a passkey', () => addPasskey(laptop, withPhone)],
    ['set a password', () => setPassword('new password', withPhone)],
    ['remove the password', () => removePassword(withPhone)],
  ] as const)('a passkey removed during confirmation cannot %s', async (_, use) => {
    const wallet = await addMnemonicWallet({ name: '', mnemonic, passphrase: '' })
    await addPasskey(phone, { password })
    await addPasskey(passkey('desk', 9), withPhone)

    const open = vault.unlockWithPasskey

    vi.spyOn(vault, 'unlockWithPasskey').mockImplementationOnce(async (...args) => {
      await removePasskey('phone', { password })
      return open(...args)
    })

    await expect(use(wallet.id)).rejects.toThrow('Unlock methods changed')
    expect(await passkeyIds()).toEqual(['desk'])
    await lock()
    await unlock(password)
  })

  it('rejects a password that was replaced during unlock', async () => {
    await addPasskey(phone, { password })

    const open = vault.unlockWithPassword

    vi.spyOn(vault, 'unlockWithPassword').mockImplementationOnce(async (...args) => {
      await setPassword('fresh password', withPhone)
      return open(...args)
    })

    await expect(unlock(password)).rejects.toThrow('Unlock methods changed')
    await lock()
    await unlock('fresh password')
  })

  it('keeps the removal that landed while another passkey was being sealed', async () => {
    await addPasskey(phone, { password })

    const seal = vault.addPasskey

    vi.spyOn(vault, 'addPasskey').mockImplementationOnce(async (...args) => {
      await removePasskey('phone', { password })
      return seal(...args)
    })

    await expect(addPasskey(laptop, { password })).rejects.toThrow('Unlock methods changed')
    expect(await passkeyIds()).toEqual([])
  })

  it('removes the password only for a passkey, which stays', async () => {
    await addPasskey(phone, { password })

    await expect(removePassword({ password })).rejects.toThrow(keptMethodMessage)
    await expect(
      removePassword({ credentialId: 'phone', prfOutput: laptop.prfOutput }),
    ).rejects.toThrow()
    expect((await vaultStatus()).hasPassword).toBe(true)

    await removePassword(withPhone)

    expect((await vaultStatus()).hasPassword).toBe(false)

    await lock()
    await unlockWithPasskey('phone', phone.prfOutput)
  })

  it('removes a passkey only for a method that stays', async () => {
    await addPasskey(phone, { password })

    await expect(removePasskey('phone', withPhone)).rejects.toThrow(keptMethodMessage)
    await expect(removePasskey('phone', { password: 'wrong password!' })).rejects.toThrow(
      'Incorrect password',
    )
    expect(await passkeyIds()).toEqual(['phone'])

    await removePasskey('phone', { password })

    expect(await passkeyIds()).toEqual([])
  })

  it('sets a password on a passkey-only vault only for an enrolled passkey', async () => {
    const newPassword = 'fresh wallet passphrase'

    await lock()
    fakeBrowser.reset()
    await createVaultWithPasskey(phone)

    await expect(
      setPassword(newPassword, { credentialId: 'phone', prfOutput: laptop.prfOutput }),
    ).rejects.toThrow()
    await expect(setPassword('too short', withPhone)).rejects.toThrow('at least 10 characters')
    expect((await vaultStatus()).hasPassword).toBe(false)

    await setPassword(newPassword, withPhone)
    expect((await vaultStatus()).hasPassword).toBe(true)

    await lock()
    await unlock(newPassword)
    await lock()
    await unlockWithPasskey('phone', phone.prfOutput)
  })

  it('changes an existing password only for the current password or a passkey', async () => {
    const secondPassword = 'second horse battery'
    const thirdPassword = 'third horse battery'

    await addPasskey(phone, { password })
    await expect(setPassword(secondPassword, { password: 'wrong password!' })).rejects.toThrow(
      'Incorrect password',
    )

    await setPassword(secondPassword, { password })
    await lock()
    await expect(unlock(password)).rejects.toThrow('Incorrect password')
    await unlock(secondPassword)

    await setPassword(thirdPassword, withPhone)
    await lock()
    await expect(unlock(secondPassword)).rejects.toThrow('Incorrect password')
    await unlock(thirdPassword)
  })
})

// A passkey's PRF answer opens the vault as the password does, and the vault package works on a
// copy of the bytes it is given, so the ones decoded here are this service's to wipe.
describe("a passkey's PRF bytes", () => {
  const wiped = new Uint8Array(32)

  beforeEach(async () => {
    await lock()
    fakeBrowser.reset()
    await createVault(password)
    await addPasskey(phone, { password })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('are wiped once they unlocked Saffron, and when they are refused', async () => {
    const opened = vi.spyOn(vault, 'unlockWithPasskey')

    await lock()
    await unlockWithPasskey('phone', phone.prfOutput)
    await expect(unlockWithPasskey('phone', laptop.prfOutput)).rejects.toThrow()

    expect(opened.mock.calls.map(([, , prfOutput]) => prfOutput)).toEqual([wiped, wiped])
  })

  it('are wiped once they confirmed who is there, and when they are refused', async () => {
    const opened = vi.spyOn(vault, 'unlockWithPasskey')

    await removePassword(withPhone)
    await expect(
      setPassword(password, { credentialId: 'phone', prfOutput: laptop.prfOutput }),
    ).rejects.toThrow()

    expect(opened.mock.calls.map(([, , prfOutput]) => prfOutput)).toEqual([wiped, wiped])
  })

  it('are wiped once their passkey is added, and when it is refused', async () => {
    const enrolled = vi.spyOn(vault, 'addPasskey')

    await addPasskey(laptop, { password })
    await expect(addPasskey(laptop, { password })).rejects.toThrow()

    expect(enrolled.mock.calls.map(([, , passkey]) => passkey.prfOutput)).toEqual([wiped, wiped])
  })

  it('are wiped once they made a vault', async () => {
    const enrolled = vi.spyOn(vault, 'addPasskey')

    await lock()
    fakeBrowser.reset()
    await createVaultWithPasskey(phone)

    expect(enrolled.mock.calls.map(([, , passkey]) => passkey.prfOutput)).toEqual([wiped])
  })
})

// A change to the unlock methods decodes the session's key to check who is there and to seal it
// again, and each copy it decoded is its own to wipe.
describe("the session key's copies in a change to the unlock methods", () => {
  const wiped = new Uint8Array(32)

  beforeEach(async () => {
    await lock()
    fakeBrowser.reset()
    await createVault(password)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('are wiped once a passkey is added, and when its proof is refused', async () => {
    const decoded = vi.spyOn(vault, 'decodeDataKey')

    await addPasskey(phone, { password })
    await expect(addPasskey(laptop, { password: 'wrong password!' })).rejects.toThrow(
      'Incorrect password',
    )

    const copies = decoded.mock.results.map(({ value }) => value)

    expect(copies).toEqual([wiped, wiped])
  })

  it('are wiped once a password is set, and when a passkey is refused as already added', async () => {
    await addPasskey(phone, { password })

    const decoded = vi.spyOn(vault, 'decodeDataKey')

    await setPassword('another horse battery', withPhone)
    await expect(addPasskey(phone, withPhone)).rejects.toThrow('already enrolled')

    const copies = decoded.mock.results.map(({ value }) => value)

    expect(copies).toEqual([wiped, wiped])
  })

  it('are wiped once a passkey or the password is removed', async () => {
    await addPasskey(phone, { password })
    await addPasskey(laptop, { password })

    const decoded = vi.spyOn(vault, 'decodeDataKey')

    await removePasskey('laptop', { password })
    await removePassword(withPhone)

    const copies = decoded.mock.results.map(({ value }) => value)

    expect(copies).toEqual([wiped, wiped])
  })
})

describe('passkey labels', () => {
  const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36'
  const windows = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
  const linux = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36'
  const createdAt = Date.UTC(2026, 10, 28, 12, 0, 0)
  const added = `Added ${formatDate(Math.floor(createdAt / 1000))}`

  it('names the platform biometric by OS', () => {
    expect(platformBiometric(mac)).toBe('Touch ID')
    expect(platformBiometric(windows)).toBe('Windows Hello')
    expect(platformBiometric(linux)).toBeNull()
    expect(passkeyMethodLabel(mac)).toBe('Touch ID or passkey')
    expect(passkeyMethodLabel(windows)).toBe('Windows Hello or passkey')
    expect(passkeyMethodLabel(linux)).toBe('Passkey')
    expect(usePasskeyInsteadLabel(mac)).toBe('Use Touch ID or a passkey instead')
    expect(usePasskeyInsteadLabel(windows)).toBe('Use Windows Hello or a passkey instead')
    expect(usePasskeyInsteadLabel(linux)).toBe('Use a passkey instead')
    expect(addPasskeySheetTitle(false, mac)).toBe('Add Touch ID or a passkey')
    expect(addPasskeySheetTitle(true, mac)).toBe('Add another passkey')
    expect(addPasskeySheetTitle(false, linux)).toBe('Add a passkey')
  })

  it('names enrolled passkeys from what WebAuthn reports about the authenticator', () => {
    expect(enrolledPasskeyLabel('platform', ['internal'], mac)).toBe('Touch ID')
    expect(enrolledPasskeyLabel('platform', ['internal', 'hybrid'], mac)).toBe('Touch ID')
    expect(enrolledPasskeyLabel('platform', ['internal'], windows)).toBe('Windows Hello')
    expect(enrolledPasskeyLabel('platform', ['internal'], linux)).toBe('This device')
    expect(enrolledPasskeyLabel(null, ['internal'], mac)).toBe('Touch ID')
    expect(enrolledPasskeyLabel('cross-platform', ['usb'], mac)).toBe('Security key')
    expect(enrolledPasskeyLabel('cross-platform', ['nfc'], mac)).toBe('Security key')
    expect(enrolledPasskeyLabel('cross-platform', ['hybrid'], mac)).toBe('Phone or tablet')
    expect(enrolledPasskeyLabel(null, [], mac)).toBe('Passkey')
  })

  it('replaces older placeholder labels instead of showing Saffron wallet or repeated dates', () => {
    expect(describePasskey({ label: 'Saffron wallet', createdAt }, mac)).toEqual({
      title: 'Touch ID or passkey',
      detail: added,
    })
    expect(describePasskey({ label: 'Saffron wallet', createdAt }, windows)).toEqual({
      title: 'Windows Hello or passkey',
      detail: added,
    })
    expect(describePasskey({ label: 'Saffron wallet', createdAt }, linux)).toEqual({
      title: 'Passkey',
      detail: added,
    })
    expect(describePasskey({ label: 'Passkey 11/28/2026', createdAt }, mac)).toEqual({
      title: 'Touch ID or passkey',
      detail: added,
    })
    expect(describePasskey({ label: 'Passkey 2026. 11. 28.', createdAt }, linux)).toEqual({
      title: 'Passkey',
      detail: added,
    })
  })

  it('shows Passkey and the enrollment date beneath detected or custom labels', () => {
    expect(describePasskey({ label: 'Touch ID', createdAt }, mac)).toEqual({
      title: 'Touch ID',
      detail: `Passkey · ${added}`,
    })
    expect(describePasskey({ label: 'Security key', createdAt }, mac)).toEqual({
      title: 'Security key',
      detail: `Passkey · ${added}`,
    })
    expect(describePasskey({ label: 'Passkey', createdAt }, mac)).toEqual({
      title: 'Passkey',
      detail: added,
    })
    expect(describePasskey({ label: 'Phone', createdAt: 0 }, mac)).toEqual({
      title: 'Phone',
      detail: 'Passkey',
    })
  })

  it('enrolls with Saffron as the WebAuthn user and names the passkey from the authenticator', async () => {
    const previousCredential = globalThis.PublicKeyCredential
    const previousCredentials = navigator.credentials
    const creationOutput = new Uint8Array(32).fill(8)
    const assertionOutput = new Uint8Array(32).fill(9)
    const encoded = base64.encode(assertionOutput)
    let createdUser: PublicKeyCredentialUserEntity | undefined

    class FakePublicKeyCredential {
      id = 'Y3JlZC0x'
      authenticatorAttachment: string | null = 'cross-platform'
      response = { getTransports: () => ['usb'] }
      private extensionResults: Record<string, unknown>

      constructor(extensionResults: Record<string, unknown>) {
        this.extensionResults = extensionResults
      }

      getClientExtensionResults() {
        return this.extensionResults
      }
    }

    Object.defineProperty(globalThis, 'PublicKeyCredential', {
      configurable: true,
      value: FakePublicKeyCredential,
    })
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: {
        create: async (options: CredentialCreationOptions) => {
          createdUser = options.publicKey?.user
          return new FakePublicKeyCredential({
            prf: { enabled: true, results: { first: creationOutput.buffer } },
          })
        },
        get: async () =>
          new FakePublicKeyCredential({ prf: { results: { first: assertionOutput.buffer } } }),
      },
    })

    try {
      const enrolled = await enrollPasskey()

      expect(createdUser?.name).toBe('Saffron')
      expect(createdUser?.displayName).toBe('Saffron')
      expect(enrolled.label).toBe('Security key')
      expect(enrolled.prfOutput).toBe(encoded)
      expect(creationOutput).toEqual(new Uint8Array(32))
      expect(assertionOutput).toEqual(new Uint8Array(32))
    } finally {
      Object.defineProperty(globalThis, 'PublicKeyCredential', {
        configurable: true,
        value: previousCredential,
      })
      Object.defineProperty(navigator, 'credentials', {
        configurable: true,
        value: previousCredentials,
      })
    }
  })
})

describe('the unlock methods in Settings', () => {
  const createdAt = Date.UTC(2026, 10, 28, 12, 0, 0)

  afterEach(async () => {
    await show(null)
  })

  async function showMethods(
    vault: { hasPassword: boolean; passkeys: PasskeySummary[] } = {
      hasPassword: true,
      passkeys: [{ credentialId: 'phone', prfSalt: phone.prfSalt, label: 'Phone', createdAt }],
    },
  ) {
    fakeBrowser.reset()
    appState.value = {
      ...walletState(),
      vault: {
        exists: true,
        unlocked: true,
        ...vault,
      },
    }

    const backend = serve((request) => {
      if (
        request.operation !== 'vault.removePasskey' &&
        request.operation !== 'vault.setPassword'
      ) {
        return { ok: true, result: appState.value }
      }

      const { proof } = request.payload as { proof: IdentityProof }

      if ('credentialId' in proof) return { ok: true, result: null }

      return proof.password === password
        ? { ok: true, result: null }
        : { ok: false, error: 'Incorrect password' }
    })

    await show(h(UnlockMethods, {}))
    stubDialog()

    return backend
  }

  async function typePasswordField(label: string, text: string): Promise<void> {
    const fieldLabel = [...screen().querySelectorAll('label')].find(
      (element) => element.textContent === label,
    )
    const id = fieldLabel?.getAttribute('for')
    const input = id ? document.getElementById(id) : null

    if (!(input instanceof window.HTMLInputElement)) throw new Error(`No password field: ${label}`)

    input.value = text
    input.dispatchEvent(inputEvent())
    await settle()
  }

  it('asks for the password before it removes a passkey', async () => {
    const { requests } = await showMethods()

    await click(screen().querySelector('[aria-label="Remove Phone"]') ?? undefined)

    expect(screen().querySelector('dialog')?.getAttribute('aria-label')).toBe('Remove Phone?')
    expect(requests).toEqual([])

    await typePasswordField('Password', 'wrong password!')
    screen().querySelector('form')?.dispatchEvent(submitEvent())
    await settle()

    expect(screen().textContent).toContain('Incorrect password')

    await typePasswordField('Password', password)
    screen().querySelector('form')?.dispatchEvent(submitEvent())
    await settle()

    const removals = requests.filter(({ operation }) => operation === 'vault.removePasskey')

    expect(removals.map(({ payload }) => payload)).toEqual([
      { credentialId: 'phone', proof: { password: 'wrong password!' } },
      { credentialId: 'phone', proof: { password } },
    ])
    expect(screen().textContent).not.toContain('Incorrect password')
  })

  it('shows a single legacy passkey as Active without showing Saffron wallet or a disabled Remove', async () => {
    await showMethods({
      hasPassword: false,
      passkeys: [
        { credentialId: 'touch', prfSalt: phone.prfSalt, label: 'Saffron wallet', createdAt },
      ],
    })

    const text = screen().textContent ?? ''

    expect(text).toContain('Password')
    expect(text).toContain('Not set')
    expect(text).not.toContain('Saffron wallet')
    expect(text).toContain(passkeyMethodLabel())
    expect(text).toContain('Added ')
    expect(text).toContain('Active')
    expect(text).not.toContain('Remove')
    expect(text).toContain('One passkey is your only way in.')
  })

  it('uses the displayed name when confirming removal of a legacy passkey', async () => {
    await showMethods({
      hasPassword: true,
      passkeys: [
        { credentialId: 'touch', prfSalt: phone.prfSalt, label: 'Saffron wallet', createdAt },
      ],
    })

    const expected = passkeyMethodLabel()

    await click(screen().querySelector(`[aria-label="Remove ${expected}"]`) ?? undefined)

    expect(screen().querySelector('dialog')?.getAttribute('aria-label')).toBe(`Remove ${expected}?`)
  })

  it('marks Password as Active and lists passkeys as Not set on a password-only vault', async () => {
    const previous = globalThis.PublicKeyCredential

    Object.defineProperty(globalThis, 'PublicKeyCredential', {
      configurable: true,
      value: class {},
    })

    try {
      await showMethods({ hasPassword: true, passkeys: [] })

      const items = [...screen().querySelectorAll('li')].map((item) => item.textContent ?? '')

      expect(items).toEqual(['PasswordActiveChange', `${passkeyMethodLabel()}Not setAdd`])
      expect(screen().textContent).toContain('Add passkey')

      await click(screen().querySelector(`[aria-label="Add ${passkeyMethodLabel()}"]`) ?? undefined)
      expect(screen().querySelector('dialog')?.getAttribute('aria-label')).toBe(
        addPasskeySheetTitle(false),
      )
    } finally {
      Object.defineProperty(globalThis, 'PublicKeyCredential', {
        configurable: true,
        value: previous,
      })
    }
  })

  it('lets a passkey-only vault set a password after confirming with a passkey', async () => {
    const previousCredential = globalThis.PublicKeyCredential
    const previousCredentials = navigator.credentials
    const prfOutput = new Uint8Array(32).fill(5)
    const encoded = base64.encode(prfOutput)

    class FakePublicKeyCredential {
      id = 'cGhvbmU'
      getClientExtensionResults() {
        return { prf: { results: { first: prfOutput } } }
      }
    }

    Object.defineProperty(globalThis, 'PublicKeyCredential', {
      configurable: true,
      value: FakePublicKeyCredential,
    })
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: { get: async () => new FakePublicKeyCredential() },
    })

    try {
      const { requests } = await showMethods({
        hasPassword: false,
        passkeys: [
          { credentialId: 'cGhvbmU', prfSalt: phone.prfSalt, label: 'Touch ID', createdAt },
        ],
      })

      await click(screen().querySelector('[aria-label="Set password"]') ?? undefined)
      expect(screen().querySelector('dialog')?.getAttribute('aria-label')).toBe('Set a password')

      const save = () => screen().querySelector('button[type="submit"]') as HTMLButtonElement | null

      expect(save()?.disabled).toBe(true)

      await typePasswordField('Password', 'short')
      await typePasswordField('Confirm password', 'short')
      expect(save()?.disabled).toBe(true)

      await typePasswordField('Password', 'new vault password')
      await typePasswordField('Confirm password', 'different password')
      expect(screen().textContent).toContain("The passwords don't match")
      expect(save()?.disabled).toBe(true)

      await typePasswordField('Confirm password', 'new vault password')
      expect(save()?.disabled).toBe(false)

      screen().querySelector('form')?.dispatchEvent(submitEvent())
      await settle()

      const saved = requests.filter(({ operation }) => operation === 'vault.setPassword')

      expect(saved.map(({ payload }) => payload)).toEqual([
        {
          password: 'new vault password',
          proof: { credentialId: 'cGhvbmU', prfOutput: encoded },
        },
      ])
      expect(prfOutput).toEqual(new Uint8Array(32))
    } finally {
      Object.defineProperty(globalThis, 'PublicKeyCredential', {
        configurable: true,
        value: previousCredential,
      })
      Object.defineProperty(navigator, 'credentials', {
        configurable: true,
        value: previousCredentials,
      })
    }
  })

  it('asks for the current password before changing an existing password', async () => {
    const { requests } = await showMethods({ hasPassword: true, passkeys: [] })

    await click(screen().querySelector('[aria-label="Change password"]') ?? undefined)
    expect(screen().querySelector('dialog')?.getAttribute('aria-label')).toBe('Change password')

    await typePasswordField('Current password', password)
    await typePasswordField('New password', 'updated passphrase')
    await typePasswordField('Confirm new password', 'updated passphrase')

    screen().querySelector('form')?.dispatchEvent(submitEvent())
    await settle()

    const saved = requests.filter(({ operation }) => operation === 'vault.setPassword')

    expect(saved.map(({ payload }) => payload)).toEqual([
      { password: 'updated passphrase', proof: { password } },
    ])
  })

  it('lets a password and passkey vault change the password using a passkey instead', async () => {
    const previousCredential = globalThis.PublicKeyCredential
    const previousCredentials = navigator.credentials
    const prfOutput = new Uint8Array(32).fill(6)
    const encoded = base64.encode(prfOutput)

    class FakePublicKeyCredential {
      id = 'cGhvbmU'
      getClientExtensionResults() {
        return { prf: { results: { first: prfOutput } } }
      }
    }

    Object.defineProperty(globalThis, 'PublicKeyCredential', {
      configurable: true,
      value: FakePublicKeyCredential,
    })
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: { get: async () => new FakePublicKeyCredential() },
    })

    try {
      const { requests } = await showMethods({
        hasPassword: true,
        passkeys: [
          { credentialId: 'cGhvbmU', prfSalt: phone.prfSalt, label: 'Touch ID', createdAt },
        ],
      })

      await click(screen().querySelector('[aria-label="Change password"]') ?? undefined)

      const passkeyButton = () =>
        [...screen().querySelectorAll('button')].find(
          (button) => button.textContent === 'Use a passkey instead',
        ) as HTMLButtonElement | undefined

      expect(passkeyButton()?.disabled).toBe(true)

      await typePasswordField('New password', 'passkey confirmed pass')
      await typePasswordField('Confirm new password', 'passkey confirmed pass')
      expect(passkeyButton()?.disabled).toBe(false)

      // linkedom runs a button's listener again when its click bubbles to the dialog's own listener.
      passkeyButton()?.dispatchEvent(new window.Event('click'))
      await settle()

      const saved = requests.filter(({ operation }) => operation === 'vault.setPassword')

      expect(saved.map(({ payload }) => payload)).toEqual([
        {
          password: 'passkey confirmed pass',
          proof: { credentialId: 'cGhvbmU', prfOutput: encoded },
        },
      ])
    } finally {
      Object.defineProperty(globalThis, 'PublicKeyCredential', {
        configurable: true,
        value: previousCredential,
      })
      Object.defineProperty(navigator, 'credentials', {
        configurable: true,
        value: previousCredentials,
      })
    }
  })
})
