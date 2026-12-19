import { randomBytes } from 'node:crypto'
import type { Page } from '@playwright/test'
import { collectionsPath, parseCollectionCatalog } from '@saffron/chain'
import type { FakeControl } from '../../api/test/fakes'
import { expect, test } from './fixtures'
import {
  backUpNewMnemonic,
  goBack,
  openSettings,
  popupSize,
  sendBitcoin,
  setPassword,
  showInscription,
  shownFacts,
} from './flows'
import { collectionFakesControlUrl, collectionsApiUrl } from './local-services'
import {
  fund,
  inscribeChild,
  inscribeText,
  randomTaprootAddress,
  transactionExists,
} from './regtest'

const floor = 25_000
const collectionsRequests = `${collectionsApiUrl}/**`

// A new wallet, and the addresses it receives bitcoin and inscriptions at.
async function createWallet(
  page: Page,
  extensionId: string,
): Promise<{ paymentAddress: string; ordinalsAddress: string }> {
  await page.setViewportSize(popupSize)
  await page.goto(`chrome-extension://${extensionId}/popup.html`)
  await backUpNewMnemonic(page)
  await setPassword(page)
  await page.getByRole('button', { name: 'Receive', exact: true }).click()

  const paymentAddress = (await page.getByTestId('receive-address').textContent()) ?? ''

  await page.getByRole('tab', { name: 'Protected' }).click()

  const ordinalsAddress = (await page.getByTestId('receive-address').textContent()) ?? ''

  await goBack(page)

  return { paymentAddress, ordinalsAddress }
}

// Lists a parent's children as a collection of its own, with a floor, and waits until the API
// answers with it. The fake list then holds this collection only.
async function listCollection(parentId: string): Promise<{ slug: string; name: string }> {
  const slug = `e2e-${randomBytes(4).toString('hex')}`
  const name = `Regtest ${slug.slice(4)}`
  const control: FakeControl = {
    list: [{ slug, name, type: 'parent', ids: [parentId] }],
    floors: { [slug]: floor },
  }
  const taken = await fetch(collectionFakesControlUrl, {
    method: 'PUT',
    body: JSON.stringify(control),
  })

  expect(taken.status).toBe(204)
  await expect
    .poll(
      async () => {
        const answer = await fetch(`${collectionsApiUrl}${collectionsPath('regtest')}`)
        const catalog = answer.ok ? parseCollectionCatalog(await answer.text()) : null

        return catalog?.collections.find((collection) => collection.slug === slug) ?? null
      },
      { timeout: 30_000 },
    )
    .toMatchObject({ floor })

  return { slug, name }
}

test('the Inscriptions tab groups the children of a listed parent, values them at the floor, and asks nothing once switched off', async ({
  context,
  page,
  extensionId,
}) => {
  test.setTimeout(240_000)

  const { ordinalsAddress } = await createWallet(page, extensionId)
  const first = inscribeChild('First child', ordinalsAddress)
  const second = inscribeChild('Second child', ordinalsAddress, first.parentId)
  const loose = inscribeText('In no collection', ordinalsAddress)
  const { slug, name } = await listCollection(first.parentId)
  const row = page.getByTestId(`collection-${slug}`)

  await test.step('the collection is a row with its count and its value', async () => {
    await page.reload()
    await showInscription(page, loose)

    await expect(row).toContainText(name, { timeout: 20_000 })
    await expect(row).toContainText('2 inscriptions')
    await expect(row).toContainText('0.0005')
    await expect(page.getByTestId('floor-value')).toHaveText('0.0005')
    await expect(page.getByRole('heading', { name: 'Other inscriptions' })).toBeVisible()
    await expect(page.getByTestId(`inscription-${first.childId}`)).toHaveCount(0)
  })

  await test.step('the row opens the collection', async () => {
    await row.click()

    await expect(page.getByRole('heading', { name })).toBeVisible()
    await expect(page.getByTestId(`inscription-${first.childId}`)).toBeVisible()
    await expect(page.getByTestId(`inscription-${second.childId}`)).toBeVisible()
    await expect(page.getByTestId(`inscription-${loose}`)).toBeHidden()
    await expect(page.getByText('Floor price')).toBeVisible()
    await expect(shownFacts(page)).toContainText('0.00025')
    await expect(shownFacts(page)).toContainText('0.0005')
    await goBack(page)
  })

  await test.step('switched off, Saffron asks no collections API, a new inscription or not', async () => {
    const asked: string[] = []
    const off = page
      .getByRole('group', { name: 'Group inscriptions by collection' })
      .getByRole('button', { name: 'Off' })

    await openSettings(page)
    await off.click()
    await expect(off).toHaveAttribute('aria-pressed', 'true')
    context.on('request', (request) => {
      if (request.url().startsWith(collectionsApiUrl)) asked.push(request.url())
    })
    await goBack(page)

    await showInscription(page, first.childId)

    const later = inscribeText('After the switch', ordinalsAddress)

    await page.reload()
    await showInscription(page, later)
    // A request for the new inscription would leave after the sync that found it, so another
    // sync comes before the count.
    await page.reload()
    await showInscription(page, later)

    await expect(page.getByRole('list', { name: 'Collections' })).toHaveCount(0)
    await expect(page.getByRole('heading', { name: 'Other inscriptions' })).toHaveCount(0)
    expect(asked).toEqual([])
  })
})

test('with the collections API down, the tab says so, a send still goes out, and Try again reads it', async ({
  context,
  page,
  extensionId,
}) => {
  test.setTimeout(240_000)

  const { paymentAddress, ordinalsAddress } = await createWallet(page, extensionId)
  const { parentId, childId } = inscribeChild('Only child', ordinalsAddress)
  const { slug } = await listCollection(parentId)
  const card = page.getByRole('alert', { name: 'Collections failed' })
  let refused = 0

  fund(paymentAddress, '0.01')
  await context.route(collectionsRequests, (route) => {
    refused += 1

    return route.abort('connectionrefused')
  })

  await test.step('the tab lists the inscriptions under what failed', async () => {
    await page.reload()
    await showInscription(page, childId)

    await expect(card).toContainText("Saffron couldn't read collections", { timeout: 20_000 })
    await expect(card).toContainText("Saffron can't reach the collections server.")
    await expect(page.getByRole('list', { name: 'Collections' })).toHaveCount(0)
  })

  await test.step('a send goes out', async () => {
    const txid = await sendBitcoin(page, randomTaprootAddress(), '0.001')

    expect(await transactionExists(txid)).toBe(true)
  })

  await test.step('Try again reads the collections once the API answers', async () => {
    const tryAgain = card.getByRole('button', { name: 'Try again' })

    // The tab asks for a read after every sync it sees, and one that came once the API is back
    // would clear the card with nothing pressed. So a sync ends first, on another tab: the one
    // that shows what was just received. Then the tab opens, and every read the page asks for by
    // itself is refused: the reload's, its sync's and the tab's own, which can share a request.
    // They are over once none has been refused for a second and the button can be pressed, long
    // before the next sync.
    await page.getByRole('tab', { name: 'Activity' }).click()

    const received = fund(paymentAddress, '0.002')
    const before = refused

    await page.reload()
    await expect(page.getByTestId(`activity-${received}`)).toBeVisible({ timeout: 45_000 })
    await page.getByRole('tab', { name: 'Inscriptions' }).click()
    await expect(async () => {
      const seen = refused

      await page.waitForTimeout(1_000)
      expect(refused).toBe(seen)
      expect(refused).toBeGreaterThan(before)
    }).toPass({ timeout: 20_000 })
    await expect(tryAgain).toBeEnabled()

    await context.unroute(collectionsRequests)
    await tryAgain.click()

    await expect(card).toHaveCount(0, { timeout: 20_000 })
    await expect(page.getByTestId(`collection-${slug}`)).toContainText('1 inscription')
  })
})
