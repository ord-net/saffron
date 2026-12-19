import { type CollectionCatalog, requestConcurrency } from '@saffron/chain'
import { afterEach, describe, expect, it } from 'vitest'
import { inscriptionId, type RunningApi, startApi, until } from './api'

function parentCollection(slug: string, index: number) {
  return { name: slug, type: 'parent', ids: [inscriptionId(index)], slug }
}

function summaryOf(catalog: CollectionCatalog, slug: string) {
  return catalog.collections.find((collection) => collection.slug === slug)
}

describe('floors', () => {
  let api: RunningApi

  afterEach(() => api.close())

  it('reads each floor from the market with its key, and none for a collection with nothing listed, one the market lacks or one whose slug it refuses', async () => {
    api = await startApi({}, ({ list, market }) => {
      list.set(
        ['busy', 'quiet', 'new', 'odd'].map((slug, index) => parentCollection(slug, index + 1)),
      )
      market.setFloor('busy', 410_000)
      market.forget('new')
      market.forget('odd', 'invalid')
    })

    const catalog = await api.catalog()

    expect(catalog.collections).toEqual([
      { slug: 'busy', name: 'busy', floor: 410_000 },
      { slug: 'new', name: 'new', floor: null },
      { slug: 'odd', name: 'odd', floor: null },
      { slug: 'quiet', name: 'quiet', floor: null },
    ])
    expect(api.upstreams.market.refusals()).toBe(0)
  })

  it('reads the floors a few at a time', async () => {
    const slugs = Array.from({ length: 250 }, (_, index) => `collection-${index}`)

    api = await startApi({}, ({ list, market }) => {
      list.set(slugs.map((slug, index) => parentCollection(slug, index + 1)))

      for (const slug of slugs.slice(1)) market.setFloor(slug, 1_000)
    })

    const catalog = await api.catalog()
    const { market } = api.upstreams

    expect(summaryOf(catalog, 'collection-0')).toMatchObject({ floor: null })
    expect(catalog.collections.filter((collection) => collection.floor === 1_000)).toHaveLength(249)
    expect(market.mostReadsAtOnce()).toBeGreaterThan(1)
    expect(market.mostReadsAtOnce()).toBeLessThanOrEqual(requestConcurrency)
  })

  // Were the market to move its floors, every collection would lose its floor without a word.
  it('answers nothing while the market knows none of the collections', async () => {
    api = await startApi({}, ({ list, market }) => {
      list.set([parentCollection('busy', 1), parentCollection('quiet', 2)])
      market.forget('busy')
      market.forget('quiet')
    })

    await api.getCatalog()
    await until('the market asked', () =>
      JSON.stringify(api.server.getLogs()).includes('The market knows none of the collections'),
    )

    expect((await api.getCatalog()).status).toBe(503)
  })

  it('refuses an answer it cannot read, and keeps that floor as it read it before, as of then', async () => {
    api = await startApi({}, ({ list, market }) => {
      list.set([parentCollection('quiet', 1)])
      market.setFloor('quiet', 2_000)
    })

    const first = await api.catalog()
    const { market } = api.upstreams
    const unreadable = [
      ...[21_000_000 * 100_000_000 + 1, -1, 1.5, '3000', null].map((floor) => ({
        collectionSlug: 'quiet',
        floorPriceSats: floor,
      })),
      { floorPriceSats: 3_000 },
      { collectionSlug: 7, floorPriceSats: 3_000 },
      ['quiet', 3_000],
      'quiet',
    ]

    for (const answer of unreadable) {
      const reads = market.reads()

      market.setAnswer('quiet', answer)
      await until('two more rounds', () => market.reads() >= reads + 2)

      expect(await (await api.getCatalog()).json()).toEqual(first)
    }

    expect(JSON.stringify(api.server.getLogs())).toContain(
      'The market returned an invalid answer for collections/quiet/floor',
    )
  })

  // A round is a request for each collection, so one that fails now and then fails most rounds.
  it('keeps the floors a failed round read, and reads first the ones it has waited longest for', async () => {
    const slugs = Array.from({ length: 40 }, (_, index) => `collection-${index}`)

    api = await startApi({}, ({ list, market }) => {
      list.set(slugs.map((slug, index) => parentCollection(slug, index + 1)))

      for (const slug of slugs) market.setFloor(slug, 1_000)

      market.failEvery(30)
    })

    const first = await api.catalog()

    for (const slug of slugs) api.upstreams.market.setFloor(slug, 2_000)

    const later = await api.catalog((read) =>
      read.collections.every((collection) => collection.floor === 2_000),
    )

    expect(first.collections.map((collection) => collection.floor)).toEqual(slugs.map(() => 1_000))
    expect(later.asOf).toBeGreaterThan(first.asOf)
    expect(JSON.stringify(api.server.getLogs())).toContain('The market returned HTTP 500')
  })

  it('answers nothing while the market refuses its key, and asks a few times a round', async () => {
    // A round every 10 seconds, so what is counted here is one round's.
    api = await startApi(
      { vars: { MARKET_API_KEY: 'not the key', REFRESH_SECONDS: 10 } },
      ({ list }) => {
        list.set(Array.from({ length: 40 }, (_, index) => parentCollection(`busy-${index}`, index)))
      },
    )

    const { market } = api.upstreams

    await api.getCatalog()
    await until('the round logged', () =>
      JSON.stringify(api.server.getLogs()).includes('The market returned HTTP 401'),
    )

    const logs = JSON.stringify(api.server.getLogs())

    expect((await api.getCatalog()).status).toBe(503)
    expect(market.refusals()).toBeLessThanOrEqual(requestConcurrency)
    expect(market.reads()).toBe(0)
    expect(logs).toContain('The market returned HTTP 401 for collections/busy-')
    expect(logs).not.toContain('not the key')
  })

  it('keeps serving what it last read, as of then, while the market is down', async () => {
    api = await startApi({}, ({ list, market }) => {
      list.set([parentCollection('busy', 1)])
      market.setFloor('busy', 1_000)
    })
    await api.catalog()

    const { market } = api.upstreams

    market.setDown(true)
    await new Promise((resolved) => setTimeout(resolved, 1_500))

    const down = await api.catalog()

    market.setFloor('busy', 2_000)
    await new Promise((resolved) => setTimeout(resolved, 2_500))

    const stillDown = await api.catalog()

    market.setDown(false)

    const back = await api.catalog((read) => summaryOf(read, 'busy')?.floor === 2_000)

    expect(stillDown).toEqual(down)
    expect(summaryOf(stillDown, 'busy')).toMatchObject({ floor: 1_000 })
    expect(back.asOf).toBeGreaterThan(down.asOf)
    expect(back.version).toBe(down.version)
  })

  it('says its floors are as old as the one it has waited longest for', async () => {
    api = await startApi({}, ({ list, market }) => {
      list.set([parentCollection('busy', 1), parentCollection('quiet', 2)])
      market.setFloor('busy', 1_000)
      market.setFloor('quiet', 2_000)
    })
    await api.catalog()

    const { market } = api.upstreams
    const reads = market.reads()

    market.setAnswer('quiet', { collectionSlug: 'quiet', floorPriceSats: -1 })
    await until('two more rounds', () => market.reads() >= reads + 4)

    const stuck = await api.catalog()

    market.setFloor('busy', 3_000)

    const later = await api.catalog((read) => summaryOf(read, 'busy')?.floor === 3_000)

    expect(summaryOf(later, 'quiet')).toMatchObject({ floor: 2_000 })
    expect(later.asOf).toBe(stuck.asOf)
  })

  it('takes a floor away when the market lists nothing more', async () => {
    api = await startApi({}, ({ list, market }) => {
      list.set([parentCollection('busy', 1)])
      market.setFloor('busy', 1_000)
    })
    await api.catalog()
    api.upstreams.market.setFloor('busy', null)

    const catalog = await api.catalog((read) => summaryOf(read, 'busy')?.floor === null)

    expect(summaryOf(catalog, 'busy')).toEqual({ slug: 'busy', name: 'busy', floor: null })
  })
})
