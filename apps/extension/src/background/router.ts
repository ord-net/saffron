import { UnknownBroadcastError } from '@saffron/core'
import {
  activeWalletOperations,
  messageVersion,
  type OperationMap,
  type OperationName,
  type OperationRequest,
  type OperationResponse,
} from '../messaging/operations'
import { LockedError } from './services/session'

export class WalletChangedError extends Error {
  constructor() {
    super('Another Saffron window switched wallets, so Saffron went back to Home.')
    this.name = 'WalletChangedError'
  }
}

export type OperationHandlers = {
  [Name in OperationName]: (
    payload: OperationMap[Name]['request'],
  ) => Promise<OperationMap[Name]['response']>
}

export type MessageSender = { id?: string; url?: string }

export type RouterContext = {
  extensionId: string
  extensionOrigin: string
  beforeOperation?: (operation: OperationName) => Promise<void>
  activeWalletId?: () => Promise<string>
}

type RoutedHandlers = Partial<OperationHandlers>

export function createRouter(handlers: RoutedHandlers, context: RouterContext) {
  return (
    message: unknown,
    sender: MessageSender,
    sendResponse: (response: OperationResponse) => void,
  ): boolean => {
    if (!isTrustedSender(sender, context)) return false
    if (!isOperationRequest(message, handlers)) return false

    handleOperation(handlers, message, context).then(sendResponse)

    return true
  }
}

async function handleOperation(
  handlers: RoutedHandlers,
  request: OperationRequest,
  context: RouterContext,
): Promise<OperationResponse> {
  const handler = handlers[request.operation] as (
    payload: unknown,
  ) => Promise<OperationMap[OperationName]['response']>

  try {
    await context.beforeOperation?.(request.operation)

    if (activeWalletOperations.has(request.operation) && context.activeWalletId) {
      if ((await context.activeWalletId()) !== request.shownWalletId) throw new WalletChangedError()
    }

    return { ok: true, result: await handler(request.payload) }
  } catch (error) {
    return failure(error)
  }
}

function failure(error: unknown): OperationResponse {
  if (!(error instanceof Error)) return { ok: false, error: String(error) }
  if (error instanceof LockedError) return { ok: false, error: error.message, code: 'locked' }
  if (error instanceof WalletChangedError) {
    return { ok: false, error: error.message, code: 'wallet-changed' }
  }
  if (error instanceof UnknownBroadcastError) {
    return { ok: false, error: error.message, code: 'broadcast-unknown' }
  }

  return { ok: false, error: error.message }
}

function isTrustedSender(sender: MessageSender, context: RouterContext): boolean {
  return (
    sender.id === context.extensionId && Boolean(sender.url?.startsWith(context.extensionOrigin))
  )
}

function isOperationRequest(
  message: unknown,
  handlers: RoutedHandlers,
): message is OperationRequest {
  if (typeof message !== 'object' || message === null) return false

  const candidate = message as Partial<OperationRequest>

  return (
    candidate.version === messageVersion &&
    typeof candidate.operation === 'string' &&
    (candidate.shownWalletId == null || typeof candidate.shownWalletId === 'string') &&
    Object.hasOwn(handlers, candidate.operation)
  )
}
