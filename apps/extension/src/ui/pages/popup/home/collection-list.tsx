import { inscriptionNoun } from '@saffron/ui'
import type {
  CollectionGroup,
  SnapshotCollections,
  SnapshotInscription,
} from '../../../../shared/wallet-types'
import { CoinAmount, CoinTile } from '../../../components/coin-row'
import { SortMenu } from '../../../components/sort-menu'
import {
  type CollectionSort,
  collectionSortLabels,
  collectionSorts,
  unvaluedLabel,
} from '../../../format/collection-order'
import { navigate } from '../../../stores/navigation'
import { homeListClass, homeRowClass, homeRowItemClass } from './home-row'

type CollectionBarProps = {
  collections: SnapshotCollections
  valued: boolean
  sort: CollectionSort
  onSort: (sort: CollectionSort) => void
}

// What the collections are worth at their floors, or how many there are while no floor is
// current, with the list's order at its end. The value is an estimate, so it stands here and not
// with the balance.
export function CollectionBar({ collections, valued, sort, onSort }: CollectionBarProps) {
  const count = collections.groups.length

  return (
    <div class="flex h-9 items-center justify-between gap-2">
      {valued ? (
        <p class="flex min-w-0 items-baseline gap-1.5 text-xs text-content-muted">
          Estimated floor value
          <span class="text-content" data-testid="floor-value">
            <CoinAmount sats={BigInt(collections.total)} textClass="text-[13px]" />
          </span>
          BTC
        </p>
      ) : (
        <p class="text-xs text-content-muted">
          {count.toLocaleString('en-US')} {count === 1 ? 'collection' : 'collections'}
        </p>
      )}
      {count > 1 && (
        <SortMenu
          label="Sort collections"
          sorts={collectionSorts}
          labels={collectionSortLabels}
          sort={sort}
          onSort={onSort}
        />
      )}
    </div>
  )
}

// What the wallet holds of a collection that its row draws: the inscription in its square, and
// whether any of them is on a payment address, where its coin isn't protected.
export type HeldOfCollection = { cover: SnapshotInscription; onPayment: boolean }

type CollectionRowsProps = {
  groups: readonly CollectionGroup[]
  held: ReadonlyMap<string, HeldOfCollection> // by slug
  valued: boolean
}

// A row for each collection: one of its inscriptions, its name, how many the wallet holds, and
// their value at the floor or why they have none. A row says Payment as a tile does, since it
// stands for the tiles of its inscriptions.
export function CollectionRows({ groups, held, valued }: CollectionRowsProps) {
  return (
    <ul class={homeListClass} aria-label="Collections">
      {groups.map((group) => (
        <li key={group.slug} class={homeRowItemClass}>
          <button
            type="button"
            onClick={() => navigate({ name: 'collection', slug: group.slug })}
            data-testid={`collection-${group.slug}`}
            class={homeRowClass}
          >
            <CoinTile holding="inscriptions" inscription={held.get(group.slug)?.cover} />
            <span class="flex min-w-0 flex-1 flex-col gap-0.5">
              <span class="truncate text-sm font-medium">{group.name}</span>
              <span class="flex items-baseline gap-1.5 text-xs text-content-muted">
                {group.count.toLocaleString('en-US')} {inscriptionNoun(group.count)}
                {held.get(group.slug)?.onPayment && (
                  <span class="font-medium text-warning">Payment</span>
                )}
              </span>
            </span>
            {valued && <CollectionValue group={group} />}
          </button>
        </li>
      ))}
    </ul>
  )
}

function CollectionValue({ group }: { group: CollectionGroup }) {
  if (group.value === null) {
    return <span class="shrink-0 text-xs text-content-muted">{unvaluedLabel}</span>
  }

  return <CoinAmount sats={BigInt(group.value)} />
}
