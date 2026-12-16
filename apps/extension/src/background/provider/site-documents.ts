import {
  ProviderError,
  type ProviderEventName,
  type ProviderFailure,
  providerErrorCodes,
} from '@saffron/provider'
import { type Browser, browser } from 'wxt/browser'
import { ordServerUrls } from '../../config/network'
import { isServerOrigin } from '../../config/provider'
import type { SiteEvent } from '../../provider/provider-messages'
import { sessionKeys } from '../../shared/storage-keys'
import type { Settings } from '../../shared/wallet-types'
import { endpointGeneration } from '../services/endpoints'
import { loadSettings, settingsChangesSettled } from '../services/settings'
import { readStorage, updateSession } from '../storage/extension-storage'

type SiteDocument = { tabId: number; origin: string }
type Documents = Record<string, SiteDocument>

// Any inscription's code can run on ord's origin. Check before answering a request or sending
// an event, since the page may have been open before the user chose this server.
function isOrdServerPage(origin: string, settings: Settings): boolean {
  return ordServerUrls(settings).some((url) => isServerOrigin(origin, url))
}

export const ordServerFailure: ProviderFailure = {
  code: providerErrorCodes.unauthorized,
  message:
    "Saffron answers no page on an ord server it reads, since any inscription's code can run there.",
}

export async function requireSiteOrigin(origin: string): Promise<void> {
  await settingsChangesSettled()
  if (isOrdServerPage(origin, await loadSettings())) throw new ProviderError(ordServerFailure)
}

// The pages that called Saffron, so events reach them. Chrome names each document, and a page
// that navigates is a new one, so an event never reaches another site in the same tab. The
// provider runs only in a tab's top frame, so a tab's new document replaces the one before.
export async function recordDocument(
  sender: Browser.runtime.MessageSender | undefined,
  origin: string,
): Promise<void> {
  const documentId = sender?.documentId
  const tabId = sender?.tab?.id

  if (!documentId || tabId === undefined) return
  if ((await documents())[documentId]?.origin === origin) return

  await updateSession<Documents>(sessionKeys.siteDocuments, (current) => ({
    ...outsideTab(current, tabId),
    [documentId]: { tabId, origin },
  }))
}

export async function tabClosed(tabId: number): Promise<void> {
  if (!Object.values(await documents()).some((document) => document.tabId === tabId)) return

  await updateSession<Documents>(sessionKeys.siteDocuments, (current) => outsideTab(current, tabId))
}

export async function emitToSites(
  audience: ReadonlySet<string> | (() => Promise<ReadonlySet<string>>),
  event: ProviderEventName,
  values: unknown[],
): Promise<void> {
  const gone: string[] = []
  const entries = Object.entries(await documents())
  const servers = endpointGeneration()
  const [origins, settings] = await Promise.all([
    typeof audience === 'function' ? audience() : audience,
    loadSettings(),
  ])
  if (servers !== endpointGeneration()) return

  const sends = entries
    .filter(([, { origin }]) => origins.has(origin) && !isOrdServerPage(origin, settings))
    .map(async ([documentId, { tabId, origin }]) => {
      const message: SiteEvent = { target: 'saffron-site-event', origin, event, values }

      await browser.tabs.sendMessage(tabId, message, { documentId }).catch(() => {
        gone.push(documentId)
      })
    })

  await Promise.all(sends)

  if (gone.length === 0) return

  await updateSession<Documents>(sessionKeys.siteDocuments, (current) =>
    Object.fromEntries(Object.entries(current ?? {}).filter(([id]) => !gone.includes(id))),
  )
}

function outsideTab(current: Documents | null, tabId: number): Documents {
  return Object.fromEntries(
    Object.entries(current ?? {}).filter(([, document]) => document.tabId !== tabId),
  )
}

async function documents(): Promise<Documents> {
  return (await readStorage<Documents>('session', sessionKeys.siteDocuments)) ?? {}
}
