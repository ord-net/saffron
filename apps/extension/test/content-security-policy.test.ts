import { buildModes, createOrdClient, defaultEndpoints, networkForMode } from '@saffron/chain'
import { describe, expect, it } from 'vitest'
import { extensionPagesPolicy, sandboxPagePolicy } from '../src/config/content-security-policy'
import { canFramePreviews } from '../src/config/network'

function directives(policy: string): Map<string, string> {
  return new Map(
    policy.split(';').map((directive) => {
      const [name = '', ...values] = directive.trim().split(/\s+/)

      return [name, values.join(' ')]
    }),
  )
}

describe("the extension pages' policy", () => {
  it('limits assets to the extension while allowing requests to custom servers', () => {
    const policy = directives(extensionPagesPolicy('build'))

    expect(policy.get('default-src')).toBe("'none'")
    expect(policy.get('script-src')).toBe("'self' 'wasm-unsafe-eval'")
    expect(policy.get('style-src')).toBe("'self'")
    expect(policy.get('font-src')).toBe("'self'")
    expect(policy.get('img-src')).toBe("'self'")
    expect(policy.get('connect-src')).toBe("'self' https: http:")
    expect(policy.get('object-src')).toBe("'none'")
    expect(policy.get('frame-src')).toBe("'self'")
    expect(policy.get('base-uri')).toBe("'none'")
    expect(policy.get('form-action')).toBe("'none'")
  })
})

describe("the inscription sandbox page's policy", () => {
  it('runs scripts in an opaque origin, with no popups, forms, modals or top navigation', () => {
    expect(directives(sandboxPagePolicy('production')).get('sandbox')).toBe('allow-scripts')
  })

  it('runs only its own script and reaches no host', () => {
    const policy = directives(sandboxPagePolicy('development'))

    expect(policy.get('default-src')).toBe("'none'")
    expect(policy.get('script-src')).toBe("'self'")
    expect(policy.get('style-src')).toBe("'self'")
    expect(policy.get('img-src')).toBe('blob:')
    expect(policy.get('base-uri')).toBe("'none'")
    expect(policy.get('form-action')).toBe("'none'")
    expect(policy.has('connect-src')).toBe(false)
  })

  it("frames only the previews of the build's own ord server", () => {
    for (const mode of buildModes) {
      const source = directives(sandboxPagePolicy(mode)).get('frame-src') ?? ''
      const network = networkForMode(mode)
      const { ordUrl } = defaultEndpoints[network]
      const previewUrl = createOrdClient(ordUrl).previewUrl(`${'a'.repeat(64)}i0`)

      expect(source).toMatch(/^http\S*\/preview\/$/)
      expect(previewUrl.startsWith(source)).toBe(true)
      expect(canFramePreviews(network, ordUrl)).toBe(true)
    }
  })

  it('stops a build in a mode Saffron has no answer for', () => {
    expect(() => sandboxPagePolicy('staging')).toThrow('Unknown build mode "staging"')
  })
})
