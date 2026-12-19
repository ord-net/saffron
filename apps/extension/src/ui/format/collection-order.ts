import type { CollectionGroup } from '../../shared/wallet-types'

export const collectionSorts = ['value', 'name', 'count'] as const

export type CollectionSort = (typeof collectionSorts)[number]

export const collectionSortLabels: Record<CollectionSort, string> = {
  value: 'Value',
  name: 'Name',
  count: 'Count',
}

// What stands for the value of a group whose collection has nothing listed.
export const unvaluedLabel = 'No floor price'

// By value, the groups with none come last, the ones holding most first. Equal groups go by name.
export function sortCollections(
  groups: readonly CollectionGroup[],
  sort: CollectionSort,
): CollectionGroup[] {
  return [...groups].sort((first, second) => {
    const byName = first.name.localeCompare(second.name)

    if (sort === 'name') return byName
    if (sort === 'count') return second.count - first.count || byName

    return byValue(first, second) || second.count - first.count || byName
  })
}

function byValue(first: CollectionGroup, second: CollectionGroup): number {
  if (first.value === null || second.value === null) {
    return Number(first.value === null) - Number(second.value === null)
  }

  const difference = BigInt(second.value) - BigInt(first.value)

  return difference > 0n ? 1 : difference < 0n ? -1 : 0
}
