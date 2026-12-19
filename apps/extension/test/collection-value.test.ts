import { describe, expect, it } from 'vitest'
import { carriedCollections, groupedCollections } from '../src/shared/collection-value'
import type { SnapshotCollections } from '../src/shared/wallet-types'
import { snapshotInscription } from './popup-render'

const wizards = { slug: 'wizards', name: 'Wizards', floor: 150_000 }
const quiet = { slug: 'quiet', name: 'Quiet', floor: 90_000 }
const unlisted = { slug: 'unlisted', name: 'Unlisted', floor: null }
const collections = new Map([wizards, quiet, unlisted].map((listed) => [listed.slug, listed]))

function held(...ids: string[]) {
  return ids.map((id) => snapshotInscription({ id }))
}

describe('grouped collections', () => {
  it('value each group at its floor, and give none to a collection with nothing listed', () => {
    const grouping = groupedCollections(
      held('a', 'b', 'c', 'd', 'e', 'f'),
      { a: 'wizards', b: 'wizards', c: 'quiet', d: 'unlisted', e: null },
      collections,
    )

    expect(grouping.groups).toEqual([
      { ...quiet, count: 1, value: '90000' },
      { ...unlisted, count: 1, value: null },
      { ...wizards, count: 2, value: '300000' },
    ])
    expect(grouping.total).toBe('390000')
    expect(grouping.unchecked).toBe(1)
  })

  it('keep only the answers about inscriptions the wallet holds', () => {
    const grouping = groupedCollections(held('a'), { a: 'wizards', gone: 'quiet' }, collections)

    expect(grouping.members).toEqual({ a: 'wizards' })
    expect(grouping.groups.map((group) => group.slug)).toEqual(['wizards'])
  })

  it('add up values past what a number holds exactly', () => {
    const dear = { ...wizards, floor: 2_100_000_000_000_000 }
    const grouping = groupedCollections(
      held('a', 'b', 'c', 'd', 'e'),
      { a: 'wizards', b: 'wizards', c: 'wizards', d: 'wizards', e: 'wizards' },
      new Map([[dear.slug, dear]]),
    )

    expect(grouping.total).toBe('10500000000000000')
  })

  it('refuse an answer naming a collection nothing describes', () => {
    expect(() => groupedCollections(held('a'), { a: 'unknown' }, collections)).toThrow(
      'Nothing describes the collection unknown',
    )
  })
})

describe('carried collections', () => {
  const kept: SnapshotCollections = {
    version: 'first',
    asOf: 1_000,
    readAt: 2_000,
    failure: null,
    ...groupedCollections(
      held('a', 'b', 'c'),
      { a: 'wizards', b: 'wizards', c: 'quiet' },
      collections,
    ),
  }

  it('count and value again what a newer read of the wallet holds', () => {
    const carried = carriedCollections(kept, held('a', 'new'))

    expect(carried).toEqual({
      ...kept,
      members: { a: 'wizards' },
      groups: [{ ...wizards, count: 1, value: '150000' }],
      total: '150000',
      unchecked: 1,
    })
  })

  it('carry nothing where nothing was kept', () => {
    expect(carriedCollections(null, held('a'))).toBeNull()
  })
})
