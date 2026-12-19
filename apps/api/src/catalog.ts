import { isCollectionName, isCollectionSlug, isInscriptionId } from '@saffron/chain'
import { maximumPricedCollections } from './market'

// The curated list: collections.json of TheWizardsOfOrd/ordinals-collections. Each collection is
// the children of the parents it lists, or the items of the gallery inscriptions it lists.
export const curatedListUrl =
  'https://raw.githubusercontent.com/TheWizardsOfOrd/ordinals-collections/main/collections.json'
export const maximumCuratedListBytes = 4 * 1024 * 1024

// The kinds the list has. An inscription two collections both claim goes to the one whose kind
// comes first here (`pickCollection`).
export const curatedKinds = ['parent', 'gallery', 'multi_gallery'] as const

export type CuratedKind = (typeof curatedKinds)[number]

// `ids` are the parents of a parent collection, and the galleries of the other two kinds.
export type CuratedCollection = { slug: string; name: string; kind: CuratedKind; ids: string[] }

const maximumIdsPerCollection = 100

// The list, when it has a collection, every entry in it is well formed and no slug comes twice.
// One bad entry refuses the whole list, since a list read in part would drop collections without
// a word, as an emptied one would.
export function parseCuratedList(text: string): CuratedCollection[] | null {
  const entries = parsedList(text)

  if (!entries || entries.length === 0 || entries.length > maximumPricedCollections) return null

  const collections = entries.flatMap((entry) => collectionOf(entry) ?? [])
  const slugs = new Set(collections.map((collection) => collection.slug))

  if (collections.length !== entries.length || slugs.size !== collections.length) return null

  return collections
}

function collectionOf(entry: unknown): CuratedCollection | null {
  if (typeof entry !== 'object' || entry === null) return null

  const { slug, name, type, id, ids } = entry as Record<string, unknown>
  const kind = curatedKinds.find((known) => known === type)
  const listed = kind === 'gallery' ? [id] : ids

  if (!kind || !isCollectionSlug(slug) || !isCollectionName(name)) return null
  if (!Array.isArray(listed) || listed.length === 0) return null
  if (listed.length > maximumIdsPerCollection || !listed.every(isInscriptionId)) return null

  return { slug, name, kind, ids: listed }
}

function parsedList(text: string): unknown[] | null {
  try {
    const value: unknown = JSON.parse(text)

    return Array.isArray(value) ? value : null
  } catch {
    return null
  }
}
