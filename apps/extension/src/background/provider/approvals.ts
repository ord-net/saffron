import { UnknownBroadcastError } from '@saffron/core'
import {
  ProviderError,
  type ProviderErrorCode,
  type ProviderFailure,
  providerErrorCodes,
} from '@saffron/provider'
import { type Browser, browser } from 'wxt/browser'
import type { ApprovalOptions, ApprovalView, ApprovalViewHint } from '../../shared/approval-types'
import { approvalWindow, besideToolbar } from '../../shared/approval-window'
import { endpointGeneration } from '../services/endpoints'
import { watchForLock } from '../services/session'
import { siteWindow } from '../services/site-window'
import { StaleReviewError, staleError } from '../services/stale-review'
import { isTrustedPortal } from '../services/trusted-portals'
import { isUnlocked } from './connections'
import { failureOf, heardFailure, rejected } from './site-failures'
import { isPaused, pausedSiteMessage, pauseSite } from './site-pauses'

// The wallet the window showed the request for (the seed for a miniscript request, else the
// active wallet), and what else approving says.
export type ApprovalChoice = { walletId: string } & Partial<ApprovalOptions>

export type Approval<Result> = {
  origin: string
  // Who hears why the request was refused, or failed once approved: any site, for a request about
  // the wallet it's connected to, or only a trusted portal, for one any page may make with no
  // connection (connecting, and the miniscript and portal methods). Any other site hears only that
  // the user rejected it, so it can't learn what the user holds from the windows the user closes.
  // Every site hears of a broadcast that may have gone out (broadcastUnknownOf).
  reasonsFor: 'any site' | 'trusted portals'
  viewKind?: ApprovalView['kind'] // non-authoritative hint so the window preloads its screen chunk
  viewHint?: () => ApprovalViewHint | undefined // read after check() for loading-shell shape/badge
  check?: () => Promise<void> // runs once the site holds its slot, and keeps it, before a window opens
  view: () => Promise<ApprovalView>
  perform: (choice: ApprovalChoice, requireServers: () => void) => Promise<Result>
}

type Outcome = { result: unknown } | { failure: ProviderFailure }
type LoadedView = { view: ApprovalView; problemCode: ProviderErrorCode }
type PrefetchedView = { lockedSince: () => boolean; load: Promise<LoadedView> }

type Pending = {
  approval: Approval<unknown>
  windowId: number | null
  performing: boolean
  windowClosed: boolean
  requesterLeft: boolean
  hidesReads: boolean // its site hears no reasons, so nothing of how long its views read either
  problem: string | null // what the window last showed as blocking the request
  problemCode: ProviderErrorCode // what the site hears of that problem
  actionProblem: RequestProblem | null // the last approval attempt's refusal, shown in the footer
  mayHaveGoneOut: ProviderFailure | null // once an approval's broadcast may have gone out
  loads: Promise<unknown> // the view's loads, one after another
  loading: number
  viewSequence: number
  reviewedServers: number | null
  prefetched: PrefetchedView | null // first load started beside openWindow while unlocked
  settle: (outcome: Outcome) => void
}

const pending = new Map<string, Pending>()
const runningWork = new Map<string, number>() // by origin
const hiddenReads = new Map<string, Promise<void>>() // by origin, the last of its hidden views
const requestWaiting: ProviderFailure = {
  code: providerErrorCodes.requestPending,
  message: 'This site already has a request waiting in Saffron',
}
const endedMessage = 'This request has ended. Close this window.'
const stillReading: ProviderFailure = {
  code: providerErrorCodes.requestPending,
  message: "Saffron is still reading for this site's last request. Ask again in a moment.",
}

// One request per site waits at a time, in a window of its own. Closing the window rejects it,
// and the site going away closes the window.
export async function requestApproval<Result>(
  approval: Approval<Result>,
  requesterGone: AbortSignal,
): Promise<Result> {
  if (await isPaused(approval.origin)) {
    throw new ProviderError({ code: providerErrorCodes.userRejected, message: pausedSiteMessage })
  }

  const hidesReads = !(await hearsReasons(approval))

  // Checked after the last wait, so a page that leaves from here on meets the listener below.
  if (requesterGone.aborted) throw new ProviderError(rejected)

  const slotTaken = slotHolder(approval.origin)

  if (slotTaken) throw new ProviderError(slotTaken)

  const requestId = crypto.randomUUID()
  const outcome = new Promise<Outcome>((settle) => {
    pending.set(requestId, {
      approval,
      windowId: null,
      performing: false,
      windowClosed: false,
      requesterLeft: false,
      hidesReads,
      problem: null,
      problemCode: providerErrorCodes.invalidParams,
      actionProblem: null,
      mayHaveGoneOut: null,
      loads: Promise.resolve(),
      loading: 0,
      viewSequence: 0,
      reviewedServers: null,
      prefetched: null,
      settle,
    })
  })

  requesterGone.addEventListener('abort', () => dropApproval(requestId), { once: true })

  try {
    // It keeps the slot even once the page has left, as a view's reads do.
    if (approval.check) await holdingSlot(approval.origin, approval.check)
  } catch (error) {
    pending.delete(requestId)
    throw error
  }

  if (pending.has(requestId)) {
    const browserWindow = browser.windows
      .getLastFocused({ windowTypes: ['normal'] })
      .catch(() => undefined)
    const lockedSince = watchForLock()
    // Preload only when the vault cleanly reports unlocked; any vault/storage error surfaces
    // inside the approval window so closing it still follows this request's refusal policy.
    const unlocked = await isUnlocked().catch(() => false)

    const entry = pending.get(requestId)

    if (entry) {
      // Overlap chain review with Chrome spawning the popup window and loading its scripts.
      if (unlocked && !lockedSince()) {
        const load = beginViewLoad(requestId, entry)
        load.catch(() => undefined)
        entry.prefetched = { lockedSince, load }
      }

      const windowId = await openWindow(
        requestId,
        approval.origin,
        approval.viewKind,
        approval.viewHint?.(),
        browserWindow,
      )

      if (windowId !== null) {
        const active = pending.get(requestId)

        if (active) active.windowId = windowId
        else await closeWindow(windowId)
      }
    }
  }

  const settled = await outcome

  if ('failure' in settled) throw new ProviderError(settled.failure)

  return settled.result as Result
}

// A refusal the site may hear with its code (reasonsFor). It can come from the view or from
// checking the same request again when the user approves.
export class RequestProblem extends ProviderError {
  constructor(message: string, code: ProviderErrorCode = providerErrorCodes.invalidParams) {
    super({ code, message })
  }
}

// A request's views load one after another, and after an approval running, so the latest, the one
// the window shows after a lock dropped an older one, is also the last to set what approving acts
// on. Its reads keep the slot even once the page leaves, so one that reloads can't stack them. A
// request whose site hears no reasons reads what Saffron holds, and "still reading" would tell the
// site how long that took, so its views wait for the site's earlier ones instead (afterHiddenReads).
// Until the latest loads, the window shows no problem, so a reject meanwhile is the user's. Once an
// approval's broadcast may have gone out, a view loaded again, as after a lock, shows only that: a
// send's would build another transaction, and approving it would pay twice.
function beginViewLoad(
  requestId: string,
  entry: Pending,
  lockedPrefetch?: Promise<LoadedView>,
): Promise<LoadedView> {
  const load = entry.loads.then(async (): Promise<LoadedView> => {
    if (pending.get(requestId) !== entry) throw new Error(endedMessage)

    const { mayHaveGoneOut } = entry

    if (mayHaveGoneOut) throw new RequestProblem(mayHaveGoneOut.message, mayHaveGoneOut.code)

    // A lock during or after prefetch ends that session; once unlocked again, reload fresh.
    // While still locked, preserve only a mid-read lock refusal (-1004) and never a shown view.
    if (lockedPrefetch) {
      const unlocked = await isUnlocked()
      const settled = unlocked ? null : await lockedPrefetch.catch(() => null)

      if (pending.get(requestId) !== entry) throw new Error(endedMessage)
      if (settled?.problemCode === providerErrorCodes.locked) return settled
    }

    const servers = endpointGeneration()
    const view = !entry.hidesReads
      ? await holdingSlot(entry.approval.origin, entry.approval.view)
      : await afterHiddenReads(entry.approval.origin, () => {
          if (pending.get(requestId) !== entry) throw new Error(endedMessage)

          return entry.approval.view()
        })

    // A transaction review relies on the servers that supplied its inputs and inscriptions.
    if (
      view.kind === 'send' ||
      view.kind === 'sign-psbt' ||
      view.kind === 'broadcast' ||
      view.kind === 'miniscript-transaction' ||
      view.kind === 'market-package'
    )
      entry.reviewedServers = servers

    return { view, problemCode: providerErrorCodes.invalidParams }
  })

  entry.loads = load.catch(() => undefined)
  entry.loading += 1

  return load
    .catch((error: unknown): LoadedView => {
      if (!(error instanceof RequestProblem)) throw error

      return {
        view: { kind: 'refused', origin: entry.approval.origin, problem: error.message },
        problemCode: error.code,
      }
    })
    .finally(() => {
      entry.loading -= 1
    })
}

export async function approvalView(requestId: string): Promise<ApprovalView> {
  const entry = requirePending(requestId)
  const sequence = entry.viewSequence + 1
  const prefetched = entry.prefetched

  entry.viewSequence = sequence
  entry.prefetched = null
  entry.problem = null
  entry.actionProblem = null
  entry.problemCode = providerErrorCodes.invalidParams
  entry.loading += 1

  let loaded: LoadedView

  try {
    // Reuse the view started beside openWindow only within the same unlocked session; its problem
    // commits here once the window asks for it, so closing before that stays a user rejection.
    // Otherwise reserve this request's slot in entry.loads synchronously before any await so an
    // older locked-prefetch check can never queue behind and overwrite a newer review's plan.
    const load =
      !entry.mayHaveGoneOut && prefetched !== null && !prefetched.lockedSince()
        ? prefetched.load
        : beginViewLoad(
            requestId,
            entry,
            !entry.mayHaveGoneOut && prefetched !== null ? prefetched.load : undefined,
          )
    loaded = await load
  } finally {
    entry.loading -= 1
  }

  if (entry.loading === 0 && entry.viewSequence === sequence) {
    entry.problem = loaded.view.problem
    entry.problemCode = loaded.problemCode
  }

  return loaded.view
}

// The action runs before the window closes, so a refusal shows where the user approved.
export async function approve(requestId: string, choice: ApprovalChoice): Promise<void> {
  const entry = requirePending(requestId)

  if (entry.performing) throw new Error('Saffron is already working on this request')
  if (entry.loading > 0 || entry.prefetched !== null) {
    throw new Error('Saffron is still loading this request')
  }
  if (entry.problem) throw new Error(entry.problem)

  const { reviewedServers } = entry
  const requireServers = () => {
    if (reviewedServers === null || reviewedServers === endpointGeneration()) return
    if (entry.mayHaveGoneOut) throw new Error(entry.mayHaveGoneOut.message)
    throw staleError('The chain servers changed.', siteWindow)
  }

  requireServers()
  entry.performing = true
  entry.actionProblem = null

  const performing = entry.approval.perform(choice, requireServers)

  entry.loads = performing.catch(() => undefined)

  try {
    const result = await performing

    pending.delete(requestId)
    entry.settle({ result })

    if (!entry.windowClosed) await closeWindow(entry.windowId)
  } catch (error) {
    const unanswered = entry.mayHaveGoneOut

    if (error instanceof RequestProblem && entry.loading === 0) entry.actionProblem = error
    entry.mayHaveGoneOut ??= broadcastUnknownOf(error)

    // With its window or its site gone, nobody can act on the failure here, so the request ends.
    if (entry.windowClosed || entry.requesterLeft) {
      pending.delete(requestId)

      const hearsWhy = await hearsReasons(entry.approval).catch(() => false)

      entry.settle({ failure: entry.mayHaveGoneOut ?? (hearsWhy ? failureOf(error) : rejected) })

      if (!entry.windowClosed) closeWindow(entry.windowId).catch(() => undefined)
    }

    // What was approved is most likely stale because it went out, and asking the site again, as
    // a stale refusal says to, would then pay twice.
    if (unanswered && error instanceof StaleReviewError) throw new Error(unanswered.message)

    throw error
  } finally {
    entry.performing = false
  }
}

export async function rejectApproval(requestId: string, pause = false): Promise<void> {
  const entry = requirePending(requestId)

  if (entry.performing) throw new Error('Saffron is already working on this request')

  // Written before the site hears, or one that asks again at once slips past the pause.
  if (pause) await pauseSite(entry.approval.origin)

  const hearsWhy = await hearsReasons(entry.approval)

  if (pending.get(requestId) !== entry) return

  pending.delete(requestId)
  entry.settle({ failure: refusal(entry, hearsWhy) })
  await closeWindow(entry.windowId)
}

export function approvalWindowClosed(windowId: number): void {
  for (const [requestId, entry] of pending) {
    if (entry.windowId !== windowId) continue

    if (entry.performing) {
      entry.windowClosed = true
      continue
    }

    pending.delete(requestId)
    hearsReasons(entry.approval)
      .catch(() => false)
      .then((hearsWhy) => entry.settle({ failure: refusal(entry, hearsWhy) }))
  }
}

async function openWindow(
  requestId: string,
  origin: string,
  viewKind: ApprovalView['kind'] | undefined,
  viewHint: ApprovalViewHint | undefined,
  focusedWindow: Promise<Browser.windows.Window | undefined>,
): Promise<number | null> {
  const query = new URLSearchParams({
    request: requestId,
    origin,
    ...(viewKind ? { kind: viewKind } : {}),
    ...(viewHint ? { hint: viewHint } : {}),
  })
  const browserWindow = await focusedWindow

  if (!pending.has(requestId)) return null

  const position = besideToolbar(browserWindow)
  const base = {
    url: `${browser.runtime.getURL('/approve.html')}?${query}`,
    type: 'popup' as const,
    width: approvalWindow.width,
    height: approvalWindow.height,
    focused: true,
  }
  const created = await browser.windows
    .create(position ? { ...base, ...position } : base)
    .catch((error: unknown) => {
      if (position && isInvalidBoundsError(error)) {
        if (!pending.has(requestId)) return undefined

        return browser.windows.create(base)
      }

      throw error
    })
    .catch((error: unknown) => {
      pending.delete(requestId)
      throw error
    })

  if (!pending.has(requestId)) {
    if (created?.id !== undefined) await closeWindow(created.id)
    return null
  }
  if (created?.id === undefined) {
    pending.delete(requestId)
    throw new Error('Chrome did not open the approval window')
  }

  return created.id
}

// Chrome rejects bounds that sit mostly off screen (for example when a browser window is dragged
// past an edge), and the service worker can't read window.screen to clamp ahead of time.
function isInvalidBoundsError(error: unknown): boolean {
  return error instanceof Error && /bounds/i.test(error.message)
}

function dropApproval(requestId: string): void {
  const entry = pending.get(requestId)

  if (!entry) return

  if (entry.performing) {
    entry.requesterLeft = true
    return
  }

  pending.delete(requestId)
  entry.settle({ failure: entry.mayHaveGoneOut ?? rejected })
  closeWindow(entry.windowId).catch(() => undefined)
}

// What a site asking now hears, if its one slot is taken.
function slotHolder(origin: string): ProviderFailure | null {
  if ([...pending.values()].some((entry) => entry.approval.origin === origin)) {
    return requestWaiting
  }

  return runningWork.has(origin) ? stillReading : null
}

async function holdingSlot<Result>(origin: string, work: () => Promise<Result>): Promise<Result> {
  runningWork.set(origin, (runningWork.get(origin) ?? 0) + 1)

  try {
    return await work()
  } finally {
    const remaining = (runningWork.get(origin) ?? 1) - 1

    if (remaining === 0) runningWork.delete(origin)
    else runningWork.set(origin, remaining)
  }
}

// One site's hidden views run one after another, those of a request its page left included, so a
// page that reloads can't stack them, and none takes the slot a site can ask about.
function afterHiddenReads<Result>(origin: string, view: () => Promise<Result>): Promise<Result> {
  const reading = (hiddenReads.get(origin) ?? Promise.resolve()).then(view)
  const ended = reading.then(
    () => undefined,
    () => undefined,
  )

  hiddenReads.set(origin, ended)
  ended.then(() => {
    if (hiddenReads.get(origin) === ended) hiddenReads.delete(origin)
  })

  return reading
}

// A request the window showed as impossible tells the site why, not that the user said no, when the
// site may hear it. One whose broadcast may have gone out says so, whoever asked.
function refusal(entry: Pending, hearsWhy: boolean): ProviderFailure {
  if (entry.mayHaveGoneOut) return entry.mayHaveGoneOut
  if (entry.actionProblem && hearsWhy) return failureOf(entry.actionProblem)
  if (!entry.problem || !hearsWhy) return rejected

  return heardFailure(entry.problemCode, entry.problem)
}

async function hearsReasons(approval: Approval<unknown>): Promise<boolean> {
  return approval.reasonsFor === 'any site' || isTrustedPortal(approval.origin)
}

// A site told the user rejected a payment that went out would ask for it again, and the user
// would pay twice, so every site hears that it may have gone out, whatever reasonsFor says. That
// teaches it nothing of the wallet: the user approved what the site asked, as a txid would say,
// and the message is Saffron's own words for where to look.
export function broadcastUnknownOf(error: unknown): ProviderFailure | null {
  if (!(error instanceof UnknownBroadcastError)) return null

  return { code: providerErrorCodes.broadcastUnknown, message: error.message }
}

function requirePending(requestId: string): Pending {
  const entry = pending.get(requestId)

  if (!entry) throw new Error('This request is no longer waiting. Try again from the site.')

  return entry
}

async function closeWindow(windowId: number | null): Promise<void> {
  if (windowId !== null) await browser.windows.remove(windowId)
}
