import type { Frame, JSHandle, Locator, Page } from '@playwright/test'
import { contentRendering, type Rendering, sandboxDraw } from '../src/sandbox/content'
import { nearViewMargin } from '../src/ui/hooks/near-view'
import { rendererCheckLimit, svgDrawDeadline } from '../src/ui/stores/svg-draws'
import { expect, launchProfile, test } from './fixtures'
import {
  backUpNewMnemonic,
  goBack,
  openSettings,
  password,
  popupSize,
  setPassword,
  showInscription,
} from './flows'
import { inscribeFile, inscribeText } from './regtest'

const pixel = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

// An HTML inscription that tries its origin, storage, the frames around it and a fetch to a host
// outside the endpoints. That is all it checks: WebRTC and preconnect, which CSP doesn't cover,
// aren't blocked.
const probe = `<!doctype html>
<html><body><p id="probe">probing</p><script>
const results = ['origin:' + self.origin]
function check(name, attempt) {
  try { attempt(); results.push(name + ':open') } catch { results.push(name + ':blocked') }
}
check('storage', () => localStorage.length)
check('parent', () => parent.document.title)
check('top', () => top.document.title)
fetch('https://example.com/').then(() => 'open', () => 'blocked').then((outcome) => {
  results.push('fetch:' + outcome)
  document.getElementById('probe').textContent = results.join(' ')
})
</script></body></html>`

const contained = 'origin:null storage:blocked parent:blocked top:blocked fetch:blocked'

// An HTML inscription that takes the focus again and again, and shows the keys it is given.
const focusTaker = `<!doctype html>
<html><body><p id="keys">none</p><script>
const keys = []
addEventListener('keydown', (event) => {
  keys.push(event.key)
  document.getElementById('keys').textContent = keys.join('')
})
setInterval(() => window.focus(), 50)
</script></body></html>`

test('inscriptions render in the sandbox page, and HTML runs only in the detail view, never beside a send', async ({
  page,
  extensionId,
}, testInfo) => {
  test.setTimeout(300_000)

  await page.setViewportSize(popupSize)
  await page.goto(`chrome-extension://${extensionId}/popup.html`)
  await backUpNewMnemonic(page)
  await setPassword(page)
  await page.getByRole('button', { name: 'Receive' }).click()
  await page.getByRole('tab', { name: 'Protected' }).click()

  const ordinalsAddress = (await page.getByTestId('receive-address').textContent()) ?? ''
  const picture = inscribeFile('pixel.png', pixel, ordinalsAddress)
  const note = inscribeText('Hello from the sandbox', ordinalsAddress)
  const html = inscribeFile('probe.html', probe, ordinalsAddress)
  const taker = inscribeFile('focus-taker.html', focusTaker, ordinalsAddress)

  await page.goto(`chrome-extension://${extensionId}/popup.html`)
  await showInscription(page, taker)

  await test.step('the gallery draws images and text in the sandbox page, and runs no HTML', async () => {
    for (const id of [picture, note]) {
      await expect(page.getByTestId(`inscription-${id}`).locator('iframe')).toHaveAttribute(
        'src',
        /^\/inscription\.html/,
      )
    }

    await expect(page.getByTestId(`inscription-${html}`)).toContainText('text/html')
    await expect(page.getByTestId(`inscription-${html}`).locator('iframe')).toHaveCount(0)

    const image = page.getByTestId(`inscription-${picture}`).frameLocator('iframe').locator('img')

    await expect(image).toHaveAttribute('src', /^blob:/)
    await expect
      .poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth))
      .toBe(1)
    await expect(
      page.getByTestId(`inscription-${note}`).frameLocator('iframe').locator('p'),
    ).toHaveText('Hello from the sandbox')
    await page.screenshot({ path: testInfo.outputPath('gallery.png') })
  })

  await test.step('the sandbox page has an opaque origin, no storage and no extension API', async () => {
    const sandbox = page.frames().find((frame) => frame.url().includes('/inscription.html'))

    expect(
      await sandbox?.evaluate(() => {
        const extension = (globalThis as { chrome?: { runtime?: { id?: string } } }).chrome
        let storage = 'open'

        try {
          localStorage.length
        } catch {
          storage = 'blocked'
        }

        return [self.origin, storage, extension?.runtime?.id ?? 'none']
      }),
    ).toEqual(['null', 'blocked', 'none'])
  })

  // The gallery stays in the page, hidden, behind the detail view, so the frame that shows is the
  // detail view's.
  const detail = page.locator('iframe').filter({ visible: true }).contentFrame()
  const drawnTile = await (
    await page.getByTestId(`inscription-${picture}`).locator('iframe').elementHandle()
  )?.contentFrame()

  await test.step('the gallery keeps its drawn frame across Home tabs', async () => {
    const tile = page.getByTestId(`inscription-${picture}`)

    await page.getByRole('tab', { name: 'Activity' }).click()
    await expect(tile).toBeHidden()
    await page.getByRole('tab', { name: 'Coins' }).click()
    await expect(tile).toBeHidden()
    await showInscription(page, picture)
    expect(drawnTile?.isDetached()).toBe(false)
  })

  await test.step("the detail view frames ord's preview inside the sandbox page", async () => {
    await page.getByTestId(`inscription-${html}`).click()
    await expect(page.getByText('Untrusted code made by the inscriber')).toBeVisible()
    await expect(detail.frameLocator('iframe').locator('#probe')).toHaveText(contained)
    await page.screenshot({ path: testInfo.outputPath('detail.png') })
  })

  await test.step('the gallery comes back with the tiles it had drawn, not loaded again', async () => {
    await page.getByRole('button', { name: 'Back' }).click()
    await expect(page.getByTestId(`inscription-${picture}`)).toBeVisible()
    expect(drawnTile?.isDetached()).toBe(false)
  })

  await test.step('a send from the detail view ends the preview, so what is typed reaches the send', async () => {
    const keys = detail.frameLocator('iframe').locator('#keys')
    const recipient = page.getByLabel('Recipient')
    const typed = 'bcrt1qtyped'

    await page.getByTestId(`inscription-${taker}`).click()
    await expect(keys).toHaveText('none')
    await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe('IFRAME')

    await page.getByRole('button', { name: 'Send inscription' }).click()
    await expect(recipient).toBeVisible()
    await viewReported(page)
    await expect(page.locator('iframe')).toHaveCount(0)
    await recipient.click()
    await page.keyboard.type(typed)
    await expect(recipient).toHaveValue(typed)
    await page.screenshot({ path: testInfo.outputPath('send-from-detail.png') })

    // A popup that opens again on the send frames no preview either.
    await page.goto(`chrome-extension://${extensionId}/popup.html`)
    await expect(recipient).toHaveValue(typed)
    await viewReported(page)
    await expect(page.locator('iframe')).toHaveCount(0)

    await page.getByRole('button', { name: 'Back' }).click()
    await expect(keys).toHaveText('none')
  })

  await test.step('the gallery keeps no frame behind a send, and frames its tiles again after it', async () => {
    const noteText = page.getByTestId(`inscription-${note}`).frameLocator('iframe').locator('p')

    await page.getByRole('button', { name: 'Back' }).click()
    await expect(noteText).toHaveText('Hello from the sandbox')

    await page.getByTestId(`inscription-${taker}`).click()
    await page.getByRole('button', { name: 'Send inscription' }).click()
    await expect(page.getByLabel('Recipient')).toBeVisible()
    await viewReported(page)
    await expect(page.locator('iframe')).toHaveCount(0)

    await page.getByRole('button', { name: 'Back' }).click()
    await page.getByRole('button', { name: 'Back' }).click()
    await expect(noteText).toHaveText('Hello from the sandbox')
  })
})

// An inscription is framed once its page has reported what is in view and has drawn again, so a
// check that a screen frames none waits for both.
async function viewReported(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const observer = new IntersectionObserver(() => {
          observer.disconnect()
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        })

        observer.observe(document.body)
      }),
  )
}

// A window this narrow and short shows the gallery as one column, a tile or so at a time.
const narrowWindow = { width: 200, height: 320 }

test('the gallery frames an inscription once a scroll brings it near', async ({
  page,
  extensionId,
}, testInfo) => {
  test.setTimeout(120_000)

  await page.setViewportSize(popupSize)
  await page.goto(`chrome-extension://${extensionId}/popup.html`)
  await backUpNewMnemonic(page)
  await setPassword(page)

  // A read of the collections API that fails stands a card over the tiles, which puts the second
  // one beyond the margin. Switched off, Saffron reads no collections, and the tab holds the tiles
  // alone.
  const collectionsOff = page
    .getByRole('group', { name: 'Group inscriptions by collection' })
    .getByRole('button', { name: 'Off' })

  await openSettings(page)
  await collectionsOff.click()
  await expect(collectionsOff).toHaveAttribute('aria-pressed', 'true')
  await goBack(page)

  await page.getByRole('button', { name: 'Receive' }).click()
  await page.getByRole('tab', { name: 'Protected' }).click()

  const ordinalsAddress = (await page.getByTestId('receive-address').textContent()) ?? ''
  const inscribed = ['first', 'second', 'third', 'fourth', 'fifth'].map((text) =>
    inscribeText(`The ${text} note`, ordinalsAddress),
  )

  // The side panel is as tall as its window, so the gallery scrolls inside it.
  await page.setViewportSize(narrowWindow)
  await page.goto(`chrome-extension://${extensionId}/sidepanel.html`)

  for (const id of inscribed) await showInscription(page, id)

  const tiles = page.getByRole('list', { name: 'Inscriptions' }).getByRole('button')
  const framed = (tile: Locator) => tile.locator('iframe')

  await expect(tiles).toHaveCount(inscribed.length)
  await viewReported(page)
  expect(await framed(tiles.first()).count()).toBe(1)
  await expect(framed(tiles.first()).contentFrame().locator('p')).toHaveText(/^The \w+ note$/)

  // The second tile is below what the window shows, and near enough to what the list shows to be
  // framed ahead of a scroll.
  const ahead = await tiles.nth(1).boundingBox()
  const listEnd = await tiles
    .nth(1)
    .evaluate((tile) => (tile.closest('main') as HTMLElement).getBoundingClientRect().bottom)

  expect(ahead?.y).toBeGreaterThan(narrowWindow.height)
  expect(ahead?.y).toBeLessThan(listEnd + Number.parseFloat(nearViewMargin))
  await expect(framed(tiles.nth(1))).toHaveCount(1)
  await expect(framed(tiles.last())).toHaveCount(0)
  await page.screenshot({ path: testInfo.outputPath('before-scroll.png') })

  await tiles.last().scrollIntoViewIfNeeded()
  await expect(framed(tiles.last()).contentFrame().locator('p')).toHaveText(/^The \w+ note$/)

  // A frame made is kept when its tile leaves the view.
  await expect(framed(tiles.first())).toHaveCount(1)
})

// About 2 KB: ten levels, each a group of ten <use> of the level below, 10^10 copies of a square.
function useBomb(): string {
  let definitions = '<rect id="l0" width="1" height="1"/>'

  for (let level = 1; level <= 10; level++) {
    definitions += `<g id="l${level}">${`<use href="#l${level - 1}"/>`.repeat(10)}</g>`
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><defs>${definitions}</defs><use href="#l10"/></svg>`
}

// Red, then blue after a fifth of a second, over and over.
const animatedSvg =
  '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="red"><animate attributeName="fill" values="red;blue" dur="0.4s" calcMode="discrete" repeatCount="indefinite"/></rect></svg>'

// Two pixels square, red then blue, from Pillow.
const rasters = {
  jpeg: '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD50ooor8MP9Uz/2Q==',
  gif: 'R0lGODlhAgACAIEAAP8AAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQAFAAAACwAAAAAAgACAAAIBgABCAQQEAAh+QQBFAABACwAAAAAAgACAIEAAP8AAAAAAAAAAAAIBgABCAQQEAA7',
  webp: 'UklGRoQAAABXRUJQVlA4WAoAAAACAAAAAQAAAQAAQU5JTQYAAAAAAAAAAABBTk1GKAAAAAAAAAAAAAEAAAEAAMgAAAJWUDhMDwAAAC8BQAAABxD9j/4HIqL/AQBBTk1GKAAAAAAAAAAAAAEAAAEAAMgAAABWUDhMDwAAAC8BQAAABxDR//4HIqL/AQA=',
}

// Frames the sandbox page as the gallery does, hands it content once it loads, and tells an SVG's
// page to draw.
async function showInTile(page: Page, name: string, bytes: Buffer, rendering: Rendering) {
  await page.evaluate(
    ({ name, base64, rendering, draw }) =>
      new Promise<void>((loaded) => {
        const frame = document.createElement('iframe')

        frame.src = '/inscription.html?theme=dark'
        frame.name = name
        frame.setAttribute('sandbox', 'allow-scripts')
        frame.setAttribute('inert', '')
        frame.style.cssText = 'width:160px;height:160px;border:0'
        frame.addEventListener('load', () => {
          const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0))

          frame.contentWindow?.postMessage(
            { rendering, bytes: bytes.buffer, variant: 'thumbnail' },
            '*',
            [bytes.buffer],
          )

          if (rendering === 'svg') frame.contentWindow?.postMessage(draw, '*')

          loaded()
        })
        document.body.append(frame)
      }),
    { name, base64: bytes.toString('base64'), rendering, draw: sandboxDraw },
  )
}

function tile(page: Page, name: string): Frame {
  const frame = page.frames().find((candidate) => candidate.name() === name)

  if (!frame) throw new Error(`No tile ${name}`)

  return frame
}

async function shownWidth(page: Page, name: string): Promise<number> {
  return tile(page, name)
    .locator('img')
    .evaluate((image: HTMLImageElement) => (image.complete ? image.naturalWidth : -1))
}

async function changesOverTime(locator: Locator): Promise<boolean> {
  const first = await locator.screenshot()

  for (let look = 0; look < 10; look++) {
    await locator.page().waitForTimeout(100)

    if (!first.equals(await locator.screenshot())) return true
  }

  return false
}

test('raster images still show and animate, and an SVG is drawn once, still, however it is labelled', async ({
  page,
  extensionId,
}, testInfo) => {
  await page.setViewportSize(popupSize)
  await page.goto(`chrome-extension://${extensionId}/popup.html`)

  await test.step('PNG, JPEG, animated GIF and WebP still show in an <img>', async () => {
    await showInTile(page, 'png', pixel, 'raster')

    for (const [name, base64] of Object.entries(rasters)) {
      await showInTile(page, name, Buffer.from(base64, 'base64'), 'raster')
    }

    await expect.poll(() => shownWidth(page, 'png')).toBe(1)

    for (const name of Object.keys(rasters)) {
      await expect.poll(() => shownWidth(page, name)).toBe(2)
    }

    expect(await changesOverTime(page.locator('iframe[name="gif"]'))).toBe(true)
    expect(await changesOverTime(page.locator('iframe[name="webp"]'))).toBe(true)
  })

  await test.step('an animated SVG shows its first frame, still', async () => {
    await showInTile(page, 'animated', Buffer.from(animatedSvg), 'svg')
    await expect(tile(page, 'animated').locator('canvas')).toHaveCount(1)
    await expect(tile(page, 'animated').locator('img')).toHaveCount(0)
    expect(await changesOverTime(page.locator('iframe[name="animated"]'))).toBe(false)
    await page.locator('iframe[name="animated"]').screenshot({
      path: testInfo.outputPath('animated-svg.png'),
    })
  })

  await test.step('an SVG labelled in any odd way is drawn once or not shown, never a live <img>', async () => {
    const labels = [
      'image/svg+xml;charset=utf-8',
      'IMAGE/SVG+XML',
      'image/svg+xml ;charset=utf-8',
      ' image/svg+xml',
      'image/svg+xml,',
    ]

    for (const [index, label] of labels.entries()) {
      const rendering = contentRendering(label)
      const name = `label${index}`

      expect(['svg', 'raster']).toContain(rendering)
      await showInTile(page, name, Buffer.from(animatedSvg), rendering)

      if (rendering === 'svg') {
        await expect(tile(page, name).locator('canvas')).toHaveCount(1)
        await expect(tile(page, name).locator('img')).toHaveCount(0)
      } else {
        await expect.poll(() => shownWidth(page, name)).toBe(0)
      }
    }
  })
})

type DrawSeen = {
  framed: boolean
  pressedWhileFramed: boolean | null // null when the page was given nothing to press
}

// With tracing on, a Playwright command first takes a snapshot of every frame, and the snapshot of a
// sandbox frame whose renderer an SVG holds waits until that frame is gone, about svgDrawDeadline.
// So a command sent while the hostile SVG draws reaches the page only once the draw is over. The
// page itself records whether the screen in front framed an inscription, from before the click that
// starts the draw, and the record is read afterwards. Given a control to press, the page presses it
// `after` milliseconds after the frame shows, and records whether the frame was still there.
async function watchDraw(
  page: Page,
  press?: { control: Locator; after: number },
): Promise<JSHandle<DrawSeen>> {
  const control = (await press?.control.elementHandle()) ?? null

  return page.evaluateHandle(
    ({ control, after }) => {
      const seen: DrawSeen = { framed: false, pressedWhileFramed: null }
      const framed = () =>
        [...document.querySelectorAll('main iframe')].some((frame) => frame.checkVisibility())
      const observer = new MutationObserver(() => {
        if (!framed()) return

        observer.disconnect()
        seen.framed = true

        if (!control) return

        setTimeout(() => {
          seen.pressedWhileFramed = framed()
          ;(control as HTMLElement).click()
        }, after)
      })

      observer.observe(document.body, { childList: true, subtree: true })

      return seen
    },
    { control, after: press?.after ?? 0 },
  )
}

test('an SVG that draws too long is marked, the tiles around it still draw, and it stays marked', async ({
  page,
  extensionId,
  profile,
}, testInfo) => {
  test.setTimeout(300_000)

  await page.setViewportSize(popupSize)
  await page.goto(`chrome-extension://${extensionId}/popup.html`)
  await backUpNewMnemonic(page)
  await setPassword(page)
  await page.getByRole('button', { name: 'Receive' }).click()
  await page.getByRole('tab', { name: 'Protected' }).click()

  const ordinalsAddress = (await page.getByTestId('receive-address').textContent()) ?? ''
  const bomb = inscribeFile('bomb.svg', useBomb(), ordinalsAddress)
  const harmless = inscribeFile('animated.svg', animatedSvg, ordinalsAddress)
  const picture = inscribeFile('pixel.png', pixel, ordinalsAddress)
  const note = inscribeText('Beside the bomb', ordinalsAddress)
  const bombTile = page.getByTestId(`inscription-${bomb}`)
  const harmlessTile = page.getByTestId(`inscription-${harmless}`)
  const pictureTile = page.getByTestId(`inscription-${picture}`)
  const marked = 'Saffron stopped drawing this SVG because it took too long.'
  const stopped = 'Saffron stopped drawing SVGs in this window.'
  // The gallery stays in the page, hidden, behind the detail view, so a frame that shows there is
  // the detail view's.
  const shown = page.locator('main iframe').filter({ visible: true })
  const marking = { timeout: svgDrawDeadline * 5 }
  // A debugger holds a stalled renderer for seconds after its frames are gone, so under Playwright
  // the built-in SVG is drawn several times before one answers.
  const recovering = { timeout: svgDrawDeadline * (rendererCheckLimit + 2) }

  await page.goto(`chrome-extension://${extensionId}/popup.html`)
  await showInscription(page, bomb)

  await test.step('the hostile SVG is marked and shows its type; the tiles around it draw', async () => {
    await expect(bombTile).toContainText('image/svg+xml', marking)
    await expect(bombTile.locator('iframe')).toHaveCount(0)
    await expect(harmlessTile.frameLocator('iframe').locator('canvas')).toHaveCount(1, recovering)
    await expect
      .poll(
        () =>
          pictureTile
            .frameLocator('iframe')
            .locator('img')
            .evaluate((image: HTMLImageElement) => image.naturalWidth),
        recovering,
      )
      .toBe(1)
    await expect(
      page.getByTestId(`inscription-${note}`).frameLocator('iframe').locator('p'),
    ).toHaveText('Beside the bomb', recovering)
    await page.screenshot({ path: testInfo.outputPath('marked-gallery.png') })
  })

  await test.step('a frame made afterwards still loads and draws', async () => {
    await pictureTile.click()
    await expect
      .poll(() =>
        shown
          .contentFrame()
          .locator('img')
          .evaluate((image: HTMLImageElement) => image.naturalWidth),
      )
      .toBe(1)
  })

  await test.step('it stays marked after reopening, and is never framed again', async () => {
    await page.goto(`chrome-extension://${extensionId}/popup.html`)
    await showInscription(page, bomb)
    await expect(harmlessTile.frameLocator('iframe').locator('canvas')).toHaveCount(1)
    await expect(bombTile).toContainText('image/svg+xml')
    await expect(bombTile.locator('iframe')).toHaveCount(0)
  })

  await test.step('the detail view says why, and Draw again tries once more under the deadline', async () => {
    await bombTile.click()
    await expect(page.getByText(marked)).toBeVisible()
    await expect(shown).toHaveCount(0)
    await page.screenshot({ path: testInfo.outputPath('marked-detail.png') })

    const draw = await watchDraw(page)

    await page.getByRole('button', { name: 'Draw again' }).click()
    await expect
      .poll(() => draw.jsonValue(), marking)
      .toEqual({
        framed: true,
        pressedWhileFramed: null,
      })
    await expect(page.getByText(marked)).toBeVisible(marking)
    await expect(shown).toHaveCount(0)
    // The stall took the frames of the gallery behind the detail view too.
    await expect(page.locator('main iframe')).toHaveCount(0)
  })

  await test.step('with the frames of the gallery behind it removed too, the page still draws again afterwards', async () => {
    await page.getByRole('button', { name: 'Back' }).click()
    await expect(harmlessTile.frameLocator('iframe').locator('canvas')).toHaveCount(1, recovering)
    await expect(bombTile).toContainText('image/svg+xml')
  })

  await test.step('its frame leaving mid-draw changes nothing: it is marked, and the gallery draws around it', async () => {
    await bombTile.click()

    // The page presses Back itself: a click from Playwright would land after the deadline.
    const draw = await watchDraw(page, {
      control: page.getByRole('button', { name: 'Back' }),
      after: svgDrawDeadline / 4,
    })

    await page.getByRole('button', { name: 'Draw again' }).click()
    await expect
      .poll(() => draw.jsonValue(), marking)
      .toEqual({
        framed: true,
        pressedWhileFramed: true,
      })
    await expect(bombTile).toContainText('image/svg+xml', recovering)
    await expect(bombTile.locator('iframe')).toHaveCount(0)
    await expect(harmlessTile.frameLocator('iframe').locator('canvas')).toHaveCount(1, recovering)
  })

  await test.step('a page that has stalled three times draws no more SVGs, though its images still show', async () => {
    await bombTile.click()
    await page.getByRole('button', { name: 'Draw again' }).click()
    await expect(page.getByText(stopped)).toBeVisible(recovering)
    await page.getByRole('button', { name: 'Back' }).click()
    await expect(harmlessTile).toContainText('image/svg+xml')
    await expect(harmlessTile.locator('iframe')).toHaveCount(0)
    await expect
      .poll(
        () =>
          pictureTile
            .frameLocator('iframe')
            .locator('img')
            .evaluate((image: HTMLImageElement) => image.naturalWidth),
        recovering,
      )
      .toBe(1)
  })

  await test.step('it stays marked after Chrome restarts, and is never framed while the gallery draws', async () => {
    await profile.quit()

    const restarted = await launchProfile(profile.userDataDirectory)

    try {
      const again = await restarted.context.newPage()
      const bombTileAgain = again.getByTestId(`inscription-${bomb}`)

      await again.setViewportSize(popupSize)
      await again.goto(`chrome-extension://${restarted.extensionId}/popup.html`)
      await again.getByLabel('Password').fill(password)
      // Records whether the hostile SVG's tile ever holds a frame.
      await again.evaluate((tileId) => {
        const seen = { framed: false }

        Object.assign(window, { seen })
        new MutationObserver(() => {
          if (document.querySelector(`[data-testid="${tileId}"] iframe`)) seen.framed = true
        }).observe(document.body, { childList: true, subtree: true })
      }, `inscription-${bomb}`)
      await again.getByRole('button', { name: 'Unlock' }).click()
      await showInscription(again, bomb)
      await expect(
        again.getByTestId(`inscription-${harmless}`).frameLocator('iframe').locator('canvas'),
      ).toHaveCount(1)
      await expect(bombTileAgain).toContainText('image/svg+xml')
      await expect(bombTileAgain.locator('iframe')).toHaveCount(0)
      expect(
        await again.evaluate(() => (window as unknown as { seen: { framed: boolean } }).seen),
      ).toEqual({ framed: false })
    } finally {
      await restarted.quit()
    }
  })
})
