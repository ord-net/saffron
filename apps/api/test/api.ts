import { resolve } from 'node:path'
import {
  type CollectionCatalog,
  type CollectionMembers,
  collectionMembersPath,
  collectionsPath,
  type MemberLookup,
  parseCollectionCatalog,
  parseCollectionMembers,
} from '@saffron/chain'
import { createTestHarness } from 'wrangler'
import { type FakeUpstreams, startFakeUpstreams } from './fakes'

const root = resolve(import.meta.dirname, '..')
const network = 'regtest'

export type RunningApi = {
  origin: string
  server: ReturnType<typeof createTestHarness>
  upstreams: FakeUpstreams
  getCatalog(): Promise<Response>
  postMembers(body: string): Promise<Response>
  // The catalog once the API has one that this accepts.
  catalog(accepts?: (catalog: CollectionCatalog) => boolean): Promise<CollectionCatalog>
  members(lookups: MemberLookup[]): Promise<CollectionMembers>
  close(): Promise<void>
}

// The Worker as wrangler.jsonc sets it up, reading fakes of all it reads, every second.
export async function startApi(
  options: { vars?: Record<string, unknown> } = {},
  prepare: (upstreams: FakeUpstreams) => void = () => undefined,
): Promise<RunningApi> {
  const upstreams = await startFakeUpstreams()

  prepare(upstreams)

  const server = createTestHarness({
    root,
    workers: [
      {
        configPath: './wrangler.jsonc',
        vars: {
          NETWORK: network,
          COLLECTIONS_URL: upstreams.collectionsUrl,
          ORD_URL: upstreams.ordUrl,
          MARKET_URL: upstreams.marketUrl,
          MARKET_API_KEY: upstreams.apiKey,
          REFRESH_SECONDS: 1,
          ...options.vars,
        },
      },
    ],
  })
  const origin = (await server.listen()).url.origin
  const getCatalog = () => fetch(`${origin}${collectionsPath(network)}`)
  const postMembers = (body: string) =>
    fetch(`${origin}${collectionMembersPath(network)}`, { method: 'POST', body })

  return {
    origin,
    server,
    upstreams,
    getCatalog,
    postMembers,
    catalog: (accepts = () => true) =>
      until('a catalog', async () => {
        const answer = await getCatalog()
        const catalog = answer.ok ? parseCollectionCatalog(await answer.text()) : null

        return catalog && accepts(catalog) ? catalog : null
      }),
    async members(lookups) {
      const answer = await postMembers(JSON.stringify({ inscriptions: lookups }))
      const members = parseCollectionMembers(await answer.text(), lookups.length)

      if (!members) throw new Error(`The API answered members with HTTP ${answer.status}`)

      return members
    },
    async close() {
      await server.close()
      await upstreams.close()
    },
  }
}

export async function until<Value>(
  what: string,
  read: () => Promise<Value | null | false> | Value | null | false,
  timeoutMilliseconds = 30_000,
): Promise<Value> {
  const deadline = Date.now() + timeoutMilliseconds

  for (;;) {
    const value = await read()

    if (value !== null && value !== false) return value
    if (Date.now() > deadline) throw new Error(`Waited too long for ${what}`)

    await new Promise((resolved) => setTimeout(resolved, 50))
  }
}

export function inscriptionId(index: number): string {
  return `${index.toString(16).padStart(64, '0')}i0`
}
