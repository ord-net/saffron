import {
  ProviderError,
  type ProviderMethod,
  providerErrorCodes,
  type WbipMethod,
} from '@saffron/provider'
import { expect, vi } from 'vitest'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import {
  approvalView,
  approvalWindowClosed,
  approve,
  rejectApproval,
} from '../src/background/provider/approvals'
import { providerHandlers } from '../src/background/provider/provider-handlers'
import { wbipHandlers } from '../src/background/provider/wbip-handlers'
import { setOutpointLocked } from '../src/background/services/coin-control'
import * as payouts from '../src/background/services/local-payouts'
import { requireActiveWallet } from '../src/background/services/wallets'

export const origin = 'https://portal.example'

// The approval windows handlers open, by request, and the site that asked.
export const page = { requests: [] as string[], site: new AbortController() }

// Run after the fake browser is reset.
export function watchApprovalWindows(): void {
  page.requests = []
  page.site = new AbortController()
  fakeBrowser.windows.onRemoved.addListener(approvalWindowClosed)

  const create = fakeBrowser.windows.create.bind(fakeBrowser.windows)

  vi.spyOn(fakeBrowser.windows, 'create').mockImplementation(async (data) => {
    page.requests.push(new URL(data?.url as string).searchParams.get('request') ?? '')

    return create(data)
  })
}

export function stopWatching(): void {
  page.site.abort()
  vi.restoreAllMocks()
}

// The user locks an input after signing, as the last payout reservation finishes. WBIP
// reserves once for signing and again after reviewing the transaction for broadcast.
export function lockAfterSigning(outpoint: string, broadcast = false): void {
  const reserve = payouts.reserveLocalPayouts
  const reservation = vi.spyOn(payouts, 'reserveLocalPayouts')
  if (broadcast) reservation.mockImplementationOnce(reserve)
  reservation.mockImplementationOnce(async (...args) => {
    await reserve(...args)
    await setOutpointLocked(outpoint, true)
  })
}

export function call(method: ProviderMethod, params: unknown, from = origin): Promise<unknown> {
  return providerHandlers[method](from, params, page.site.signal)
}

export function callWbip(method: WbipMethod, params: unknown, from = origin): Promise<unknown> {
  return wbipHandlers[method](from, params, page.site.signal)
}

// Waits for the handler to open its window: the test's first, second… request.
export async function waitingRequest(count = 1): Promise<string> {
  await vi.waitFor(() => expect(page.requests.length).toBeGreaterThanOrEqual(count))

  const requestId = page.requests[count - 1]

  if (!requestId) throw new Error('No approval window opened')

  return requestId
}

// Asks to connect from this site and approves the window, as the user would.
export async function connect(from = origin): Promise<string[]> {
  const answer = call('requestAccounts', {}, from)
  const requestId = await waitingRequest(page.requests.length + 1)

  await approvalView(requestId)
  await approve(requestId, { walletId: (await requireActiveWallet()).id })

  return answer as Promise<string[]>
}

export async function openWindows(): Promise<number> {
  return (await fakeBrowser.windows.getAll()).length - 1
}

export async function failureOf(request: Promise<unknown>) {
  const error = await request.catch((caught: unknown) => caught)

  if (!(error instanceof ProviderError)) throw new Error(`Expected a ProviderError, got ${error}`)

  return { code: error.code, message: error.message }
}

export const rejectedInSaffron = {
  code: providerErrorCodes.userRejected,
  message: 'The request was rejected in Saffron',
}

// What the site hears of a request whose window shows this problem, once when the user rejects it
// and once when the user closes the window.
export async function heardAfterProblem(
  ask: () => Promise<unknown>,
  problem: string,
): Promise<Awaited<ReturnType<typeof failureOf>>[]> {
  const heard: Awaited<ReturnType<typeof failureOf>>[] = []

  for (const ending of ['reject', 'close'] as const) {
    const answer = ask()
    const requestId = await waitingRequest(page.requests.length + 1)

    expect(await approvalView(requestId)).toMatchObject({ problem })

    if (ending === 'reject') await rejectApproval(requestId)
    else await fakeBrowser.windows.remove((await fakeBrowser.windows.getAll()).at(-1)?.id ?? -1)

    heard.push(await failureOf(answer))
  }

  return heard
}
