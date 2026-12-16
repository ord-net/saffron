import { type ProviderFailure, providerErrorCodes } from '@saffron/provider'
import { type Browser, browser } from 'wxt/browser'
import { isProviderOrigin } from '../../config/provider'
import {
  approvalPortName,
  listenMethod,
  type ProviderAnswer,
  providerPortName,
  wbipMethod,
} from '../../provider/provider-messages'
import { lockIfIdle } from '../services/session'
import { loadSettings } from '../services/settings'
import { providerHandlers } from './provider-handlers'
import type { ProviderHandler } from './provider-params'
import { isOrdServerPage, recordDocument } from './site-documents'
import { failureOf } from './site-failures'
import { wbipHandlers } from './wbip-handlers'

type Port = Browser.runtime.Port

export const ordServerFailure: ProviderFailure = {
  code: providerErrorCodes.unauthorized,
  message:
    "Saffron answers no page on an ord server it reads, since any inscription's code can run there.",
}

export function handleConnection(port: Port): void {
  if (port.name === approvalPortName && isApprovalPage(port.sender)) {
    keepAlive(port)
    return
  }

  const origin = port.name === providerPortName ? pageOrigin(port.sender) : null

  if (!origin) {
    port.disconnect()
    return
  }

  const requesterGone = new AbortController()

  port.onDisconnect.addListener(() => requesterGone.abort())
  port.onMessage.addListener((message: unknown) => {
    answerPage(port.sender, origin, message, requesterGone.signal)
      .catch((error: unknown) => failure(failureOf(error)))
      .then((reply) => {
        if (!requesterGone.signal.aborted) port.postMessage(reply)
      })
  })
}

async function answerPage(
  sender: Browser.runtime.MessageSender | undefined,
  origin: string,
  message: unknown,
  requesterGone: AbortSignal,
): Promise<ProviderAnswer> {
  if (isOrdServerPage(origin, await loadSettings())) return failure(ordServerFailure)

  // Events reach the pages that called, so the page is known before its call is answered.
  await recordDocument(sender, origin).catch(() => undefined)

  return answer(origin, message, requesterGone)
}

async function answer(
  origin: string,
  message: unknown,
  requesterGone: AbortSignal,
): Promise<ProviderAnswer> {
  const { method, params } = (message ?? {}) as { method?: unknown; params?: unknown }

  if (method === listenMethod) return { ok: true, result: null }
  if (method !== wbipMethod) return run(providerHandlers, method, origin, params, requesterGone)

  const call = (params ?? {}) as { method?: unknown; params?: unknown }

  return run(wbipHandlers, call.method, origin, call.params, requesterGone)
}

async function run(
  handlers: Record<string, ProviderHandler>,
  method: unknown,
  origin: string,
  params: unknown,
  requesterGone: AbortSignal,
): Promise<ProviderAnswer> {
  const handler =
    typeof method === 'string' && Object.hasOwn(handlers, method) ? handlers[method] : undefined

  if (!handler) {
    return failure({ code: providerErrorCodes.methodNotFound, message: `Saffron has no ${method}` })
  }

  try {
    // Past the auto-lock deadline a page's request finds Saffron locked, as the popup's operations do.
    await lockIfIdle()

    return { ok: true, result: await handler(origin, params, requesterGone) }
  } catch (error) {
    return failure(failureOf(error))
  }
}

function failure(error: ProviderFailure): ProviderAnswer {
  return { ok: false, error }
}

// Only a tab's top frame, on a secure site or a local development server, can ask.
export function pageOrigin(sender: Browser.runtime.MessageSender | undefined): string | null {
  if (sender?.id !== browser.runtime.id || sender.frameId !== 0 || sender.tab?.id === undefined) {
    return null
  }

  const address = sender.origin ?? sender.url

  // A sandboxed page's origin is "null".
  if (!address || !URL.canParse(address)) return null

  const url = new URL(address)

  return isProviderOrigin(url) ? url.origin : null
}

function isApprovalPage(sender: Browser.runtime.MessageSender | undefined): boolean {
  return (
    sender?.id === browser.runtime.id &&
    Boolean(sender.url?.startsWith(browser.runtime.getURL('/approve.html')))
  )
}

// Chrome stops an idle service worker after 30 seconds, which would drop the request while the
// user reads it. The approval window sends a message on this port every 20 seconds instead.
function keepAlive(port: Port): void {
  port.onMessage.addListener(() => undefined)
}
