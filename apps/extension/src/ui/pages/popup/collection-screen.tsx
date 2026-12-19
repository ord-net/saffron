import { Notice } from '@saffron/ui'
import { useMemo } from 'preact/hooks'
import { CoinAmount } from '../../components/coin-row'
import { CollectionsErrorCard } from '../../components/collections-error-card'
import { Fact, FactList } from '../../components/fact-list'
import { InscriptionGrid } from '../../components/inscription-grid'
import { Screen } from '../../components/screen'
import { useCollections } from '../../hooks/collections'
import { useFirstRows } from '../../hooks/first-rows'
import { collectionsFailure, valuesAreCurrent } from '../../stores/collections'
import { listedCollections, listedInscriptions } from '../../stores/inscriptions'

export const collectionGoneMessage = 'This wallet holds no inscription of this collection now.'

// One collection: what the wallet holds of it among the inscriptions Home lists, its floor, their
// value when it has one, and the inscriptions.
export function CollectionScreen({ slug }: { slug: string }) {
  const kept = listedCollections.value
  const inscriptions = listedInscriptions.value.inscriptions
  const group = useMemo(
    () => kept?.groups.find((candidate) => candidate.slug === slug),
    [kept, slug],
  )
  const held = useMemo(
    () => inscriptions.filter(({ id }) => kept?.members[id] === slug),
    [inscriptions, kept, slug],
  )
  const { shown, showAll } = useFirstRows(held, slug)

  useCollections()

  if (!kept || !group) {
    return (
      <Screen title="Collection" walletHeader="full">
        {collectionsFailure.value ? (
          <CollectionsErrorCard />
        ) : (
          <Notice tone="info">{collectionGoneMessage}</Notice>
        )}
      </Screen>
    )
  }

  return (
    <Screen title={group.name} walletHeader="full">
      <FactList>
        <Fact label="Inscriptions">{group.count.toLocaleString('en-US')}</Fact>
        {valuesAreCurrent(kept) && (
          <>
            <Fact label="Floor price">
              {group.floor === null ? 'None listed' : <Bitcoin sats={BigInt(group.floor)} />}
            </Fact>
            {group.value !== null && (
              <Fact label="Estimated value">
                <Bitcoin sats={BigInt(group.value)} />
              </Fact>
            )}
          </>
        )}
      </FactList>
      <InscriptionGrid inscriptions={shown} />
      {showAll}
    </Screen>
  )
}

function Bitcoin({ sats }: { sats: bigint }) {
  return (
    <>
      <CoinAmount sats={sats} textClass="text-[13px]" />
      <span class="text-content-muted">BTC</span>
    </>
  )
}
