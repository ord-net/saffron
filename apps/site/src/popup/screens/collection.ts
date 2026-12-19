import { formatBitcoin } from '../../format'
import { collectionsOf } from '../../sample/holdings'
import type { Wallet } from '../../sample/wallets'
import type { State } from '../state'
import { tiles } from './lists'
import { menu } from './menu'
import { facts, screenHeader } from './parts'

export function collection(state: State, wallet: Wallet): string {
  const showAll = state.inscriptionAddresses === 'all'
  const visible = wallet.inscriptions.filter(
    (entry) => showAll || entry.addressIndex === wallet.primary,
  )
  const { groups } = collectionsOf(visible, 'value')
  const group = groups.find((candidate) => candidate.slug === state.collectionSlug)

  if (!group) {
    return `
      ${screenHeader('Collection', wallet, { walletBar: 'full' })}
      <main class="popup-main">
        <div class="popup-notice">This wallet holds no inscription of this collection now.</div>
      </main>
      ${menu(state, wallet)}`
  }

  const held = visible.filter((item) => item.collection === group.slug)
  const bitcoin = (sats: number) =>
    `<span class="popup-amount-sm">${formatBitcoin(sats)}</span><span class="popup-unit-muted">BTC</span>`

  return `
    ${screenHeader(group.name, wallet, { walletBar: 'full' })}
    <main class="popup-main">
      ${facts([
        ['Inscriptions', group.count.toLocaleString('en-US')],
        ['Floor price', bitcoin(group.floor)],
        ['Estimated value', bitcoin(group.value)],
      ])}
      ${tiles(held)}
    </main>
    ${menu(state, wallet)}`
}
