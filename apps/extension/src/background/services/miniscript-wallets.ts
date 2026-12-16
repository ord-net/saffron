import {
  type BitcoinNetwork,
  keyExpressionAt,
  masterFingerprint,
  miniscriptAccountOf,
  miniscriptAccountPath,
  networks,
  publicKeysAt,
} from '@saffron/core'
import {
  analyzeWallet,
  backupFile,
  backupKeyPaths,
  checkKeyNames,
  openBackup,
  startsAsDescriptor,
  startsAsEncryptedBackupText,
  type WalletAnalysis,
  type WalletBackup,
} from '@saffron/miniscript'
import { buildNetwork } from '../../config/network'
import { isInviteLink } from '../../config/portal'
import type { ParentSeed } from '../../shared/approval-types'
import type { WalletNetwork, WalletSummary } from '../../shared/wallet-types'
import { loadWalletState, updateWalletState } from '../state/state-store'
import {
  type MiniscriptWalletRecord,
  type MnemonicWalletRecord,
  summarizeWallet,
  type WalletState,
} from '../state/wallet-state'
import { firstAddress } from './miniscript-addresses'
import { analyzeWithoutCaching } from './miniscript-analysis'
import { ensureMiniscriptEngine } from './miniscript-engine'
import { withSeed } from './seed-access'
import { requireSameSession, watchForLock } from './session'
import { type ReviewPlace, staleError } from './stale-review'
import { keyNamesFromParents, seedWalletNames } from './wallet-key-names'
import { walletName } from './wallets'

export type MiniscriptImport = {
  name: string
  parentWalletId: string
  text: string
  inviteLink?: string | null // opens the wallet at its portal, when the portal adds it
  backupConfirmed?: boolean // downloaded and confirmed inline before adding
}

export type ImportSource = {
  descriptor: string
  name: string
  keyNames: string[] | null // by position in the descriptor's keys
  createdAtHeight: number | null
}

// The key a seed offers for its next miniscript wallet, to share with cosigners.
export async function miniscriptKey(parentWalletId: string): Promise<{ key: string }> {
  const parent = await requireParent(parentWalletId)
  const network = networks[buildNetwork()]
  const path = miniscriptAccountPath(network, parent.nextMiniscriptAccount ?? 0)

  return { key: await withSeed(parent.id, (seed) => keyExpressionAt(seed, path, network)) }
}

export async function addMiniscriptWallet(options: MiniscriptImport): Promise<WalletSummary> {
  if (options.inviteLink && !isInviteLink(options.inviteLink)) {
    throw new Error(notInviteLinkMessage)
  }

  const lockedSince = watchForLock()
  const parent = await requireParent(options.parentWalletId)
  const networkName = buildNetwork()
  const network = networks[networkName]
  const source = await readImport(options.text, networkName)
  const analysis = await analyzeWithoutCaching(source.descriptor, networkName)
  if (source.keyNames) checkKeyNames(source.keyNames, analysis)

  const { parents, problem } = await seedsHolding(analysis, networkName)
  const localKeys = parents.find((candidate) => candidate.walletId === parent.id)?.localKeys

  if (problem) throw new Error(problem)
  if (!localKeys) throw new Error("None of this wallet's keys belong to this recovery phrase")

  const state = await loadWalletState()

  await assertNew(analysis, networkName, state)

  const now = Date.now()
  const record: MiniscriptWalletRecord = {
    id: crypto.randomUUID(),
    name: walletName(options.name || source.name, state),
    kind: 'miniscript',
    parentWalletId: parent.id,
    network: networkName,
    descriptor: analysis.descriptor,
    ...(source.keyNames ? { keyNames: source.keyNames } : {}),
    localKeys,
    inviteLink: options.inviteLink ?? null,
    // A descriptor doesn't say when its wallet was made, so a rescan of it starts at the first block.
    createdAtHeight: source.createdAtHeight ?? 0,
    backupOfferedAt: options.backupConfirmed ? now : null,
    backupExportedAt: options.backupConfirmed ? now : null,
  }

  // A backup the user downloaded and confirmed in the window counts as saved from the start.
  if (options.backupConfirmed) {
    const built = backupFile({
      name: record.name,
      network: record.network,
      analysis,
      keyNames: keyNamesFromParents(
        record.keyNames ?? [],
        analysis,
        parents,
        seedWalletNames(state.wallets),
      ),
      createdAtHeight: record.createdAtHeight,
    })

    await requireBackupReadsBack(built.contents, record)
  }

  const nextAccount = Math.max(
    0,
    ...localKeys.map((position) => accountOf(analysis, position, network) + 1),
  )

  await updateWalletState((current) => {
    requireSameSession(lockedSince)
    const seed = parentIn(current, parent.id)

    // The counter only grows, past whatever another wallet added meanwhile moved it to.
    seed.nextMiniscriptAccount = Math.max(seed.nextMiniscriptAccount ?? 0, nextAccount)
    current.wallets.push(record)
    current.activeWalletId = record.id

    return { state: current, result: undefined }
  })

  return summarizeWallet(record)
}

export async function requireParent(walletId: string): Promise<MnemonicWalletRecord> {
  return parentIn(await loadWalletState(), walletId)
}

function parentIn(state: WalletState, walletId: string): MnemonicWalletRecord {
  const parent = state.wallets.find((wallet) => wallet.id === walletId)

  if (parent?.kind !== 'mnemonic') {
    throw new Error('A miniscript wallet belongs to a recovery phrase wallet')
  }

  return parent
}

const notInviteLinkMessage = "The link isn't a wallet's invite link"

export const notDescriptorMessage =
  'Paste a tr( or wsh( descriptor, or a Saffron backup. Make wallets from a policy in the portal.'

// A pasted descriptor, or a Saffron backup that one of Saffron's seeds opens.
export async function readImport(text: string, network: WalletNetwork): Promise<ImportSource> {
  const trimmed = text.trim()

  if (startsAsEncryptedBackupText(trimmed)) return openWithSeeds(trimmed, network)
  if (!startsAsDescriptor(trimmed)) throw new Error(notDescriptorMessage)

  return { descriptor: trimmed, name: '', keyNames: null, createdAtHeight: null }
}

// The backup, opened with the first seed that holds one of its keys.
export async function openWithSeeds(
  text: string,
  network: WalletNetwork,
  preferredWalletId?: string,
): Promise<WalletBackup> {
  const paths = seedKeyPaths(text)
  const allSeeds = await mnemonicWallets()
  const seeds = preferredWalletId
    ? [
        ...allSeeds.filter((seed) => seed.id === preferredWalletId),
        ...allSeeds.filter((seed) => seed.id !== preferredWalletId),
      ]
    : allSeeds

  for (const seed of seeds) {
    const backup = await withSeed(seed.id, (secret) =>
      openBackup(text, publicKeysAt(secret, paths)),
    )

    if (!backup) continue
    if (backup.network !== network) {
      throw new Error('This backup is for another network than Saffron runs.')
    }

    return backup
  }

  throw new Error("None of Saffron's recovery phrases holds a key that opens this backup")
}

// A backup counts as saved only once Saffron's seeds open the file as a restore does and the
// engine, without its cache, reads it back to this wallet.
export async function requireBackupReadsBack(
  contents: string,
  wallet: Pick<MiniscriptWalletRecord, 'network' | 'descriptor'> & { parentWalletId?: string },
): Promise<void> {
  const backup = await openWithSeeds(contents, wallet.network, wallet.parentWalletId)

  await ensureMiniscriptEngine()

  if (
    backup.network !== wallet.network ||
    analyzeWallet(backup.descriptor, backup.network).descriptor !== wallet.descriptor
  ) {
    throw new Error('The backup file does not read back to this wallet')
  }
}

// A site writes the backup it hands over, its paths too, so a seed derives only the BIP87 accounts
// Saffron's own keys use, on the network this build runs: any other path would let a page test
// whether Saffron holds a key it saw on chain. Its other keys can't be in a wallet here anyway.
function seedKeyPaths(text: string): string[] {
  const network = buildNetwork()
  const paths = backupKeyPaths(text, network).filter(
    (path) => miniscriptAccountOf(path, networks[network]) !== null,
  )

  return [...new Set(paths)]
}

export async function mnemonicWallets(): Promise<MnemonicWalletRecord[]> {
  return (await loadWalletState()).wallets.filter(
    (wallet): wallet is MnemonicWalletRecord => wallet.kind === 'mnemonic',
  )
}

// Recovery phrases in the state, with the active wallet's own phrase first.
export function mnemonicWalletsByActive(state: WalletState): MnemonicWalletRecord[] {
  const active = state.wallets.find((wallet) => wallet.id === state.activeWalletId)
  const preferred = active?.kind === 'miniscript' ? active.parentWalletId : active?.id
  const seeds = state.wallets.filter(
    (wallet): wallet is MnemonicWalletRecord => wallet.kind === 'mnemonic',
  )

  return [
    ...seeds.filter((seed) => seed.id === preferred),
    ...seeds.filter((seed) => seed.id !== preferred),
  ]
}

// The keys that claim the seed's fingerprint, by position. Each must be the seed's key at a BIP87
// origin, so the account counter covers it. The messages name no seed: a trusted portal hears them
// too.
function localKeysOf(
  analysis: WalletAnalysis,
  seed: Uint8Array,
  network: BitcoinNetwork,
  claimed: number[],
): number[] {
  // The path is checked before the seed derives anything, so what a site's descriptor names can't
  // test whether the seed holds a key at another path.
  for (const position of claimed) {
    const key = analysis.keys[position]

    if (!key?.originPath) throw new Error(`Key @${position} has no origin`)

    const originPath = `m/${key.originPath}`

    if (miniscriptAccountOf(originPath, network) === null) {
      throw new Error(
        `Key @${position} claims one of Saffron's recovery phrases at ${originPath}. Use the key Saffron offers, at m/87'/${network.coinType}'/n'.`,
      )
    }

    if (!keyExpressionAt(seed, originPath, network).endsWith(`]${key.extendedKey}`)) {
      throw new Error(
        `Key @${position} claims the fingerprint of one of Saffron's recovery phrases, which doesn't derive it`,
      )
    }
  }

  return claimed
}

export type SeedsHolding = {
  parents: ParentSeed[]
  heldKeys: number[] // by position: the keys whose fingerprint is one of Saffron's seeds
  problem: string | null
}

// The seeds this wallet can be added under, and every key Saffron's seeds hold by fingerprint, at
// whatever path, signing or not. A key that claims any seed's fingerprint without being that
// seed's key at a BIP87 origin refuses the wallet, under whichever seed it would be added: such a
// wallet passes someone else's key off as the user's. A wallet none of the seeds has a key in
// would be watch-only, and is refused too.
export async function seedsHolding(
  analysis: WalletAnalysis,
  network: WalletNetwork,
): Promise<SeedsHolding> {
  const seeds = await mnemonicWallets()
  const claimedFingerprints = new Set<string>()

  for (const key of analysis.keys) {
    if (key.fingerprint) claimedFingerprints.add(key.fingerprint)
  }

  const parents: ParentSeed[] = []
  const heldKeys = new Set<number>()
  let refusal: string | null = null

  for (const seed of seeds) {
    if (seed.fingerprint && !claimedFingerprints.has(seed.fingerprint)) continue

    const found = await withSeed(seed.id, (secret) => {
      const fingerprint = masterFingerprint(secret)
      const claimed = analysis.keys.flatMap((key, position) =>
        key.fingerprint === fingerprint ? [position] : [],
      )

      try {
        return { claimed, localKeys: localKeysOf(analysis, secret, networks[network], claimed) }
      } catch (error) {
        return { claimed, problem: error instanceof Error ? error.message : String(error) }
      }
    })

    for (const position of found.claimed) heldKeys.add(position)

    if ('problem' in found) refusal ??= found.problem
    else if (found.localKeys.length > 0) {
      parents.push({ walletId: seed.id, name: seed.name, localKeys: found.localKeys })
    }
  }

  const noParent =
    parents.length > 0 ? null : "None of this wallet's keys belong to a recovery phrase in Saffron"

  return {
    parents,
    heldKeys: [...heldKeys].sort((left, right) => left - right),
    problem: refusal ?? noParent,
  }
}

// The same wallet, by its descriptor, if Saffron already has it on this network.
export async function sameWallet(
  analysis: WalletAnalysis,
  network: WalletNetwork,
): Promise<MiniscriptWalletRecord | null> {
  const { wallets } = await loadWalletState()

  return (
    wallets.find(
      (wallet): wallet is MiniscriptWalletRecord =>
        wallet.kind === 'miniscript' &&
        wallet.network === network &&
        wallet.descriptor === analysis.descriptor,
    ) ?? null
  )
}

// Replace only the link the approval showed or the handoff checked. A wallet added again from
// the same descriptor has a different ID.
export async function keepInviteLink(
  expected: Pick<MiniscriptWalletRecord, 'id' | 'inviteLink'>,
  inviteLink: string,
  keyNames: string[] | null,
  place?: ReviewPlace,
): Promise<MiniscriptWalletRecord> {
  if (!isInviteLink(inviteLink)) throw new Error(notInviteLinkMessage)

  return updateWalletState((state) => {
    const wallet = state.wallets.find((candidate) => candidate.id === expected.id)

    if (wallet?.kind !== 'miniscript') throw new Error('Saffron no longer has this wallet')
    if ((wallet.inviteLink ?? null) !== (expected.inviteLink ?? null)) {
      const problem = "This wallet's invite link changed."

      throw place ? staleError(problem, place) : new Error(problem)
    }

    wallet.inviteLink = inviteLink
    if (keyNames) wallet.keyNames = keyNames

    return { state, result: wallet }
  })
}

export async function newWalletProblem(
  analysis: WalletAnalysis,
  network: WalletNetwork,
): Promise<string | null> {
  const state = await loadWalletState()

  try {
    await assertNew(analysis, network, state)

    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

async function assertNew(
  analysis: WalletAnalysis,
  network: WalletNetwork,
  state: WalletState,
): Promise<void> {
  const others = state.wallets.filter(
    (wallet): wallet is MiniscriptWalletRecord =>
      wallet.kind === 'miniscript' && wallet.network === network,
  )
  const duplicate = others.find((wallet) => wallet.descriptor === analysis.descriptor)

  if (duplicate) throw new Error(`This wallet is already added as ${duplicate.name}`)

  const address = await firstAddress(analysis.descriptor, network)

  for (const other of others) {
    if ((await firstAddress(other.descriptor, network)) === address) {
      throw new Error(`This wallet has the same addresses as ${other.name}`)
    }
  }
}

function accountOf(analysis: WalletAnalysis, position: number, network: BitcoinNetwork): number {
  const originPath = analysis.keys[position]?.originPath

  if (!originPath) return -1

  return miniscriptAccountOf(`m/${originPath}`, network) ?? -1
}
