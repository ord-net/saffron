import { networks } from '@saffron/core'
import type { ApprovalView } from '../../shared/approval-types'
import type { WalletNetwork } from '../../shared/wallet-types'
import {
  keyNotHeldMessage,
  noMiniscriptWalletMessage,
  noSeedMessage,
  type ProvableKey,
  portalSees,
  seedHolding,
  signInSeeds,
  walletElsewhereMessage,
} from '../services/portal-signing'
import { isTrustedPortal } from '../services/trusted-portals'
import { loadWalletState } from '../state/state-store'

export async function signInView(
  origin: string,
  signOutOthers: boolean,
): Promise<Extract<ApprovalView, { kind: 'portal-sign-in' }>> {
  const seeds = await signInSeeds(origin)
  const trusted = await isTrustedPortal(origin)

  return {
    kind: 'portal-sign-in',
    origin,
    signOutOthers,
    trusted,
    seeds,
    problem: seeds.length ? null : noSeedMessage,
  }
}

export async function setUpView(
  origin: string,
  walletId: string,
): Promise<Extract<ApprovalView, { kind: 'portal-set-up' }>> {
  const record = (await loadWalletState()).wallets.find((wallet) => wallet.id === walletId)

  if (record?.kind !== 'miniscript') {
    return { kind: 'portal-set-up', origin, wallet: null, problem: noMiniscriptWalletMessage }
  }

  return {
    kind: 'portal-set-up',
    origin,
    wallet: { walletId, name: record.name, network: record.network },
    problem: portalSees(record, origin) ? null : walletElsewhereMessage,
  }
}

export async function proofView(
  origin: string,
  network: WalletNetwork,
  key: ProvableKey,
  slot: number,
  statement: string,
): Promise<Extract<ApprovalView, { kind: 'miniscript-proof' }>> {
  const seed = await seedHolding(key, networks[network])

  return {
    kind: 'miniscript-proof',
    origin,
    network,
    key: key.key,
    slot,
    statement,
    seed: seed ? { walletId: seed.id, name: seed.name } : null,
    problem: seed ? null : keyNotHeldMessage,
  }
}
