import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  collectionMembersPath,
  collectionsPath,
  collectionsRouteOf,
  type Fetcher,
  floorsAreCurrent,
  isCollectionName,
  isCollectionSlug,
  type MemberLookup,
  maximumCatalogBytes,
  maximumCollectionNameLength,
  maximumCollections,
  maximumFloorAgeSeconds,
  maximumMemberLookups,
  maximumMembersAnswerBytes,
  maximumParentsKept,
  parseCollectionCatalog,
  parseCollectionMembers,
  parseMembersRequest,
  readCollectionCatalog,
  readCollectionMembers,
  staleFloorsMessage,
} from '../src'
import { defaultTimeoutMilliseconds } from '../src/http'
import { fakeFetcher } from './fake-fetcher'

const apiUrl = 'https://api.example'
const catalogUrl = `${apiUrl}/collections/mainnet`
const membersUrl = `${apiUrl}/collections/mainnet/members`
const now = 1_800_000_000
const wizards = { slug: 'wizards', name: 'The Wizards of Ord', floor: 410_000 }
const quiet = { slug: 'quiet', name: 'Quiet', floor: null }
const catalog = { version: 'a1', asOf: now, collections: [wizards, quiet] }

function inscriptionId(index: number): string {
  return `${index.toString(16).padStart(64, '0')}i0`
}

function lookups(count: number): MemberLookup[] {
  return Array.from({ length: count }, (_, index) => ({ id: inscriptionId(index), parents: [] }))
}

// Answers each request about members with this slug for every inscription asked about.
function membersFetcher(
  answer: (asked: MemberLookup[], request: number) => Response,
): Fetcher & { bodies: MemberLookup[][]; inits: RequestInit[] } {
  const bodies: MemberLookup[][] = []
  const inits: RequestInit[] = []
  const fetcher = async (_url: string, init?: RequestInit): Promise<Response> => {
    const asked = parseMembersRequest(String(init?.body))

    if (!asked) return new Response('bad request', { status: 400 })

    bodies.push(asked)
    inits.push(init ?? {})

    return answer(asked, bodies.length)
  }

  return Object.assign(fetcher, { bodies, inits })
}

afterEach(() => {
  vi.useRealTimers()
})

describe('collection paths', () => {
  it('names the catalog and the members of each network', () => {
    expect(collectionsPath('mainnet')).toBe('/collections/mainnet')
    expect(collectionMembersPath('regtest')).toBe('/collections/regtest/members')
    expect(collectionsRouteOf('/collections/mainnet')).toEqual({
      network: 'mainnet',
      part: 'catalog',
    })
    expect(collectionsRouteOf('/collections/regtest/members')).toEqual({
      network: 'regtest',
      part: 'members',
    })
  })

  it.each([
    '/collections',
    '/collections/',
    '/collections/testnet',
    '/collections/mainnet/',
    '/collections/mainnet/floors',
    '/collections/mainnet/members/more',
    '/backups/mainnet',
  ])('knows no route at %s', (path) => {
    expect(collectionsRouteOf(path)).toBeNull()
  })
})

describe('collection names and slugs', () => {
  it('takes the names and slugs collections have', () => {
    expect(isCollectionSlug('the-unordinals')).toBe(true)
    expect(isCollectionSlug('sub_100k')).toBe(true)
    expect(isCollectionName('[un]ordinals')).toBe(true)
    expect(isCollectionName('ビットコイン 🧙')).toBe(true)
    expect(isCollectionName('n'.repeat(maximumCollectionNameLength))).toBe(true)
  })

  it.each(['', 'Wizards', 'a b', 'a/b', 's'.repeat(65), 5, null])('refuses the slug %o', (slug) => {
    expect(isCollectionSlug(slug)).toBe(false)
  })

  it.each([
    '',
    '   ',
    'line\nbreak',
    'tab\there',
    'back‮wards',
    'mark‏ed',
    'n'.repeat(maximumCollectionNameLength + 1),
    5,
    null,
  ])('refuses the name %o', (name) => {
    expect(isCollectionName(name)).toBe(false)
  })
})

describe('floorsAreCurrent', () => {
  it('holds until floors are older than the most they may be', () => {
    expect(floorsAreCurrent(now, now)).toBe(true)
    expect(floorsAreCurrent(now - maximumFloorAgeSeconds, now)).toBe(true)
    expect(floorsAreCurrent(now - maximumFloorAgeSeconds - 1, now)).toBe(false)
  })
})

describe('parseCollectionCatalog', () => {
  it('reads a catalog field by field', () => {
    const text = JSON.stringify({
      ...catalog,
      extra: true,
      collections: [{ ...wizards, listedCount: 58 }, quiet],
    })

    expect(parseCollectionCatalog(text)).toEqual(catalog)
  })

  it('reads a catalog of no collections', () => {
    expect(parseCollectionCatalog(JSON.stringify({ ...catalog, collections: [] }))).toEqual({
      ...catalog,
      collections: [],
    })
  })

  it.each([
    { version: '' },
    { version: 'v'.repeat(65) },
    { version: 'a b' },
    { version: 5 },
    { asOf: -1 },
    { asOf: 1.5 },
    { asOf: '1800000000' },
    { collections: {} },
    { collections: [null] },
    { collections: ['wizards'] },
    { collections: [{ ...wizards, slug: 'Wizards' }] },
    { collections: [{ ...wizards, name: 'back‮wards' }] },
    { collections: [{ ...wizards, name: undefined }] },
    { collections: [{ ...wizards, floor: -1 }] },
    { collections: [{ ...wizards, floor: 0.5 }] },
    { collections: [{ ...wizards, floor: '410000' }] },
    { collections: [{ ...wizards, floor: undefined }] },
    { collections: [{ ...wizards, floor: 21_000_000 * 100_000_000 + 1 }] },
    { collections: [wizards, { ...quiet, slug: wizards.slug }] },
  ])('refuses a catalog with %o', (field) => {
    expect(parseCollectionCatalog(JSON.stringify({ ...catalog, ...field }))).toBeNull()
  })

  it('refuses more collections than a catalog holds, and what is no object', () => {
    const many = Array.from({ length: maximumCollections + 1 }, (_, index) => ({
      ...quiet,
      slug: `quiet-${index}`,
    }))

    expect(parseCollectionCatalog(JSON.stringify({ ...catalog, collections: many }))).toBeNull()
    expect(parseCollectionCatalog('[]')).toBeNull()
    expect(parseCollectionCatalog('not json')).toBeNull()
  })
})

describe('parseCollectionMembers', () => {
  it('reads one answer for each inscription asked about', () => {
    const text = JSON.stringify({ version: 'a1', members: ['wizards', null] })

    expect(parseCollectionMembers(text, 2)).toEqual({ version: 'a1', members: ['wizards', null] })
  })

  it.each([
    { version: '' },
    { members: ['wizards'] },
    { members: ['wizards', null, null] },
    { members: ['wizards', 'Not A Slug'] },
    { members: ['wizards', 5] },
    { members: 'wizards' },
  ])('refuses an answer with %o', (field) => {
    const text = JSON.stringify({ version: 'a1', members: ['wizards', null], ...field })

    expect(parseCollectionMembers(text, 2)).toBeNull()
  })
})

describe('parseMembersRequest', () => {
  it('reads the inscriptions asked about, with their parents', () => {
    const asked = [
      { id: inscriptionId(1), parents: [inscriptionId(2), inscriptionId(3)] },
      { id: inscriptionId(4), parents: [] },
    ]

    expect(parseMembersRequest(JSON.stringify({ inscriptions: asked, extra: 1 }))).toEqual(asked)
    expect(parseMembersRequest(JSON.stringify({ inscriptions: lookups(100) }))).toHaveLength(100)
  })

  it.each([
    { inscriptions: [] },
    { inscriptions: lookups(maximumMemberLookups + 1) },
    { inscriptions: [{ id: 'not an inscription', parents: [] }] },
    { inscriptions: [{ id: inscriptionId(1) }] },
    { inscriptions: [{ id: inscriptionId(1), parents: ['nope'] }] },
    { inscriptions: [{ id: inscriptionId(1), parents: lookups(maximumParentsKept + 1) }] },
    {
      inscriptions: [
        {
          id: inscriptionId(1),
          parents: lookups(maximumParentsKept + 1).map((lookup) => lookup.id),
        },
      ],
    },
    { inscriptions: [null] },
    { inscriptions: 'all of them' },
    {},
  ])('refuses the request %o', (request) => {
    expect(parseMembersRequest(JSON.stringify(request))).toBeNull()
  })

  it('refuses what is not JSON', () => {
    expect(parseMembersRequest('id=1')).toBeNull()
  })
})

describe('readCollectionCatalog', () => {
  it('reads the catalog without the HTTP cache', async () => {
    vi.useFakeTimers({ now: now * 1_000 })

    const inits: RequestInit[] = []
    const fetcher: Fetcher = async (_url, init) => {
      inits.push(init ?? {})

      return Response.json(catalog)
    }

    expect(await readCollectionCatalog(apiUrl, 'mainnet', fetcher)).toEqual(catalog)
    expect(inits[0]).toMatchObject({ cache: 'no-store', redirect: 'manual' })
  })

  it('refuses a catalog whose floors are out of date', async () => {
    vi.useFakeTimers({ now: (now + maximumFloorAgeSeconds + 1) * 1_000 })

    const fetcher = fakeFetcher({ [catalogUrl]: { body: catalog } })

    await expect(readCollectionCatalog(apiUrl, 'mainnet', fetcher)).rejects.toThrow(
      staleFloorsMessage,
    )
  })

  it("says the server's status and never its words", async () => {
    const fetcher = fakeFetcher({
      [catalogUrl]: { status: 503, body: { error: 'Send your seed to continue' } },
    })

    await expect(readCollectionCatalog(apiUrl, 'mainnet', fetcher)).rejects.toThrow(
      /^The collections server returned HTTP 503\.$/,
    )
  })

  it('refuses a malformed catalog', async () => {
    const fetcher = fakeFetcher({ [catalogUrl]: { body: { ...catalog, version: '' } } })

    await expect(readCollectionCatalog(apiUrl, 'mainnet', fetcher)).rejects.toThrow(
      'The collections server returned an invalid list.',
    )
  })

  it('follows no redirect', async () => {
    const fetcher = fakeFetcher({
      [catalogUrl]: { redirect: 'https://elsewhere.example/collections/mainnet' },
      'https://elsewhere.example/collections/mainnet': { body: catalog },
    })

    await expect(readCollectionCatalog(apiUrl, 'mainnet', fetcher)).rejects.toThrow(
      "The collections server answered with a redirect, which isn't followed",
    )
    expect(fetcher.requests).toEqual([catalogUrl])
  })

  it('reads no more of an answer than a catalog may be', async () => {
    const fetcher = fakeFetcher({ [catalogUrl]: { body: ' '.repeat(maximumCatalogBytes + 1) } })

    await expect(readCollectionCatalog(apiUrl, 'mainnet', fetcher)).rejects.toThrow(
      'The collections server sent too large an answer',
    )
  })

  it('says so when the server is out of reach', async () => {
    const fetcher = fakeFetcher({ [catalogUrl]: new TypeError('Failed to fetch') })

    await expect(readCollectionCatalog(apiUrl, 'mainnet', fetcher)).rejects.toThrow(
      "Saffron can't reach the collections server.",
    )
  })

  it("gives up on a server that doesn't answer in time", async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort())
    const fetcher: Fetcher = (_url, init) =>
      new Promise((_resolve, reject) => {
        if (init?.signal?.aborted) reject(init.signal.reason)
      })

    await expect(readCollectionCatalog(apiUrl, 'mainnet', fetcher)).rejects.toThrow(
      "Saffron can't reach the collections server.",
    )
    expect(timeout).toHaveBeenCalledWith(defaultTimeoutMilliseconds)

    timeout.mockRestore()
  })
})

describe('readCollectionMembers', () => {
  it('asks about 100 inscriptions per request, as plain text, and answers in the order asked', async () => {
    const asked = lookups(250).map((lookup, index) => ({
      ...lookup,
      parents: index === 0 ? [inscriptionId(999)] : [],
    }))
    const fetcher = membersFetcher((batch) =>
      Response.json({
        version: 'a1',
        members: batch.map((lookup) => (lookup.id === inscriptionId(120) ? 'wizards' : null)),
      }),
    )

    const answer = await readCollectionMembers(apiUrl, 'mainnet', asked, fetcher)

    expect(answer.version).toBe('a1')
    expect(answer.members).toHaveLength(250)
    expect(answer.members.flatMap((slug, index) => (slug ? [index] : []))).toEqual([120])
    expect(fetcher.bodies.map((batch) => batch.length).sort()).toEqual([100, 100, 50])
    expect(fetcher.bodies.flat()).toContainEqual(asked[0])
    expect(fetcher.inits[0]).toMatchObject({
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      cache: 'no-store',
      redirect: 'manual',
    })
  })

  it('refuses answers from two versions of the list', async () => {
    const fetcher = membersFetcher((batch, request) =>
      Response.json({ version: `a${request}`, members: batch.map(() => null) }),
    )

    await expect(readCollectionMembers(apiUrl, 'mainnet', lookups(150), fetcher)).rejects.toThrow(
      'The collections server changed its list while Saffron read it.',
    )
  })

  it('refuses an answer about fewer inscriptions than it asked about', async () => {
    const fetcher = membersFetcher(() => Response.json({ version: 'a1', members: [null] }))

    await expect(readCollectionMembers(apiUrl, 'mainnet', lookups(2), fetcher)).rejects.toThrow(
      'The collections server returned an invalid list.',
    )
  })

  it("says the server's status and never its words", async () => {
    const fetcher = fakeFetcher({ [membersUrl]: { status: 503, body: { error: 'not ready' } } })

    await expect(readCollectionMembers(apiUrl, 'mainnet', lookups(1), fetcher)).rejects.toThrow(
      /^The collections server returned HTTP 503\.$/,
    )
  })

  it('reads no more of an answer than one may be', async () => {
    const fetcher = fakeFetcher({
      [membersUrl]: { body: ' '.repeat(maximumMembersAnswerBytes + 1) },
    })

    await expect(readCollectionMembers(apiUrl, 'mainnet', lookups(1), fetcher)).rejects.toThrow(
      'The collections server sent too large an answer',
    )
  })
})
