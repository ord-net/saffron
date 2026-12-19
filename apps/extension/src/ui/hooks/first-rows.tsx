import { Button } from '@saffron/ui'
import type { ComponentChild } from 'preact'
import { useMemo, useState } from 'preact/hooks'

// A long list draws this many rows first, so the popup still paints within its budget.
export const firstRowCount = 100

// A transaction's outputs in a site's window, which the site sizes, draw this many first, so a long
// list keeps no cost or warning, its own PSBT's or the next one's, far from Approve.
export const firstOutputCount = 10

// Expanding a huge list mounts bounded batches so one click never freezes a popup or window.
export const rowBatchSize = 100
export const outputBatchSize = 50

// The rows to draw, and the button that reveals the next batch (or the rest when one batch fits),
// so a cut list never looks complete. A list shown whole stays whole as rows join it, and a list
// shown in place of another, under a new key, starts cut again.
export function useFirstRows<Row>(
  rows: readonly Row[],
  listKey = '',
  count = firstRowCount,
  batchSize = count === firstOutputCount ? outputBatchSize : rowBatchSize,
): {
  shown: readonly Row[]
  showAll: ComponentChild
} {
  const [expanded, setExpanded] = useState<{ key: string; count: number } | null>(null)
  const visible = expanded?.key === listKey ? expanded.count : count
  const remaining = rows.length - visible
  const cut = remaining > 0
  const shown = useMemo(() => (cut ? rows.slice(0, visible) : rows), [cut, rows, visible])

  if (!cut) return { shown, showAll: null }

  const showsRest = remaining <= batchSize
  const nextCount = showsRest ? Number.POSITIVE_INFINITY : visible + batchSize
  const label = showsRest
    ? `Show all ${rows.length.toLocaleString('en-US')}`
    : `Show ${batchSize.toLocaleString('en-US')} more (${remaining.toLocaleString('en-US')} left)`

  return {
    shown,
    showAll: (
      <Button
        variant="secondary"
        size="small"
        fullWidth
        onClick={() => setExpanded({ key: listKey, count: nextCount })}
      >
        {label}
      </Button>
    ),
  }
}
