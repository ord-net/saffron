import { readFileSync } from 'node:fs'
import { expect, type Locator, type Page } from '@playwright/test'
import { extendedKeyPublicKey, type MnemonicWordCount, networks } from '@saffron/core'
import { openBackup, type WalletBackup } from '@saffron/miniscript'

export const popupSize = { width: 360, height: 600 }
export const password = 'correct horse battery'

export async function backUpNewMnemonic(
  page: Page,
  wordCount: MnemonicWordCount = 12,
): Promise<string[]> {
  await page.getByRole('button', { name: 'Create a new wallet' }).click()
  await page.getByRole('button', { name: `${wordCount} words` }).click()
  await expect(page.getByTestId('mnemonic-word')).toHaveCount(wordCount)
  await page.getByRole('button', { name: 'Show phrase' }).click()

  const words = await page.getByTestId('mnemonic-word').allTextContents()

  expect(words).toHaveLength(wordCount)
  await page.getByLabel('I wrote these words down').check()
  await page.getByRole('button', { name: 'Continue' }).click()

  const wordLabels = page.locator('label', { hasText: /^Word #\d+$/ })

  await expect(wordLabels.first()).toBeVisible()

  for (const label of await wordLabels.allTextContents()) {
    const position = Number(label.replace('Word #', ''))

    await page.getByLabel(label, { exact: true }).fill(words[position - 1] ?? '')
  }

  await page.getByRole('button', { name: 'Continue' }).click()

  return words
}

export async function setPassword(page: Page): Promise<void> {
  await page.getByLabel('Password', { exact: true }).fill(password)
  await page.getByLabel('Confirm password').fill(password)
  await page.getByRole('button', { name: 'Create wallet' }).click()
}

// Settings opens from the ⋯ menu in Home's header.
// The extension page's chrome API, which the end-to-end tests have no types for.
type PageScope = {
  chrome: { storage: { session: { get(key: string): Promise<Record<string, unknown>> } } }
}

// What the popup remembers, as JSON. It writes its memory just after each change, and a real one
// closes on the next click, so a test waits for its change to be there before it opens the popup
// again.
export function popupMemory(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const stored = await (globalThis as unknown as PageScope).chrome.storage.session.get(
      'popup-memory',
    )

    return JSON.stringify(stored)
  })
}

export async function openSettings(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'More', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Settings' }).click()
}

// The scrolling area of the popup screen in front, or of an approval window. Home's is on the page
// too, hidden, behind a screen opened from it.
export function scrollArea(page: Page): Locator {
  return page.locator('main').filter({ visible: true })
}

// The facts the screen in front lists. Home's balance is a list of the same kind, and is on the
// page too behind a screen opened from it.
export function shownFacts(page: Page): Locator {
  return page.locator('dl').filter({ visible: true })
}

export async function scrollRequest(page: Page, to: 'top' | 'end'): Promise<void> {
  await scrollArea(page).evaluate(
    (area, end) => area.scrollTo(0, end ? area.scrollHeight : 0),
    to === 'end',
  )
}

// Receive and every step of a send are pages of their own, which the arrow in their header leaves.
export async function goBack(page: Page): Promise<void> {
  await page.locator('header').getByRole('button', { name: 'Back', exact: true }).click()
}

// The part of Home that scrolls, under its header: the balance and the lists.
export function homeScrollArea(page: Page): Locator {
  return page.locator('main').filter({ has: page.getByTestId('total-balance') })
}

// How far Home is scrolled, in pixels.
export function homeScrollTop(page: Page): Promise<number> {
  return homeScrollArea(page).evaluate((area) => area.scrollTop)
}

// Picks an option from the menu of the protected address at this place, from 1, on the page
// Receive's opener opens.
export async function pickAddressOption(page: Page, place: number, option: string): Promise<void> {
  const name = `Options for address ${place}`

  await page.getByRole('button', { name }).click()
  await page.getByRole('menu', { name }).getByRole('menuitem', { name: option }).click()
}

// Home shows its total alone once all of it is available: a part that is pending or protected
// would stand under it, beside what is available. It waits as long as an expectation does, or as
// long as it is told to.
export async function expectAllAvailable(
  page: Page,
  total: string | RegExp,
  wait: { timeout?: number } = {},
): Promise<void> {
  await expect(page.getByTestId('total-balance')).toHaveText(total, wait)
  await expect(page.getByTestId('available-balance')).toHaveCount(0, wait)
}

export async function expectFeeRate(page: Page): Promise<void> {
  await expect(page.getByRole('button', { name: /^Normal/ })).toContainText('sat/vB')
}

// Opens Send's Coins row to pick coins by hand.
export async function chooseCoins(page: Page): Promise<void> {
  await page.getByRole('button', { name: /^Coins/ }).click()
}

// Review's Confirm and an approval window's approve button act only while the end of what they
// show is on screen, so this scrolls there first, as someone reading it would, and again if it
// grows meanwhile.
export async function approveIn(page: Page, label: string): Promise<void> {
  const button = page.getByRole('button', { name: label, exact: true })

  await expect(async () => {
    await scrollRequest(page, 'end')
    await expect(button).toBeEnabled({ timeout: 1_000 })
  }).toPass({ timeout: 20_000 })
  await button.click()
}

// An approval window's Reject has the service worker close the window at once, from outside the
// page, and that can land before Playwright hears the click did: the window closing is the click.
export async function rejectIn(page: Page): Promise<void> {
  const closed = page.waitForEvent('close')

  await page
    .getByRole('button', { name: 'Reject', exact: true })
    .click()
    .catch((error: unknown) => {
      if (!page.isClosed()) throw error
    })
  await closed
}

export async function sendBitcoin(page: Page, recipient: string, amount: string): Promise<string> {
  await page.getByRole('button', { name: 'Send' }).click()
  await expect(page.getByLabel('Recipient')).toBeFocused()
  await page.getByLabel('Recipient').fill(recipient)
  await page.getByLabel('Amount (BTC)').fill(amount)
  await expectFeeRate(page)
  await page.getByRole('button', { name: 'Review' }).click()
  await expect(page.getByTestId('review-recipient')).toHaveText(recipient)
  await approveIn(page, 'Confirm and send')
  await expectNoAlert(page, page.getByText('Bitcoin sent'))

  const txid = (await page.getByTestId('sent-txid').textContent()) ?? ''

  await page.getByRole('button', { name: 'Done' }).click()

  return txid
}

export async function addVirtualAuthenticator(page: Page): Promise<void> {
  const client = await page.context().newCDPSession(page)

  await client.send('WebAuthn.enable')
  await client.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      hasPrf: true,
      automaticPresenceSimulation: true,
    },
  })
}

// Home offers its Inscriptions tab only once a sync finds an inscription in the wallet.
export async function showInscription(
  page: Page,
  inscriptionId: string,
  timeout = 20_000,
): Promise<Locator> {
  const inscription = page.getByTestId(`inscription-${inscriptionId}`)

  await page.getByRole('tab', { name: 'Inscriptions' }).click({ timeout })
  await expect(inscription).toBeVisible({ timeout })

  return inscription
}

export async function expectNoAlert(page: Page, success: Locator, timeout = 20_000): Promise<void> {
  const alert = page.getByRole('alert')

  await expect(success.or(alert).first()).toBeVisible({ timeout })

  if (await alert.isVisible()) throw new Error(`The popup showed: ${await alert.textContent()}`)
}

// Reads the seed's public key and returns to the vault and multisig actions.
export async function readMiniscriptKey(page: Page): Promise<string> {
  await page.getByRole('button', { name: 'Share a public key' }).click()

  const key = (await page.getByTestId('miniscript-key').textContent()) ?? ''

  await goBack(page)

  return key
}

// Adds a miniscript wallet under a seed from its review and saves its backup, so it shows
// addresses. The active wallet's name opens the wallet list. Returns the descriptor from the
// backup file.
export async function addMiniscriptWallet(
  page: Page,
  wallets: { active: string; parent: string; name: string },
  descriptor: (ownKey: string) => string,
): Promise<string> {
  const { active, parent, name } = wallets

  await page.getByRole('button', { name: active }).click()
  await page.getByRole('button', { name: `Add miniscript wallet to ${parent}` }).click()

  const ownKey = await readMiniscriptKey(page)

  await page.getByRole('button', { name: 'Import a wallet' }).click()
  await page.getByLabel('Descriptor or backup file').fill(descriptor(ownKey))
  await page.getByLabel('Wallet name').fill(name)
  await page.getByRole('button', { name: 'Review' }).click()
  await expect(page.getByRole('heading', { name: `Add ${name}` })).toBeVisible({ timeout: 20_000 })
  await page.getByRole('button', { name: 'Add wallet' }).click()
  await expect(page.getByRole('button', { name })).toBeVisible({ timeout: 20_000 })
  await page.getByRole('button', { name: 'Receive' }).click()

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Download backup' }).click(),
  ])
  const backup = openedBackup(await download.path(), ownKey)

  await page.getByRole('button', { name: 'I saved it' }).click()
  await expect(page.getByTestId('receive-address')).toBeVisible({ timeout: 20_000 })
  await goBack(page)

  return backup.descriptor
}

// A downloaded backup, opened with one of the wallet's regtest keys.
export function openedBackup(path: string, key: string): WalletBackup {
  const extendedKey = key.slice(key.indexOf(']') + 1)
  const backup = openBackup(readFileSync(path, 'utf8'), [
    extendedKeyPublicKey(extendedKey, networks.regtest),
  ])

  if (!backup) throw new Error(`${key} doesn't open the backup`)

  return backup
}
