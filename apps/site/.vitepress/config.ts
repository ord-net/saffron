import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { defineConfig } from 'vitepress'

const base = '/docs/'
const repositoryDocs = 'https://github.com/ord-net/saffron/blob/main/docs/'

// The docs saffron.money publishes, in the sidebar's order. Every other file under docs/ stays
// out of the build.
const publishedPages = [
  { file: 'index', text: 'Overview', link: '/' },
  { file: 'developers', text: 'Building a dApp', link: '/developers' },
  { file: 'provider-api', text: 'Provider API', link: '/provider-api' },
  { file: 'self-hosting', text: 'Running your own portal', link: '/self-hosting' },
  { file: 'recover', text: 'Recovering with Bitcoin Core', link: '/recover' },
]

const publishedFiles = publishedPages.map((page) => page.file)
const markdownLink = /^([\w-]+)\.md(#.*)?$/

function linkToRepository(href: string): string {
  const [, file] = markdownLink.exec(href) ?? []

  if (!file || publishedFiles.includes(file)) return href

  return repositoryDocs + href
}

export default defineConfig({
  title: 'Saffron docs',
  description: 'Docs for Saffron, a Bitcoin wallet built for miniscript and inscriptions.',
  lang: 'en',
  base,
  srcDir: '../../docs',
  srcExclude: ['*/**', `!(${publishedFiles.join('|')}).md`],
  outDir: 'dist/docs',
  cacheDir: '.cache',
  cleanUrls: true,
  appearance: 'force-dark',
  head: [
    ['link', { rel: 'icon', href: '/assets/saffron.png' }],
    [
      'link',
      {
        rel: 'preload',
        href: '/assets/instrument-sans.woff2',
        as: 'font',
        type: 'font/woff2',
        crossorigin: '',
      },
    ],
  ],
  markdown: {
    config(markdown) {
      // A link to a doc that isn't published goes to the file in the repository.
      markdown.core.ruler.push('unpublished-links', (state) => {
        for (const token of state.tokens) {
          for (const child of token.children ?? []) {
            const href = child.type === 'link_open' ? child.attrGet('href') : null

            if (href) child.attrSet('href', linkToRepository(href))
          }
        }
      })
    },
  },
  themeConfig: {
    nav: [
      { text: 'saffron.money', link: 'https://saffron.money' },
      { text: 'Portal', link: 'https://portal.saffron.money' },
    ],
    sidebar: publishedPages.map(({ text, link }) => ({ text, link })),
    outline: [2, 3],
    search: { provider: 'local' },
  },
  // Every asset gets an exact per-file cache rule instead of a wildcard, because the Worker answers
  // missing paths with the 404 page and a folder rule would cache that 404. VitePress hashes every
  // file under /docs/assets/, so those are immutable; unhashed homepage files under /assets/ use a
  // bounded max-age. Every path segment is percent-encoded (the search index's name starts with @).
  // The build stops when the homepage's rules aren't there to add to.
  async buildEnd({ outDir }) {
    const distDir = join(outDir, '..')
    const headersFile = join(distDir, '_headers')
    const homepageRules = await readFile(headersFile, 'utf8')
    const [homeAssetRules, docsAssetRules] = await Promise.all([
      cacheRulesFor(distDir, 'assets', '/', 'public, max-age=604800'),
      cacheRulesFor(outDir, 'assets', base, 'public, max-age=31536000, immutable'),
    ])

    await writeFile(
      headersFile,
      `${homepageRules.trimEnd()}\n${homeAssetRules.join('')}${docsAssetRules.join('')}`,
    )
  },
})

async function cacheRulesFor(
  root: string,
  folder: string,
  prefix: string,
  cacheControl: string,
): Promise<string[]> {
  const written = await readdir(join(root, folder), { recursive: true, withFileTypes: true })

  return written
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .sort()
    .map((file) => `${prefix}${file.split(sep).map(encodeURIComponent).join('/')}`)
    .map((path) => `${path}\n  Cache-Control: ${cacheControl}\n`)
}
