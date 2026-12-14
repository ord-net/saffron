import {
  addressOfScript,
  bareScriptOf,
  networks,
  outpointOf,
  type PreparedMarketPackage,
  reviewMarketPackage,
  signMarketPackage,
} from '@saffron/core'
import { hex } from '@scure/base'
import type { ApprovalView } from '../../shared/approval-types'
import { maximumSyncAgeMilliseconds } from '../../shared/sync-age'
import { ownAddressesForAccount } from '../services/address-discovery'
import { chainClients, withFundingReads } from '../services/chain-clients'
import { requireUnlockedCoins } from '../services/coin-control'
import { type InscriptionNamer, readInscriptionNamer } from '../services/inscription-names'
import { readMarketListingCoins } from '../services/listing-coins'
import { localPayouts, reserveLocalPayouts } from '../services/local-payouts'
import { pendingOutpoints, spentElsewhere } from '../services/pending-spends'
import { otherWalletsOf, readPreviousOutputs } from '../services/psbt-signing'
import { spentMeanwhileMessage } from '../services/send'
import { requireSameSession } from '../services/session'
import { coinKeys, wipeKeys } from '../services/signing-keys'
import { siteSync } from '../services/site-sync'
import { siteWindow } from '../services/site-window'
import { staleError } from '../services/stale-review'
import { invalidateSync } from '../services/sync'
import { loadWalletState } from '../state/state-store'
import { type ConnectedWallet, readSiteAccount } from './connections'
import {
  commitDestinations,
  marketAccount,
  marketReceiveWindow,
  recordPaidQuotes,
  requireFreshMarketDestinations,
  requireMarketSeed,
} from './market-account'

type MarketView = Extract<ApprovalView, { kind: 'market-package' }>

export async function reviewForMarket(
  wallet: ConnectedWallet,
  origin: string,
  {
    request,
    rootOutpoints,
    buyerFunding,
    destinationCount,
    firstPayoutScript,
  }: PreparedMarketPackage,
  knownNamer?: InscriptionNamer,
) {
  const { record, network } = wallet
  requireMarketSeed(record)
  const quoted = await readSiteAccount(wallet, origin)
  const firstPayout = firstPayoutScript
    ? (addressOfScript(firstPayoutScript, networks[network]) ?? undefined)
    : undefined

  // A listing spends only its roots, so once a sync has scanned the account its coins come from
  // reading those, and its payouts from asking which quoted addresses a payment reached. A
  // purchase is reviewed against a sync, and verifies buyer funding ownership before requesting
  // roots from Esplora and ord.
  const [account, read, listingPreviousOutputs] = await withFundingReads((trackRead) => {
    const listing = request.kind === 'listing' && quoted.scanned
    const roots = listing
      ? readPreviousOutputs(rootOutpoints, network, { marketRoots: true }, trackRead)
      : null

    return Promise.all([
      trackRead(() => marketAccount(wallet, origin)),
      trackRead(() =>
        roots
          ? readMarketListingCoins(record, network, roots, trackRead)
          : siteSync(record, network, maximumSyncAgeMilliseconds),
      ),
      roots,
      listing
        ? trackRead(() =>
            recordPaidQuotes(wallet, quoted, destinationCount, firstPayout, trackRead),
          )
        : null,
    ])
  })
  const [state, pending] = await Promise.all([
    readSiteAccount(wallet, origin, account.ordinals.address),
    pendingOutpoints({ walletId: record.id, network }),
  ])
  const walletOutpoints = new Set(read.utxos.map(outpointOf))
  if (buyerFunding.some((point) => !walletOutpoints.has(point))) {
    throw new Error('Purchase funding must belong to the connected wallet.')
  }

  const previousOutputs =
    listingPreviousOutputs ??
    (await readPreviousOutputs(rootOutpoints, network, { marketRoots: true }))
  const { addresses: fresh } = marketReceiveWindow(
    state,
    account.addresses,
    destinationCount,
    firstPayout,
  )
  const ownAddress = await ownAddressesForAccount(account.addresses, state)
  const review = reviewMarketPackage(request, {
    network: networks[network],
    coins: read.utxos.filter((coin) => !pending.has(outpointOf(coin))),
    previousOutputs,
    ownAddress,
    ordinalsAddress: account.ordinals.address,
    paymentAddresses: fresh,
    lockedOutpoints: new Set(state.lockedOutpoints),
    tipHeight: read.tipHeight,
    tipMedianTime: read.tipMedianTime,
  })

  requireFreshMarketDestinations(review.paymentDestinations, fresh)

  const assetInscriptionIds = review.assets.flatMap((asset) => asset.inscriptions)
  const reusableNamer =
    knownNamer !== undefined && assetInscriptionIds.every((id) => knownNamer(id).number !== null)
      ? knownNamer
      : null

  const [named, wallets] = await Promise.all([
    reusableNamer ??
      chainClients(network).then(({ ord }) =>
        readInscriptionNamer(assetInscriptionIds, read.snapshot, ord),
      ),
    review.kind === 'purchase' ? loadWalletState() : Promise.resolve(null),
  ])
  const sellers = new Map<string, string>()
  if (wallets) {
    for (const { outpoint } of review.assets) {
      const root = previousOutputs.get(outpoint)
      const owner = root && addressOfScript(hex.decode(root.scriptPubKey), networks[network])
      if (owner) sellers.set(outpoint, owner)
    }
  }
  const [sibling, pastWindow] = await Promise.all([
    wallets ? otherWalletsOf(wallets, record, network, sellers.values()) : null,
    wallets ? localPayouts(wallets, network, review.outputs, 'past-restore-window') : [],
  ])

  function sellingWallet(outpoint: string) {
    const owner = sellers.get(outpoint)
    return owner && sibling ? sibling(owner) : null
  }

  const view: MarketView = {
    kind: 'market-package',
    operation: review.kind,
    warnings: review.warnings,
    origin,
    network,
    walletId: record.id,
    walletName: record.name,
    assets: review.assets.map((asset) => ({
      ...asset,
      sellingWallet: sellingWallet(asset.outpoint),
      value: asset.value.toString(),
      inscriptions: asset.inscriptions.map(named),
    })),
    payouts: review.payouts.map(({ address, value }) => ({ address, value: value.toString() })),
    outputs: review.outputs.map(({ address, script, value }, index) => {
      const own = address ? ownAddress(address) : null
      const recipient = own?.role === 'change' ? 'receive' : (own?.role ?? null)

      return {
        address,
        script: address ? null : bareScriptOf(hex.decode(script)),
        value: value.toString(),
        own: index === review.changeOutputIndex ? 'change' : recipient,
      }
    }),
    walletsPastRestoreWindow: pastWindow.map(({ id, name }) => ({ id, name })),
    fee: review.fee.toString(),
    feeRate: review.feeRate,
    leaving: review.leaving.toString(),
    problem: null,
  }

  await readSiteAccount(wallet, origin, account.ordinals.address)

  return {
    review,
    view,
    named,
    wallet,
    ordinalsAddress: account.ordinals.address,
    addresses: account.addresses,
  }
}

export async function signReviewedMarket(
  { wallet, review, ordinalsAddress, addresses }: Awaited<ReturnType<typeof reviewForMarket>>,
  origin: string,
) {
  const outpoints = review.signingCoins.map(outpointOf)
  const { record, network, lockedSince } = wallet
  const [state, spent] = await Promise.all([
    readSiteAccount(wallet, origin, ordinalsAddress),
    spentElsewhere({ walletId: record.id, network }, outpoints),
  ])

  requireUnlockedCoins(state, outpoints)

  if (spent) {
    throw staleError(spentMeanwhileMessage, siteWindow)
  }

  const keys = await coinKeys(record, review.signingCoins)
  let signed: string[]

  try {
    requireSameSession(lockedSince)
    signed = signMarketPackage(review, keys)
  } finally {
    wipeKeys(keys)
  }

  await commitDestinations(
    wallet,
    origin,
    ordinalsAddress,
    review.paymentDestinations,
    outpoints,
    addresses,
    review.kind === 'listing' ? review.paymentDestinations[0] : undefined,
  )
  if (review.kind === 'purchase')
    await reserveLocalPayouts(network, review.outputs, lockedSince, 'market-payout')
  await readSiteAccount(wallet, origin, ordinalsAddress)
  invalidateSync()

  return signed
}
