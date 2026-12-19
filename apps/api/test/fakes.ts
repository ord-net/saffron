import { createHash, randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

// What the API reads, as far as it reads it: the curated list on GitHub, the galleries on ord and
// the market's floors. Each behaves as the real one does where the API depends on it.

export type FakeUpstreams = {
  collectionsUrl: string
  ordUrl: string
  marketUrl: string
  apiKey: string
  list: {
    // The list as it is served: collections, or any text for one that is malformed.
    set(list: unknown[] | string): void
    downloads(): number
    unchanged(): number
  }
  ord: {
    // The items ord lists for a gallery. One never set answers 404, as a gallery that isn't one.
    setGallery(id: string, items: string[]): void
    removeGallery(id: string): void
    reads(id: string): number
  }
  // The market knows every collection, with nothing listed, until told otherwise.
  market: {
    // What the market answers as a collection's floor, and null with nothing listed.
    setFloor(slug: string, floor: unknown): void
    // The whole of what the market answers about a collection, whatever it is.
    setAnswer(slug: string, answer: unknown): void
    // The market knows no collection by this slug from here on, or refuses the slug itself.
    forget(slug: string, answer?: 'unknown' | 'invalid'): void
    setDown(down: boolean): void
    // Every request of this many fails from here on, as a market with a fault now and then.
    failEvery(requests: number): void
    // The floors answered, and how many of those requests were open at once at most.
    reads(): number
    mostReadsAtOnce(): number
    // The requests refused for their key.
    refusals(): number
  }
  close(): Promise<void>
}

// Where `serve-fakes.ts` serves these for a local regtest API, and the key that API sends. The key
// opens nothing but this fake.
export const localFakesPort = 8790
export const localFakesApiKey = 'saffron-local-fakes'

// What an end-to-end spec sets with PUT /control.
export type FakeControl = {
  list?: unknown[]
  floors?: Record<string, number | null>
}

const floorPath = /^collections\/([^/]+)\/floor$/
// Long enough that requests sent together are open together.
const floorAnswerDelayMilliseconds = 5

export async function startFakeUpstreams(
  options: { port?: number; apiKey?: string; control?: boolean } = {},
): Promise<FakeUpstreams> {
  const apiKey = options.apiKey ?? `test-key-${randomBytes(16).toString('hex')}`
  const galleries = new Map<string, string[]>()
  const galleryReads = new Map<string, number>()
  const floors = new Map<string, unknown>()
  const answers = new Map<string, unknown>()
  const forgotten = new Map<string, 'unknown' | 'invalid'>()
  let listText = '[]'
  let listDownloads = 0
  let listUnchanged = 0
  let marketDown = false
  let failingEvery = 0
  let floorRequests = 0
  let floorReads = 0
  let openFloorReads = 0
  let mostFloorReadsAtOnce = 0
  let keyRefusals = 0

  function serveList(request: IncomingMessage, response: ServerResponse): void {
    const etag = `"${createHash('sha256').update(listText).digest('hex')}"`

    if (request.headers['if-none-match'] === etag) {
      listUnchanged += 1
      response.writeHead(304, { ETag: etag }).end()
      return
    }

    listDownloads += 1
    response
      .writeHead(200, { 'Content-Type': 'text/plain', ETag: etag, 'Cache-Control': 'max-age=300' })
      .end(listText)
  }

  function serveInscription(id: string, response: ServerResponse): void {
    const items = galleries.get(id)

    galleryReads.set(id, (galleryReads.get(id) ?? 0) + 1)

    if (!items) {
      response.writeHead(404).end(`inscription ${id} not found`)
      return
    }

    json(response, 200, {
      id,
      number: 0,
      parents: [],
      properties: {
        attributes: { title: null, traits: {} },
        gallery: items.map((item, position) => ({
          id: item,
          attributes: { title: `Item #${position + 1}`, traits: {} },
        })),
      },
    })
  }

  // Every read needs the key. A collection with nothing listed has no floor in its answer.
  async function serveFloor(
    slug: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (request.headers.authorization !== `Bearer ${apiKey}`) {
      keyRefusals += 1
      response.setHeader('WWW-Authenticate', 'Bearer')
      json(response, 401, { error: 'Valid partner API key required' })
      return
    }

    floorRequests += 1

    if (marketDown || (failingEvery > 0 && floorRequests % failingEvery === 0)) {
      json(response, 500, { error: 'Internal server error' })
      return
    }

    if (forgotten.get(slug) === 'invalid') {
      json(response, 400, { error: 'Invalid collection slug' })
      return
    }

    if (forgotten.has(slug)) {
      json(response, 404, { error: 'Collection not found' })
      return
    }

    openFloorReads += 1
    mostFloorReadsAtOnce = Math.max(mostFloorReadsAtOnce, openFloorReads)
    await new Promise((resolved) => setTimeout(resolved, floorAnswerDelayMilliseconds))
    openFloorReads -= 1
    floorReads += 1

    const floor = floors.get(slug) ?? null

    json(
      response,
      200,
      answers.has(slug)
        ? answers.get(slug)
        : { collectionSlug: slug, ...(floor === null ? {} : { floorPriceSats: floor }) },
    )
  }

  async function control(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = []

    for await (const chunk of request) chunks.push(chunk as Buffer)

    const { list, floors: newFloors } = JSON.parse(Buffer.concat(chunks).toString()) as FakeControl

    if (list) listText = JSON.stringify(list)

    for (const [slug, floor] of Object.entries(newFloors ?? {})) floors.set(slug, floor)

    response.writeHead(204).end()
  }

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://fake')
    const [, upstream, ...rest] = url.pathname.split('/')
    const path = rest.join('/')
    const [, slug] = floorPath.exec(path) ?? []

    if (options.control && upstream === 'control' && request.method === 'PUT') {
      void control(request, response)
      return
    }

    if (upstream === 'list' && path === 'collections.json') {
      serveList(request, response)
      return
    }

    if (upstream === 'ord' && rest[0] === 'inscription') {
      serveInscription(rest[1] ?? '', response)
      return
    }

    if (upstream === 'market' && slug !== undefined) {
      void serveFloor(slug, request, response)
      return
    }

    response.writeHead(404).end('Not found')
  })

  await new Promise<void>((listening) => server.listen(options.port ?? 0, '127.0.0.1', listening))

  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  return {
    collectionsUrl: `${origin}/list/collections.json`,
    ordUrl: `${origin}/ord`,
    marketUrl: `${origin}/market`,
    apiKey,
    list: {
      set(list) {
        listText = typeof list === 'string' ? list : JSON.stringify(list)
      },
      downloads: () => listDownloads,
      unchanged: () => listUnchanged,
    },
    ord: {
      setGallery(id, items) {
        galleries.set(id, items)
      },
      removeGallery(id) {
        galleries.delete(id)
      },
      reads: (id) => galleryReads.get(id) ?? 0,
    },
    market: {
      setFloor(slug, floor) {
        floors.set(slug, floor)
      },
      forget(slug, answer = 'unknown') {
        forgotten.set(slug, answer)
      },
      setAnswer(slug, answer) {
        answers.set(slug, answer)
      },
      setDown(down) {
        marketDown = down
      },
      failEvery(requests) {
        failingEvery = requests
      },
      reads: () => floorReads,
      mostReadsAtOnce: () => mostFloorReadsAtOnce,
      refusals: () => keyRefusals,
    },
    close: () => new Promise<void>((closed) => server.close(() => closed())),
  }
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
}
