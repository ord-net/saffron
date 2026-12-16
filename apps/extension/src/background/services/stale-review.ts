// Where a plan waits to be confirmed: how a stale one ends there, and what the user does next,
// which its message ends with.
export type ReviewPlace = { drop: () => Promise<void>; again: string }

// What was reviewed is no longer what would be signed. Its message says what to do next, to
// review it again or to ask the site again, which would pay twice if a broadcast of the same
// review went out unanswered: refusePlan for the popup and approve for a site's window say
// that then. So every refusal that confirming or an approval's action throws, and that ends that
// way, is one of these.
export class StaleReviewError extends Error {}

export function staleError(problem: string, place: ReviewPlace): StaleReviewError {
  return new StaleReviewError(`${problem} ${place.again}`)
}
