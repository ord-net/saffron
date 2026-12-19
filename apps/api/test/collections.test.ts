import { maximumMembersRequestBytes, maximumParentsKept } from '@saffron/chain'
import { afterEach, describe, expect, it } from 'vitest'
import { maximumPricedCollections } from '../src/market'
import { inscriptionId, type RunningApi, startApi, until } from './api'

const parent = inscriptionId(1)
const gallery = inscriptionId(2)
const firstOfTwo = inscriptionId(3)
const secondOfTwo = inscriptionId(4)
const child = inscriptionId(100)
const stranger = inscriptionId(999)
const items = [inscriptionId(20), inscriptionId(21)]
const firstItems = [inscriptionId(30)]
const secondItems = [inscriptionId(40), inscriptionId(41)]

const parents = { name: 'Parents', type: 'parent', ids: [parent], slug: 'parents', x: 'maker' }
const pictures = { name: 'Pictures', type: 'gallery', id: gallery, slug: 'pictures' }
const sets = {
  name: 'Sets',
  type: 'multi_gallery',
  ids: [firstOfTwo, secondOfTwo],
  slug: 'sets',
}

describe('the collections API', () => {
  let api: RunningApi

  afterEach(() => api.close())

  function start(list: unknown[] | string = [parents, pictures, sets]) {
    return startApi({}, ({ list: served, ord }) => {
      served.set(list)
      ord.setGallery(gallery, items)
      ord.setGallery(firstOfTwo, firstItems)
      ord.setGallery(secondOfTwo, secondItems)
    })
  }

  it('answers nothing until it has read the list, its galleries and the market, then both, to any origin', async () => {
    api = await start()

    const early = await api.getCatalog()
    const earlyMembers = await api.postMembers(
      JSON.stringify({ inscriptions: [{ id: child, parents: [parent] }] }),
    )

    expect(early.status).toBe(503)
    expect(await early.json()).toEqual({ error: "The collections aren't read yet." })
    expect(early.headers.get('Access-Control-Allow-Origin')).toBe('*')
    expect(earlyMembers.status).toBe(503)

    const catalog = await api.catalog()
    const answer = await api.getCatalog()

    expect(catalog.collections).toEqual([
      { slug: 'parents', name: 'Parents', floor: null },
      { slug: 'pictures', name: 'Pictures', floor: null },
      { slug: 'sets', name: 'Sets', floor: null },
    ])
    expect(catalog.version).toMatch(/^[0-9a-f]{32}$/)
    expect(Math.abs(catalog.asOf - Date.now() / 1_000)).toBeLessThan(30)
    expect(answer.headers.get('Access-Control-Allow-Origin')).toBe('*')
    expect(answer.headers.get('Cache-Control')).toBe('no-store')
    expect(answer.headers.get('Content-Security-Policy')).toBe(
      "default-src 'none'; frame-ancestors 'none'",
    )
    expect(answer.headers.get('Referrer-Policy')).toBe('no-referrer')
    expect(answer.headers.get('X-Content-Type-Options')).toBe('nosniff')
  })

  it('finds a collection by a parent, by a gallery and by one of several galleries, in the order asked', async () => {
    api = await start()

    const { version } = await api.catalog()
    const answer = await api.members([
      { id: secondItems[1] as string, parents: [] },
      { id: child, parents: [stranger, parent] },
      { id: stranger, parents: [] },
      { id: items[0] as string, parents: [] },
      { id: firstItems[0] as string, parents: [stranger] },
      { id: child, parents: [parent] },
      // A parent itself, a gallery itself and a child with no parent sent are in no collection.
      { id: parent, parents: [] },
      { id: gallery, parents: [] },
      { id: child, parents: [] },
    ])

    expect(answer).toEqual({
      version,
      members: ['sets', 'parents', null, 'pictures', 'sets', 'parents', null, null, null],
    })
  })

  it('gives an inscription several collections claim to a parent, then a gallery, then the first slug', async () => {
    const shared = inscriptionId(50)
    const both = inscriptionId(51)

    api = await startApi({}, ({ list, ord }) => {
      list.set([
        { name: 'Zeta', type: 'parent', ids: [parent], slug: 'zeta-parent' },
        { name: 'Beta', type: 'parent', ids: [parent, inscriptionId(5)], slug: 'beta-parent' },
        { name: 'Alpha', type: 'gallery', id: gallery, slug: 'alpha-gallery' },
        { name: 'Wide', type: 'multi_gallery', ids: [gallery, firstOfTwo], slug: 'a-wide' },
      ])
      ord.setGallery(gallery, [shared, both])
      ord.setGallery(firstOfTwo, [inscriptionId(52)])
    })
    await api.catalog()

    const { members } = await api.members([
      { id: both, parents: [parent] },
      { id: shared, parents: [] },
      { id: inscriptionId(52), parents: [] },
      { id: child, parents: [parent] },
    ])

    expect(members).toEqual(['beta-parent', 'alpha-gallery', 'a-wide', 'beta-parent'])
  })

  it('keeps answering from the list in use while a new one waits for a gallery, then changes version', async () => {
    api = await start([parents, pictures])

    const first = await api.catalog()
    const added = inscriptionId(60)

    api.upstreams.list.set([
      parents,
      pictures,
      { name: 'Late', type: 'gallery', id: added, slug: 'late' },
    ])
    await until(
      'the missing gallery to be asked for twice',
      () => api.upstreams.ord.reads(added) > 1,
    )

    const waiting = await api.catalog((catalog) => catalog.asOf > first.asOf)

    expect(waiting.version).toBe(first.version)
    expect(waiting.collections.map((collection) => collection.slug)).toEqual([
      'parents',
      'pictures',
    ])
    expect((await api.members([{ id: inscriptionId(61), parents: [] }])).members).toEqual([null])

    api.upstreams.ord.setGallery(added, [inscriptionId(61)])

    const applied = await api.catalog((catalog) => catalog.version !== first.version)

    expect(applied.collections.map((collection) => collection.slug)).toEqual([
      'late',
      'parents',
      'pictures',
    ])
    expect(await api.members([{ id: inscriptionId(61), parents: [] }])).toEqual({
      version: applied.version,
      members: ['late'],
    })
  })

  it('keeps its version through new floors, and reads each gallery once', async () => {
    api = await start()

    const first = await api.catalog()

    api.upstreams.market.setFloor('pictures', 7_000)

    const priced = await api.catalog(
      ({ collections }) => collections.find(({ slug }) => slug === 'pictures')?.floor === 7_000,
    )

    expect(priced.version).toBe(first.version)

    // The same galleries in a list that changed are not read again.
    api.upstreams.list.set([{ ...parents, name: 'Parents again' }, pictures, sets])
    await api.catalog((catalog) => catalog.version !== first.version)

    expect([gallery, firstOfTwo, secondOfTwo].map((id) => api.upstreams.ord.reads(id))).toEqual([
      1, 1, 1,
    ])
  })

  it('indexes more galleries than one round reads', async () => {
    const galleries = Array.from({ length: 30 }, (_, index) => inscriptionId(1_000 + index))

    api = await startApi({}, ({ list, ord }) => {
      list.set(
        galleries.map((id, index) => ({
          name: `Gallery ${index}`,
          type: 'gallery',
          id,
          slug: `gallery-${index}`,
        })),
      )

      for (const [index, id] of galleries.entries()) {
        ord.setGallery(id, [inscriptionId(2_000 + index)])
      }
    })

    const catalog = await api.catalog()
    const { members } = await api.members([
      { id: inscriptionId(2_000), parents: [] },
      { id: inscriptionId(2_029), parents: [] },
    ])

    expect(catalog.collections).toHaveLength(30)
    expect(members).toEqual(['gallery-0', 'gallery-29'])
    expect(galleries.map((id) => api.upstreams.ord.reads(id))).toEqual(galleries.map(() => 1))
  })

  it.each([
    ['an unknown kind', [parents, { ...pictures, type: 'trait' }]],
    ['an ID that is none', [parents, { ...pictures, id: 'not an inscription' }]],
    ['a parent collection with no parents', [{ ...parents, ids: [] }, pictures]],
    ['a slug twice', [parents, { ...pictures, slug: parents.slug }]],
    ['a name too long', [parents, { ...pictures, name: 'n'.repeat(129) }]],
    ['a name that reorders text', [parents, { ...pictures, name: 'back‮wards' }]],
    ['what is no list', '{"collections": []}'],
    ['what is not JSON', 'Not found'],
  ])('refuses a list with %s whole, and keeps the one in use', async (_what, bad) => {
    api = await start([parents, pictures])

    const first = await api.catalog()
    const downloads = api.upstreams.list.downloads()

    api.upstreams.list.set(bad)
    await until('the bad list read twice', () => api.upstreams.list.downloads() > downloads + 1)

    const after = await api.catalog((catalog) => catalog.asOf > first.asOf)

    expect(after.version).toBe(first.version)
    expect(after.collections).toEqual(first.collections)
  })

  it("downloads a list that hasn't changed only once", async () => {
    api = await start()

    await api.catalog()
    await until('the list asked for again', () => api.upstreams.list.unchanged() > 1)

    expect(api.upstreams.list.downloads()).toBe(1)
  })

  it('never takes a gallery ord lists no items for as an empty collection', async () => {
    const empty = inscriptionId(70)

    api = await start([parents, pictures])

    const first = await api.catalog()

    api.upstreams.ord.setGallery(empty, [])
    api.upstreams.list.set([
      parents,
      pictures,
      { name: 'Empty', type: 'gallery', id: empty, slug: 'empty' },
    ])
    await until('the empty gallery asked for twice', () => api.upstreams.ord.reads(empty) > 1)

    expect((await api.catalog((catalog) => catalog.asOf > first.asOf)).version).toBe(first.version)
  })

  it("refuses a gallery that lists something that isn't an inscription", async () => {
    const odd = inscriptionId(71)

    api = await start([parents, pictures])

    const first = await api.catalog()

    api.upstreams.ord.setGallery(odd, [inscriptionId(72), 'not an inscription'])
    api.upstreams.list.set([
      parents,
      pictures,
      { name: 'Odd', type: 'gallery', id: odd, slug: 'odd' },
    ])
    await until('the odd gallery asked for twice', () => api.upstreams.ord.reads(odd) > 1)

    expect((await api.catalog((catalog) => catalog.asOf > first.asOf)).version).toBe(first.version)
  })

  // An emptied list would drop every collection without a word, as a list read in part would.
  it('keeps the list in use when the list is served empty', async () => {
    api = await start([parents])

    const first = await api.catalog()

    api.upstreams.list.set([])
    await until('the empty list read', () => api.upstreams.list.downloads() > 1)

    const after = await api.catalog((catalog) => catalog.asOf > first.asOf)

    expect(after.version).toBe(first.version)
    expect(after.collections).toEqual(first.collections)
  })

  // A round reads a floor for each collection, in the reads the market allows a minute.
  it('keeps the list in use, and its floors fresh, when a new one has more collections than a round can price', async () => {
    api = await start([parents])

    const first = await api.catalog()

    api.upstreams.list.set(
      Array.from({ length: maximumPricedCollections + 1 }, (_, index) => ({
        name: `Collection ${index}`,
        type: 'parent',
        ids: [inscriptionId(10_000 + index)],
        slug: `collection-${index}`,
      })),
    )
    await until('the long list read', () => api.upstreams.list.downloads() > 1)

    const after = await api.catalog((catalog) => catalog.asOf > first.asOf)

    expect(after.version).toBe(first.version)
    expect(after.collections).toEqual(first.collections)
  })

  it('answers a request it cannot read with what to send, and never with what was sent', async () => {
    api = await start()
    await api.catalog()

    const secret = `${'ab'.repeat(32)}i7`
    const unreadable = [
      'not json',
      JSON.stringify({ inscriptions: [] }),
      JSON.stringify({ inscriptions: [{ id: secret }] }),
      JSON.stringify({ inscriptions: [{ id: `${secret} `, parents: [] }] }),
      JSON.stringify({
        inscriptions: [
          {
            id: secret,
            parents: Array.from({ length: maximumParentsKept + 1 }, () => parent),
          },
        ],
      }),
      JSON.stringify({
        inscriptions: Array.from({ length: 101 }, () => ({ id: secret, parents: [] })),
      }),
    ]

    for (const body of unreadable) {
      const answer = await api.postMembers(body)
      const text = await answer.text()

      expect(answer.status).toBe(400)
      expect(answer.headers.get('Access-Control-Allow-Origin')).toBe('*')
      expect(JSON.parse(text)).toEqual({
        error: 'Ask about 1 to 100 inscriptions, each with its parents.',
      })
      expect(text).not.toContain('ab'.repeat(32))
    }

    const tooLarge = await api.postMembers(' '.repeat(maximumMembersRequestBytes + 1))

    expect(tooLarge.status).toBe(413)
  })

  it('answers only its own paths and network', async () => {
    api = await start()
    await api.catalog()

    const answers = await Promise.all([
      fetch(`${api.origin}/`),
      fetch(`${api.origin}/collections/mainnet`),
      fetch(`${api.origin}/collections/regtest/floors`),
      fetch(`${api.origin}/collections/regtest`, { method: 'POST', body: '{}' }),
      fetch(`${api.origin}/collections/regtest/members`),
      fetch(`${api.origin}/collections/regtest`, { method: 'DELETE' }),
    ])
    const preflight = await fetch(`${api.origin}/collections/regtest/members`, {
      method: 'OPTIONS',
    })

    expect(answers.map((answer) => answer.status)).toEqual([404, 404, 404, 404, 404, 404])

    for (const answer of [...answers, preflight]) {
      expect(answer.headers.get('Access-Control-Allow-Origin')).toBe('*')
      expect(answer.headers.get('Cache-Control')).toBe('no-store')
    }

    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe('*')
    expect(preflight.headers.get('Access-Control-Allow-Methods')).toBe('GET, POST')
  })

  it('answers a full request, of 100 inscriptions with 8 parents each', async () => {
    api = await start()
    await api.catalog()

    const lookups = Array.from({ length: 100 }, (_, index) => ({
      id: inscriptionId(5_000 + index),
      parents: Array.from({ length: maximumParentsKept }, (_, position) =>
        index === 99 && position === 7 ? parent : inscriptionId(6_000 + index * 10 + position),
      ),
    }))
    const { members } = await api.members(lookups)

    expect(members).toEqual([...Array.from({ length: 99 }, () => null), 'parents'])
  })

  it('logs nothing a wallet sent, and not the key', async () => {
    api = await start()
    await api.catalog()
    await api.members([{ id: child, parents: [parent] }])
    await api.postMembers(JSON.stringify({ inscriptions: [{ id: `${child}x`, parents: [] }] }))

    const logs = JSON.stringify(api.server.getLogs())

    expect(logs).not.toContain(child)
    expect(logs).not.toContain(api.upstreams.apiKey)
  })
})
