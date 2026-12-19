import { isCount } from '@saffron/core'
import { chunksOf, mapWithConcurrency, requestConcurrency } from './concurrency'
import { type BuildNetwork, buildNetworks } from './default-endpoints'
import { defaultFetcher, type Fetcher, joinUrl, parsedObject, serverAnswer } from './http'
import { isInscriptionId, maximumParentsKept } from './ord'

// Saffron's collections API (`apps/api`): the curated collections, each with its floor price, and
// the collection an inscription belongs to.
// The API owns the rule that decides membership. A wallet sends each inscription's ID with the
// parents its own ord server lists for it. Nothing the API answers can be checked against the chain,
// so it only ever labels and values what the wallet already shows.

// `floor` is in SATS, null while nothing is listed.
export type CollectionSummary = {
  slug: string
  name: string
  floor: number | null
}

// `asOf` is when the API read the floor it has kept longest, in Unix seconds, so every floor is at
// least that fresh. `version` changes whenever its answer about any inscription's collection could.
export type CollectionCatalog = {
  version: string
  asOf: number
  collections: CollectionSummary[]
}

export type MemberLookup = { id: string; parents: string[] }

// For each inscription asked about, in the order asked, its collection's slug, or null for none.
export type CollectionMembers = { version: string; members: (string | null)[] }

export type CollectionsRoute = { network: BuildNetwork; part: 'catalog' | 'members' }

export const collectionsPrefix = '/collections/'
export const maximumMemberLookups = 100
export const maximumCollections = 10_000
export const maximumCollectionNameLength = 128
// The most of each answer and request that is read. A catalog of a thousand collections is about
// 100 KB, a full request about 70 KB and its answer under 10 KB.
export const maximumCatalogBytes = 4 * 1024 * 1024
export const maximumMembersRequestBytes = 128 * 1024
export const maximumMembersAnswerBytes = 64 * 1024
// Floors the API read longer ago than this aren't shown as a value.
export const maximumFloorAgeSeconds = 3_600
export const staleFloorsMessage = "The collections server's floor prices are out of date."

const slugPattern = /^[a-z0-9_-]{1,64}$/
const versionPattern = /^[\w-]{1,64}$/
// A name is drawn beside the user's inscriptions, so it holds no control character and none that
// shows the text around it in another order.
const unshownCharacters = /[\p{Cc}\p{Bidi_Control}]/u
// No floor is more than every bitcoin there will be.
const maximumFloor = 21_000_000 * 100_000_000

const server = {
  name: 'The collections server',
  unreachableMessage: "Saffron can't reach the collections server.",
}
export const invalidListMessage = 'The collections server returned an invalid list.'
export const changedListMessage = 'The collections server changed its list while Saffron read it.'

export function collectionsPath(network: BuildNetwork): string {
  return `${collectionsPrefix}${network}`
}

export function collectionMembersPath(network: BuildNetwork): string {
  return `${collectionsPath(network)}/members`
}

export function collectionsRouteOf(path: string): CollectionsRoute | null {
  if (!path.startsWith(collectionsPrefix)) return null

  const [name, part, ...rest] = path.slice(collectionsPrefix.length).split('/')
  const network = buildNetworks.find((known) => known === name)

  if (!network || rest.length > 0) return null
  if (part === undefined) return { network, part: 'catalog' }

  return part === 'members' ? { network, part } : null
}

export function isCollectionSlug(value: unknown): value is string {
  return typeof value === 'string' && slugPattern.test(value)
}

export function isCollectionName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= maximumCollectionNameLength &&
    value.trim().length > 0 &&
    !unshownCharacters.test(value)
  )
}

export function floorsAreCurrent(asOf: number, nowSeconds: number): boolean {
  return nowSeconds - asOf <= maximumFloorAgeSeconds
}

// A catalog, when every collection in it is well formed and no slug comes twice.
export function parseCollectionCatalog(text: string): CollectionCatalog | null {
  const { version, asOf, collections } = parsedObject(text) ?? {}

  if (!isVersion(version) || !isCount(asOf)) return null
  if (!Array.isArray(collections) || collections.length > maximumCollections) return null

  const summaries = collections.flatMap((collection) => summaryOf(collection) ?? [])
  const slugs = new Set(summaries.map((summary) => summary.slug))

  if (summaries.length !== collections.length || slugs.size !== summaries.length) return null

  return { version, asOf, collections: summaries }
}

// An answer about members, when it answers as many inscriptions as were asked about.
export function parseCollectionMembers(text: string, asked: number): CollectionMembers | null {
  const { version, members } = parsedObject(text) ?? {}

  if (!isVersion(version)) return null
  if (!Array.isArray(members) || members.length !== asked) return null
  if (!members.every((member) => member === null || isCollectionSlug(member))) return null

  return { version, members }
}

// What a wallet asks about, when it asks about 1 to 100 inscriptions with no more parents each than
// a wallet keeps.
export function parseMembersRequest(text: string): MemberLookup[] | null {
  const { inscriptions } = parsedObject(text) ?? {}

  if (!Array.isArray(inscriptions)) return null
  if (inscriptions.length === 0 || inscriptions.length > maximumMemberLookups) return null

  const lookups = inscriptions.flatMap((inscription) => lookupOf(inscription) ?? [])

  return lookups.length === inscriptions.length ? lookups : null
}

// The catalog, as long as its floors are current. The API's own words never reach the screen.
export async function readCollectionCatalog(
  apiUrl: string,
  network: BuildNetwork,
  fetcher: Fetcher = defaultFetcher,
): Promise<CollectionCatalog> {
  const url = joinUrl(apiUrl, collectionsPath(network))
  const answer = await serverAnswer(fetcher, url, {}, maximumCatalogBytes, server)

  if (!answer.ok) throw new Error(refusalMessage(answer.status))

  const catalog = parseCollectionCatalog(answer.body)

  if (!catalog) throw new Error(invalidListMessage)
  if (!floorsAreCurrent(catalog.asOf, Date.now() / 1_000)) throw new Error(staleFloorsMessage)

  return catalog
}

// The collection of each of these inscriptions, of which there is at least one: 100 per request,
// 6 requests at a time. The requests must all answer from one version of the list.
export async function readCollectionMembers(
  apiUrl: string,
  network: BuildNetwork,
  lookups: readonly MemberLookup[],
  fetcher: Fetcher = defaultFetcher,
): Promise<CollectionMembers> {
  const url = joinUrl(apiUrl, collectionMembersPath(network))
  const answers = await mapWithConcurrency(
    chunksOf(lookups, maximumMemberLookups),
    requestConcurrency,
    (asked, signal) => membersOf(fetcher, url, asked, signal),
  )
  const [first] = answers

  if (!first) throw new Error('No inscription to look up')
  if (answers.some((answer) => answer.version !== first.version)) {
    throw new Error(changedListMessage)
  }

  return { version: first.version, members: answers.flatMap((answer) => answer.members) }
}

// Sent as plain text, which a browser posts to another origin without asking first.
async function membersOf(
  fetcher: Fetcher,
  url: string,
  asked: readonly MemberLookup[],
  signal?: AbortSignal,
): Promise<CollectionMembers> {
  const answer = await serverAnswer(
    fetcher,
    url,
    {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ inscriptions: asked }),
      ...(signal ? { signal } : {}),
    },
    maximumMembersAnswerBytes,
    server,
  )

  if (!answer.ok) throw new Error(refusalMessage(answer.status))

  const members = parseCollectionMembers(answer.body, asked.length)

  if (!members) throw new Error(invalidListMessage)

  return members
}

function refusalMessage(status: number): string {
  return `The collections server returned HTTP ${status}.`
}

// A floor in SATS, or null for a collection with nothing listed.
export function isCollectionFloor(value: unknown): value is number | null {
  return value === null || (isCount(value) && value <= maximumFloor)
}

function isVersion(value: unknown): value is string {
  return typeof value === 'string' && versionPattern.test(value)
}

function summaryOf(value: unknown): CollectionSummary | null {
  if (typeof value !== 'object' || value === null) return null

  const { slug, name, floor } = value as Record<string, unknown>

  if (!isCollectionSlug(slug) || !isCollectionName(name) || !isCollectionFloor(floor)) return null

  return { slug, name, floor }
}

function lookupOf(value: unknown): MemberLookup | null {
  if (typeof value !== 'object' || value === null) return null

  const { id, parents } = value as Record<string, unknown>

  if (!isInscriptionId(id) || !Array.isArray(parents)) return null
  if (parents.length > maximumParentsKept || !parents.every(isInscriptionId)) return null

  return { id, parents }
}
