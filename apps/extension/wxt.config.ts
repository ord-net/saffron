import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import preact from '@preact/preset-vite'
import { defaultEndpoints, isReleaseBuild, networkForMode } from '@saffron/chain'
import { ledgerAliases } from '@saffron/ledger/build-aliases'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'wxt'
import { appPreloadPlugin } from './scripts/app-preloads'
import { buildDefine } from './scripts/build-id'
import { manifestPublicKey, requireManifestKey } from './scripts/manifest-key'
import { sandboxBoundaryPlugin } from './scripts/sandbox-boundary'
import { extensionPagesPolicy, sandboxPagePolicy } from './src/config/content-security-policy'
import { miniscriptModuleFile } from './src/config/miniscript'
import { endpointHostPatterns } from './src/config/network'

const miniscriptModule = resolve(
  import.meta.dirname,
  '../../packages/miniscript/wasm/saffron_miniscript_bg.wasm',
)

function hostPermissions(mode: string): string[] {
  return endpointHostPatterns(defaultEndpoints[networkForMode(mode)])
}

export default defineConfig({
  srcDir: 'src',
  imports: false,
  manifest: ({ command, mode }) => {
    const key = manifestPublicKey()

    return {
      name: 'Saffron',
      description: 'Bitcoin wallet with first-class ordinals support',
      // The build's target below: an older Chrome is refused at install, not left unable to parse it.
      minimum_chrome_version: '129',
      permissions: ['storage', 'alarms', 'idle', 'offscreen', 'clipboardWrite'],
      host_permissions: hostPermissions(mode),
      // Custom endpoints ask for their own hosts when they are saved.
      optional_host_permissions: ['https://*/*', 'http://*/*'],
      content_security_policy: {
        extension_pages: extensionPagesPolicy(command),
        sandbox: sandboxPagePolicy(mode),
      },
      ...(key ? { key } : {}),
    }
  },
  vite: (env) => ({
    plugins: [
      preact(),
      tailwindcss(),
      sandboxBoundaryPlugin(env.command),
      appPreloadPlugin(),
      {
        name: 'saffron-preload-font',
        transformIndexHtml: {
          order: 'post',
          handler(html, context) {
            if (
              !context.bundle ||
              !html.includes('rel="stylesheet"') ||
              /inscription/.test(context.path)
            ) {
              return html
            }

            const font = Object.keys(context.bundle).find((name) =>
              /instrument-sans-latin-wght-normal-.*\.woff2$/.test(name),
            )

            if (!font) return html

            return [
              {
                tag: 'link',
                attrs: {
                  rel: 'preload',
                  as: 'font',
                  type: 'font/woff2',
                  href: `/${font}`,
                  crossorigin: '',
                },
                injectTo: 'head',
              },
            ]
          },
        },
      },
    ],
    resolve: { alias: ledgerAliases },
    define: buildDefine(env.mode),
    // Chrome preloads modules itself, so no page loads the script that does it in a browser that
    // can't. Target Chrome 129 (already required by our CSS) to avoid downleveling modern syntax.
    build: { target: 'chrome129', modulePreload: { polyfill: false } },
  }),
  hooks: {
    'build:before': (wxt) => requireManifestKey(wxt.config.manifest.key),
    // The design gallery is for the dev server and the tests' builds: a release leaves it out.
    'entrypoints:resolved': (wxt, entrypoints) => {
      if (!isReleaseBuild(wxt.config.mode)) return

      for (const entrypoint of entrypoints) {
        if (entrypoint.name === 'design') entrypoint.skipped = true
      }
    },
    'build:publicAssets': (_, files) => {
      if (!existsSync(miniscriptModule)) {
        throw new Error(
          'Build the miniscript engine first: pnpm --filter @saffron/miniscript build',
        )
      }

      files.push({ absoluteSrc: miniscriptModule, relativeDest: miniscriptModuleFile })
    },
  },
})
