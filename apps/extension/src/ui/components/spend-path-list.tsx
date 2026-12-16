import { choiceClasses, formatBitcoin, trackClass } from '@saffron/ui'
import type { ComponentChildren } from 'preact'
import { isPlainPath } from '../../shared/spend-path'
import type { SpendPathSummary } from '../../shared/wallet-types'
import { describePathSigners, describePathWait } from '../format/spend-path'

export type SpendPathRow = {
  pathIndex: number
  summary: SpendPathSummary
  sats: string
  satsLabel: string // what the SATS are, such as what the path can spend now
}

// The paths to choose from, one under another on a track, each with its signers, its wait and an
// amount. packages/ui's SpendPathList only describes a wallet's paths.
export function SpendPathChoices({
  rows,
  selected,
  onSelect,
  children,
}: {
  rows: SpendPathRow[]
  selected: number | null
  onSelect: ((pathIndex: number) => void) | null
  children?: ComponentChildren // more to choose from on the same track, such as cosigned paths
}) {
  return (
    <div class={`flex flex-col ${trackClass}`}>
      {rows.map((row) => (
        <button
          key={row.pathIndex}
          type="button"
          aria-pressed={row.pathIndex === selected}
          disabled={!onSelect && row.pathIndex !== selected}
          onClick={() => onSelect?.(row.pathIndex)}
          class={[
            'grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-0.5 px-3 py-2 text-left disabled:cursor-not-allowed disabled:opacity-50',
            choiceClasses(row.pathIndex === selected),
          ].join(' ')}
        >
          <span class="truncate text-[13px] font-medium">{describePathSigners(row.summary)}</span>
          <span class="text-right text-[13px] font-semibold tabular-nums">
            {formatBitcoin(BigInt(row.sats))}
          </span>
          <span class="truncate text-[11px] text-content-muted">
            {describePathWait(row.summary)}
          </span>
          <span class="text-right text-[11px] text-content-muted">{row.satsLabel}</span>
        </button>
      ))}
      {children}
    </div>
  )
}

// A plain path first, then one the caller calls ready, then the first.
export function defaultPath<Row extends SpendPathRow>(
  rows: Row[],
  ready: (row: Row) => boolean,
): Row | undefined {
  return rows.find(({ summary }) => isPlainPath(summary)) ?? rows.find(ready) ?? rows[0]
}
