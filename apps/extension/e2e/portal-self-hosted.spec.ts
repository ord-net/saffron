import type { Page } from '@playwright/test'
import { keyExpressionAt, mnemonicToSeed, networks } from '@saffron/core'
import type { SaffronProvider } from '@saffron/provider'
import { expect, test } from './fixtures'
import { approveIn, openSettings, readMiniscriptKey, rejectIn } from './flows'
import { portalUrl, selfHostedPortalUrl } from './local-services'
import { approvalFor, expectWalletPage, startSaffron, walletIdOfPage } from './portal-flows'

test.use({ actionTimeout: 20_000, navigationTimeout: 20_000 })

function saffronOf(page: Page) {
  return page.evaluateHandle(() => (window as unknown as { saffron: SaffronProvider }).saffron)
}

test('Saffron trusts a portal of its own once signed in, and sets wallets up and opens them there', async ({
  context,
  extensionId,
}) => {
  test.setTimeout(180_000)

  const cosigner = keyExpressionAt(
    await mnemonicToSeed(`${'zoo '.repeat(11)}wrong`, ''),
    "m/87'/1'/0'",
    networks.regtest,
  )
  const popup = await startSaffron(context, extensionId)
  const portal = await context.newPage()
  let ownKey = ''
  let vaultId = ''

  const policy = (blocks: number) =>
    `tr(${ownKey}/<0;1>/*,and_v(v:pk(${cosigner}/<0;1>/*),older(${blocks})))`

  await test.step('add a miniscript wallet in Saffron', async () => {
    await popup.getByRole('button', { name: 'Wallet 1' }).click()
    await popup.getByRole('button', { name: 'Add miniscript wallet to Wallet 1' }).click()
    ownKey = await readMiniscriptKey(popup)
    await popup.getByRole('button', { name: 'Import a wallet' }).click()
    await popup.getByLabel('Descriptor or backup file').fill(policy(10))
    await popup.getByLabel('Wallet name').fill('Vault')
    await popup.getByRole('button', { name: 'Review' }).click()
    await popup.getByRole('button', { name: 'Add wallet' }).click()
    await expect(popup.getByRole('button', { name: 'Vault' })).toBeVisible({ timeout: 20_000 })
  })

  await test.step('a portal Saffron has never signed in to gets nothing', async () => {
    await portal.goto(selfHostedPortalUrl)

    const saffron = await saffronOf(portal)
    const refused = await saffron.evaluate((provider) =>
      provider.setUpMiniscriptWallet({ walletId: 'any' }).then(
        () => null,
        (error: Error) => error.message,
      ),
    )

    expect(refused).toBe('Sign in with Saffron on this portal first')
  })

  await test.step('signing in trusts it, and it sees the wallet that is at no portal yet', async () => {
    const approval = await approvalFor(portal, () =>
      portal.getByRole('button', { name: 'Sign in with Saffron' }).click(),
    )

    await expect(approval.getByTestId('approval-origin')).toHaveText(selfHostedPortalUrl)
    await expect(approval.getByTestId('approval-new-portal')).toBeVisible()
    await expect(approval.getByTestId('approval-miniscript-wallets')).toHaveText('Vault')
    await approval.screenshot({ path: 'test-results/approval-new-portal.png' })
    await Promise.all([
      approval.waitForEvent('close', { timeout: 20_000 }),
      approveIn(approval, 'Sign in'),
    ])
    await expect(portal.getByTestId('saffron-row')).toHaveText(/Vault.*Share in portal/, {
      timeout: 20_000,
    })
  })

  await test.step('it shares the wallet in the portal, and Saffron opens it there', async () => {
    const approval = await approvalFor(portal, () =>
      portal.getByTestId('saffron-row').getByRole('button', { name: 'Share in portal' }).click(),
    )

    await Promise.all([
      approval.waitForEvent('close', { timeout: 20_000 }),
      approveIn(approval, 'Share in portal'),
    ])
    await expect(portal.getByRole('heading', { name: 'Vault' })).toBeVisible({ timeout: 20_000 })
    expect(new URL(portal.url()).origin).toBe(selfHostedPortalUrl)
    vaultId = walletIdOfPage(portal)
    await portal.screenshot({ path: 'test-results/portal-self-hosted-wallet.png' })

    await popup.reload()
    await popup.getByRole('button', { name: 'Wallet details' }).click()

    const [opened] = await Promise.all([
      context.waitForEvent('page'),
      popup.getByRole('button', { name: 'Open in portal' }).click(),
    ])

    await expectWalletPage(opened, vaultId)
    expect(new URL(opened.url()).origin).toBe(selfHostedPortalUrl)
    await opened.close()
  })

  await test.step("the wallet's menu asks before it forgets the wallet", async () => {
    const menu = portal.getByRole('dialog', { name: 'Wallets' })

    await portal.getByRole('heading', { name: 'Vault' }).getByRole('button').click()
    await menu.getByRole('button', { name: 'Forget Vault…' }).click()
    await expect(menu.getByTestId('forget-wallet')).toContainText('Forget Vault?')
    await menu.getByRole('button', { name: 'Cancel' }).click()
    await expect(menu.getByRole('link', { name: 'Vault' })).toBeVisible()
    await portal.keyboard.press('Escape')
  })

  await test.step("Saffron's own portal doesn't see a wallet that is at another portal", async () => {
    const own = await context.newPage()

    await own.goto(portalUrl)

    const approval = await approvalFor(own, () =>
      own.getByRole('button', { name: 'Sign in with Saffron' }).click(),
    )

    await expect(approval.getByTestId('approval-origin')).toHaveText(portalUrl)
    await expect(approval.getByTestId('approval-new-portal')).toHaveCount(0)
    const wallets = approval.getByTestId('approval-miniscript-wallets')
    await expect(wallets).toBeVisible()
    await expect(wallets).toHaveText('None')
    await rejectIn(approval)
    await own.close()
  })

  await test.step('the default portal opens a wallet that is at no portal yet', async () => {
    let added: Promise<unknown> = Promise.resolve()
    const approval = await approvalFor(portal, async () => {
      added = portal.evaluate(
        (wallet) =>
          (window as unknown as { saffron: SaffronProvider }).saffron.addMiniscriptWallet({
            network: 'regtest',
            wallet,
          }),
        policy(20),
      )
    })

    await Promise.all([
      approval.waitForEvent('close', { timeout: 20_000 }),
      approveIn(approval, 'Add wallet'),
    ])
    expect(await added).toEqual({ name: 'Wallet 3', added: true, backedUp: false })

    await popup.reload()
    await openSettings(popup)

    const rows = popup.getByTestId('portal-row')

    await expect(rows).toHaveCount(2)
    await expect(rows.nth(0)).toContainText('Default')
    await popup
      .getByRole('button', { name: `Make ${selfHostedPortalUrl} the default portal` })
      .click()
    await expect(rows.nth(1)).toContainText('Default')
    await popup.screenshot({ path: 'test-results/popup-portals.png', fullPage: true })

    await popup.reload()
    await popup.getByRole('button', { name: 'Wallet details' }).click()

    const [opened] = await Promise.all([
      context.waitForEvent('page'),
      popup.getByRole('button', { name: 'Share in portal' }).click(),
    ])

    await expect(opened.getByRole('heading', { name: 'Wallet 3' })).toBeVisible({
      timeout: 20_000,
    })
    expect(new URL(opened.url()).origin).toBe(selfHostedPortalUrl)
  })

  await test.step('removing the portal stops its requests', async () => {
    await popup.reload()
    await openSettings(popup)
    await popup.getByRole('button', { name: `Remove ${selfHostedPortalUrl}` }).click()
    await expect(popup.getByTestId('portal-row')).toHaveCount(1)
    await expect(popup.getByTestId('portal-row')).toContainText('Default')

    const refused = await (await saffronOf(portal)).evaluate((provider) =>
      provider.setUpMiniscriptWallet({ walletId: 'any' }).then(
        () => null,
        (error: Error) => error.message,
      ),
    )

    expect(refused).toBe('Sign in with Saffron on this portal first')
  })
})
