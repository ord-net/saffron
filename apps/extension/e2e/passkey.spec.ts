import type { Page } from '@playwright/test'
import type { WxtBrowser } from 'wxt/browser'
import { expect, test } from './fixtures'
import {
  addVirtualAuthenticator,
  backUpNewMnemonic,
  openSettings,
  password,
  popupSize,
  setPassword,
} from './flows'

test.beforeEach(async ({ page, extensionId }) => {
  await page.setViewportSize(popupSize)
  await page.goto(`chrome-extension://${extensionId}/popup.html`)
  await addVirtualAuthenticator(page)
})

async function lockPasskeyVault(page: Page): Promise<void> {
  await backUpNewMnemonic(page)
  await page.getByRole('button', { name: /Use .*passkey instead/ }).click()
  await expect(page.getByTestId('total-balance')).toBeVisible({ timeout: 20_000 })
  await page.getByRole('button', { name: 'Lock' }).click()
  await expect(page.getByRole('button', { name: 'Unlock with passkey' })).toBeEnabled()
}

test('the toolbar popup asks for a passkey on focus without a click', async ({ page }) => {
  await lockPasskeyVault(page)

  // Playwright sees the tab, but Chrome gives the toolbar popup its own window. The tab hears
  // its initial app.state request before the unlock screen mounts, in time to dismiss WebAuthn.
  const prompts = await page.evaluateHandle(async () => {
    const { chrome } = globalThis as unknown as { chrome: WxtBrowser }
    const focused: boolean[] = []
    const watchPopup = () => {
      const [popup] = chrome.extension.getViews({ type: 'popup' }) as Window[]
      if (!popup) return

      chrome.runtime.onMessage.removeListener(watchPopup)
      popup.navigator.credentials.get = async () => {
        focused.push(popup.document.hasFocus())
        throw new DOMException('Dismissed', 'NotAllowedError')
      }
    }

    chrome.runtime.onMessage.addListener(watchPopup)
    await chrome.action.openPopup()
    return focused
  })

  await expect.poll(() => prompts.jsonValue()).toEqual([true])
})

test('creates a passkey-only vault and unlocks it with the passkey', async ({ page }) => {
  await lockPasskeyVault(page)
  await expect(page.getByLabel('Password')).toHaveCount(0)
  await page.getByRole('button', { name: 'Unlock with passkey' }).click()
  await expect(page.getByTestId('total-balance')).toBeVisible()

  await openSettings(page)

  const methods = page.getByRole('region', { name: 'Unlock methods' })

  await expect(methods.getByText('Saffron wallet')).toHaveCount(0)
  await expect(methods.getByText(/Passkey · Added /)).toBeVisible()
  await expect(methods.getByText('Active')).toBeVisible()
  await expect(methods.getByRole('button', { name: /^Remove/ })).toHaveCount(0)
  await expect(page.getByText('One passkey is your only way in.')).toBeVisible()

  // A passkey-only vault can set a password from Settings after confirming with its passkey.
  await methods.getByRole('button', { name: 'Set password' }).click()

  const sheet = page.getByRole('dialog')

  await sheet.getByLabel('Password', { exact: true }).fill(password)
  await sheet.getByLabel('Confirm password', { exact: true }).fill(password)
  await sheet.getByRole('button', { name: 'Save' }).click()

  await expect(page.getByText('One passkey is your only way in.')).toHaveCount(0)
  await page.getByRole('button', { name: 'Lock now' }).click()
  await page.getByLabel('Password').fill(password)
  await page.getByRole('button', { name: 'Unlock', exact: true }).click()
  await expect(page.getByTestId('total-balance')).toBeVisible()
})

test('adds a passkey to a password vault and then drops the password', async ({ page }) => {
  await backUpNewMnemonic(page)
  await setPassword(page)
  await expect(page.getByTestId('total-balance')).toBeVisible({ timeout: 20_000 })

  await openSettings(page)

  const methods = page.getByRole('region', { name: 'Unlock methods' })

  await expect(methods.getByRole('listitem').filter({ hasText: 'Password' })).toContainText(
    'Active',
  )
  // The row of the unset passkey is a button too, named Add Passkey where the OS has no biometric
  // of its own to name, as on Linux, and a name matches whatever its case unless it is exact.
  await page.getByRole('button', { name: 'Add passkey', exact: true }).click()

  // Being unlocked isn't enough to add one: the password is asked again.
  const sheet = page.getByRole('dialog')

  await sheet.getByLabel('Password').fill(password)
  await sheet.getByRole('button', { name: 'Continue' }).click()

  await expect(methods.getByText(/Passkey · Added /)).toBeVisible()
  await page.getByRole('button', { name: 'Lock now' }).click()
  await page.getByRole('button', { name: 'Unlock with passkey' }).click()
  await expect(page.getByTestId('total-balance')).toBeVisible()

  // A page that opens locked asks for the passkey without a click.
  await openSettings(page)
  await page.getByRole('button', { name: 'Lock now' }).click()
  await expect(page.getByRole('button', { name: 'Unlock with passkey' })).toBeEnabled()
  await page.reload()
  await expect(page.getByTestId('total-balance')).toBeVisible()

  await openSettings(page)
  // Removing the password takes the passkey, which stays, so the sheet has no password field.
  await methods.getByRole('button', { name: 'Remove password' }).click()
  await expect(sheet.getByLabel('Password')).toHaveCount(0)
  await sheet.getByRole('button', { name: 'Remove' }).click()
  await expect(methods.getByText('Not set')).toBeVisible()
  await expect(methods.getByText('Active')).toBeVisible()
  await page.getByRole('button', { name: 'Lock now' }).click()
  await expect(page.getByLabel('Password')).toHaveCount(0)
  await page.getByRole('button', { name: 'Unlock with passkey' }).click()
  await expect(page.getByTestId('total-balance')).toBeVisible()
})
