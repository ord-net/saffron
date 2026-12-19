import { type BuildNetwork, buildNetworks, defaultEndpoints } from '@saffron/chain'
import { isCount } from '@saffron/core'
import { curatedListUrl } from './catalog'
import type { CollectionIndex } from './collection-index'
import { marketApiUrl } from './market'

export type Env = {
  COLLECTIONS: DurableObjectNamespace<CollectionIndex>
  NETWORK: string
  // A number in wrangler.jsonc, and text when a run sets it with --var.
  REFRESH_SECONDS: number | string
  MARKET_API_KEY?: string
  // Where the curated list, the market and ord are read from, when not from their own addresses.
  // Regtest has no list and no market of its own, so a regtest run names both.
  COLLECTIONS_URL?: string
  MARKET_URL?: string
  ORD_URL?: string
}

export type Settings = {
  collectionsUrl: string
  marketUrl: string
  marketApiKey: string
  ordUrl: string
  refreshMilliseconds: number
}

export function networkOf(env: Env): BuildNetwork {
  const network = buildNetworks.find((known) => known === env.NETWORK)

  if (!network) throw new Error('NETWORK must be mainnet or regtest')

  return network
}

// What a refresh reads and how often, refusing a deployment that leaves any of it out.
export function settingsOf(env: Env): Settings {
  const network = networkOf(env)
  const collectionsUrl = env.COLLECTIONS_URL ?? (network === 'mainnet' ? curatedListUrl : undefined)
  const marketUrl = env.MARKET_URL ?? (network === 'mainnet' ? marketApiUrl : undefined)

  if (!collectionsUrl) throw new Error('Set COLLECTIONS_URL to the curated list to read')
  if (!marketUrl) throw new Error('Set MARKET_URL to the market to read')
  if (!env.MARKET_API_KEY) throw new Error("Set MARKET_API_KEY to the market's key")

  return {
    collectionsUrl,
    marketUrl,
    marketApiKey: env.MARKET_API_KEY,
    ordUrl: env.ORD_URL ?? defaultEndpoints[network].ordUrl,
    refreshMilliseconds: secondsOf(env.REFRESH_SECONDS, 'REFRESH_SECONDS') * 1_000,
  }
}

function secondsOf(value: number | string, name: string): number {
  const seconds = Number(value)

  if (!isCount(seconds) || seconds === 0) {
    throw new Error(`${name} must be a whole number of seconds`)
  }

  return seconds
}
