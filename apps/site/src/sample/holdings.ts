import { present } from '../checks'
import { type CollectionSlug, collectionCatalog } from './inscriptions'
import { address } from './made-up'
import type { Coin, HeldInscription, LaneName, Wallet } from './wallets'

export const dustLimit = 546

export type CoinSort = 'newest' | 'oldest' | 'largest' | 'smallest'
export type CollectionSort = 'value' | 'name' | 'count'

export type ListedCoin =
  | {
      kind: 'payment'
      key: string
      coin: Coin
      address: string
      sats: number
      locked: boolean
      pending: boolean
      protected: boolean
      confirmations: number
      label?: string
      inscription?: undefined
    }
  | {
      kind: 'inscription'
      key: string
      coin?: undefined
      inscription: HeldInscription
      address: string
      sats: number
      locked: false
      pending: false
      protected: true
      confirmations: number
      label?: string
    }

export type CollectionGroup = {
  slug: CollectionSlug
  name: string
  count: number
  floor: number
  value: number
  cover: HeldInscription
}

export function outpointOf(id: string, output: number): string {
  return `${id}:${output}`
}

export function total(items: { sats: number }[]): number {
  return items.reduce((sum, { sats }) => sum + sats, 0)
}

// Plain confirmed unlocked payment coins that automatic sends may spend, largest first.
export function spendableCoins(wallet: Wallet): Coin[] {
  return wallet.coins
    .filter(({ locked, pending, sats }) => !locked && !pending && sats >= dustLimit)
    .sort((first, second) => second.sats - first.sats)
}

export function balanceOf(wallet: Wallet) {
  let available = 0
  let pending = 0
  let kept = 0
  let sum = 0

  for (const coin of wallet.coins) {
    sum += coin.sats
    if (coin.locked) kept += coin.sats
    else if (coin.sats < dustLimit) continue
    else if (coin.pending) pending += coin.sats
    else available += coin.sats
  }

  for (const inscription of wallet.inscriptions) {
    sum += inscription.sats
    kept += inscription.sats
  }

  return { available, pending, kept, total: sum }
}

export function hasPendingActivity(wallet: Wallet): boolean {
  return wallet.activity.some((entry) => entry.confirmed === null)
}

export function addressOfProtected(wallet: Wallet, index: number): string {
  return (
    wallet.protected.find((entry) => entry.index === index)?.address ??
    firstProtectedAddress(wallet)
  )
}

export function listedCoins(wallet: Wallet, showAllProtected = true): ListedCoin[] {
  const payment: ListedCoin[] = wallet.coins.map((coin) => ({
    kind: 'payment',
    key: outpointOf(coin.id, coin.output),
    coin,
    address: coin.address,
    sats: coin.sats,
    locked: coin.locked,
    pending: coin.pending,
    protected: coin.locked,
    confirmations: coin.confirmations,
    ...(coin.label ? { label: coin.label } : {}),
  }))

  const inscriptions: ListedCoin[] = wallet.inscriptions
    .filter((entry) => showAllProtected || entry.addressIndex === wallet.primary)
    .map((entry) => ({
      kind: 'inscription',
      key: outpointOf(entry.outpoint, 0),
      inscription: entry,
      address: addressOfProtected(wallet, entry.addressIndex),
      sats: entry.sats,
      locked: false,
      pending: false,
      protected: true,
      confirmations: entry.confirmations,
      ...(entry.label ? { label: entry.label } : {}),
    }))

  return [...payment, ...inscriptions]
}

export function hiddenProtectedCount(wallet: Wallet, showAllProtected: boolean): number {
  if (showAllProtected) return 0

  return wallet.inscriptions.filter((entry) => entry.addressIndex !== wallet.primary).length
}

export function sortListedCoins(coins: readonly ListedCoin[], sort: CoinSort): ListedCoin[] {
  if (sort === 'newest') {
    return [...coins].sort((first, second) => first.confirmations - second.confirmations)
  }

  if (sort === 'oldest') {
    return [...coins].sort((first, second) => second.confirmations - first.confirmations)
  }

  const direction = sort === 'largest' ? -1 : 1

  return [...coins].sort((first, second) =>
    first.sats === second.sats ? 0 : first.sats < second.sats ? -direction : direction,
  )
}

export function needsPickSheet(coin: ListedCoin): boolean {
  return coin.protected || coin.pending
}

export function collectionsOf(
  inscriptions: readonly HeldInscription[],
  sort: CollectionSort,
): { groups: CollectionGroup[]; total: number } {
  const bySlug = new Map<CollectionSlug, CollectionGroup>()

  for (const item of inscriptions) {
    const info = collectionCatalog[item.collection]
    const existing = bySlug.get(item.collection)

    if (existing) {
      existing.count += 1
      existing.value += info.floor
    } else {
      bySlug.set(item.collection, {
        slug: info.slug,
        name: info.name,
        count: 1,
        floor: info.floor,
        value: info.floor,
        cover: item,
      })
    }
  }

  const groups = [...bySlug.values()].sort((first, second) => {
    const byName = first.name.localeCompare(second.name)

    if (sort === 'name') return byName
    if (sort === 'count') return second.count - first.count || byName

    return second.value - first.value || second.count - first.count || byName
  })

  const totalFloor = groups.reduce((sum, group) => sum + group.value, 0)

  return { groups, total: totalFloor }
}

// Every payment address given out so far, in order: the first `used` of them have been paid.
export function paymentAddresses(wallet: Wallet) {
  return Array.from({ length: wallet.fresh + 1 }, (_, index) => {
    const text = address(wallet.prefix, wallet.seed + index)
    const coins = wallet.coins.filter((coin) => coin.address === text)

    return {
      index,
      address: text,
      used: index < wallet.used,
      coins: coins.length,
      sats: total(coins),
    }
  })
}

export function protectedAddresses(wallet: Wallet) {
  return wallet.protected.map((entry) => ({
    ...entry,
    primary: entry.index === wallet.primary,
    inscriptions: wallet.inscriptions.filter((item) => item.addressIndex === entry.index).length,
  }))
}

export function firstProtectedAddress(wallet: Wallet): string {
  return present(wallet.protected[0], 'protected address').address
}

export function laneAddress(wallet: Wallet, lane: LaneName): string {
  if (lane === 'bitcoin') return address(wallet.prefix, wallet.seed + wallet.fresh)

  return present(
    wallet.protected.find(({ index }) => index === wallet.primary),
    'primary address',
  ).address
}

export function walletAddressLane(wallet: Wallet, target: string): LaneName | null {
  if (wallet.protected.some((entry) => entry.address === target)) return 'protected'

  const maxIndex = Math.max(wallet.fresh + 5, 20)

  for (let index = 0; index <= maxIndex; index++) {
    if (address(wallet.prefix, wallet.seed + index) === target) return 'bitcoin'
  }

  if (wallet.coins.some((coin) => coin.address === target)) return 'bitcoin'

  return null
}
