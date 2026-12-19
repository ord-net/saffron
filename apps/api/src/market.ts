import {
  defaultTimeoutMilliseconds,
  fetchWithoutRedirects,
  isCollectionFloor,
  joinUrl,
  mapWithConcurrency,
  mergeSignals,
  parsedObject,
  readAnswer,
  requestConcurrency,
} from '@saffron/chain'

// The market floors are read from: ord.net's partner API, with a key ord.net issues to Saffron.
export const marketApiUrl = 'https://ord.net/api/v1/partner'
// A round reads one floor for each collection, and ord.net allows a key 6,000 reads a minute, so
// a list this long is priced within a minute's reads however fast they go.
export const maximumPricedCollections = 5_000

// All of a round's floors have this long, which with its list and galleries is under an alarm's
// 15 minutes.
const floorsTimeoutMilliseconds = 5 * 60_000
const maximumMarketAnswerBytes = 64 * 1024
// The market's answers for a collection it has no floor of: a slug it refuses, and one it lacks.
const unknownStatuses = new Set([400, 404])

// What a round read of the market: each floor it was given, in SATS, with null for a collection
// with nothing listed and for one the market doesn't know, and why it read no more.
export type FloorsRead = { floors: Map<string, number | null>; failure: Error | null }

// The floors of the collections, in the order given, a few at a time. None is asked after one
// that failed, so a market that is down costs a round one wait, and what was read is kept, the
// floors asked for alongside the one that failed too.
//
// A market that knows none of those it answered about is refused: were its floors to move to
// another path, every collection would otherwise lose its floor without a word.
export async function floorsOf(
  marketUrl: string,
  apiKey: string,
  slugs: readonly string[],
): Promise<FloorsRead> {
  const deadline = AbortSignal.timeout(floorsTimeoutMilliseconds)
  const read = new Map<string, number | null | undefined>()
  let failure: Error | null = null

  await mapWithConcurrency(slugs, requestConcurrency, async (slug) => {
    if (failure) return

    try {
      read.set(slug, await floorOf(marketUrl, apiKey, slug, deadline))
    } catch (error) {
      failure ??= error as Error
    }
  })

  const answered = [...read]

  if (answered.length > 0 && answered.every(([, floor]) => floor === undefined)) {
    return {
      floors: new Map(),
      failure: failure ?? new Error('The market knows none of the collections'),
    }
  }

  return { floors: new Map(answered.map(([slug, floor]) => [slug, floor ?? null])), failure }
}

// Undefined for a collection the market doesn't know. An error names the path asked, never the
// key.
async function floorOf(
  marketUrl: string,
  apiKey: string,
  slug: string,
  deadline: AbortSignal,
): Promise<number | null | undefined> {
  const path = `collections/${slug}/floor`
  const url = joinUrl(marketUrl, path)
  const response = await fetchWithoutRedirects(url, {
    headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}` },
    signal: mergeSignals(deadline, AbortSignal.timeout(defaultTimeoutMilliseconds)),
  })

  if (unknownStatuses.has(response.status)) {
    await response.body?.cancel()

    return undefined
  }

  if (!response.ok) throw new Error(`The market returned HTTP ${response.status} for ${path}`)

  const answer = parsedObject(await readAnswer(response, url, maximumMarketAnswerBytes))
  const { collectionSlug, floorPriceSats } = answer ?? {}

  if (typeof collectionSlug !== 'string') throw invalidAnswer(path)
  // The market leaves the floor out of its answer for a collection with nothing listed.
  if (floorPriceSats === undefined) return null
  if (floorPriceSats === null || !isCollectionFloor(floorPriceSats)) throw invalidAnswer(path)

  return floorPriceSats
}

function invalidAnswer(path: string): Error {
  return new Error(`The market returned an invalid answer for ${path}`)
}
