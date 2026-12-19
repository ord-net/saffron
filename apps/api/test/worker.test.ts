import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { unstable_readConfig } from 'wrangler'

describe('the Worker', () => {
  const config = unstable_readConfig({
    config: resolve(import.meta.dirname, '../wrangler.jsonc'),
  })

  // A first deploy would replay a list of migrations from its first step.
  it('declares the class it binds with SQLite storage, and keeps no list of migrations', () => {
    const declared = Object.entries(config.exports).flatMap(([name, entry]) =>
      'storage' in entry && entry.storage === 'sqlite' ? [name] : [],
    )
    const bound = config.durable_objects.bindings.map(
      (binding: { class_name: string }) => binding.class_name,
    )

    expect(declared).toEqual(['CollectionIndex'])
    expect(bound).toEqual(declared)
    expect(config.migrations).toEqual([])
  })

  it('answers for mainnet from the real list, ord and market, with no key in its config', () => {
    expect(config.vars).toEqual({ NETWORK: 'mainnet', REFRESH_SECONDS: 600 })
    expect(config.secrets?.required).toEqual(['MARKET_API_KEY'])
  })

  // A request says when a wallet asked and from where, and its body which inscriptions it holds.
  it('keeps no record of each request', () => {
    expect(config.observability?.logs?.invocation_logs).toBe(false)
  })
})
