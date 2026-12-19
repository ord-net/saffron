import type { CollectionSummary } from '@saffron/chain'
import type { CollectionGroup, SnapshotCollections, SnapshotInscription } from './wallet-types'

type Grouping = Pick<SnapshotCollections, 'members' | 'groups' | 'total' | 'unchecked'>

// The wallet's inscriptions by collection: the answers about the ones it holds, a group for each
// collection among them, and what the groups with a floor are worth together.
export function groupedCollections(
  inscriptions: readonly SnapshotInscription[],
  answers: Readonly<Record<string, string | null>>,
  collections: ReadonlyMap<string, CollectionSummary>,
): Grouping {
  const members: Record<string, string | null> = {}
  const counts = new Map<string, number>()

  for (const { id } of inscriptions) {
    if (!Object.hasOwn(answers, id)) continue

    const slug = answers[id] ?? null

    members[id] = slug

    if (slug !== null) counts.set(slug, (counts.get(slug) ?? 0) + 1)
  }

  const groups = [...counts]
    .map(([slug, count]) => groupOf(collections.get(slug), slug, count))
    .sort((one, other) => (one.slug < other.slug ? -1 : 1))
  const total = groups.reduce((sum, group) => sum + BigInt(group.value ?? 0), 0n)

  return {
    members,
    groups,
    total: total.toString(),
    unchecked: inscriptions.length - Object.keys(members).length,
  }
}

// What a newer read of the wallet keeps of the API's answers: those about the inscriptions it
// still holds, counted and valued again.
export function carriedCollections(
  kept: SnapshotCollections | null,
  inscriptions: readonly SnapshotInscription[],
): SnapshotCollections | null {
  if (!kept) return null

  const described = new Map(kept.groups.map((group) => [group.slug, group]))

  return { ...kept, ...groupedCollections(inscriptions, kept.members, described) }
}

// A group is worth its floor for each inscription held: what the cheapest one listed asks, which
// nothing says anyone pays. One with nothing listed has no value.
function groupOf(
  collection: CollectionSummary | undefined,
  slug: string,
  count: number,
): CollectionGroup {
  if (!collection) throw new Error(`Nothing describes the collection ${slug}`)

  const { name, floor } = collection
  const value = floor === null ? null : (BigInt(floor) * BigInt(count)).toString()

  return { slug, name, floor, count, value }
}
