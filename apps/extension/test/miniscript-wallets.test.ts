import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  type AddressChain,
  extendedKeyPublicKey,
  inscriptionSendMessages,
  keyExpressionAt,
  mnemonicToSeed,
  networks,
  publicKeysAt,
  relativeTimeFlag,
} from '@saffron/core'
import {
  analyzeWallet,
  backupFile,
  deriveScripts,
  encryptBackup,
  encryptedBackupText,
  loadMiniscript,
  type SpendBranch,
} from '@saffron/miniscript'
import { hex } from '@scure/base'
import { Transaction } from '@scure/btc-signer'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import { checkAddressBookAddress, saveContact } from '../src/background/services/address-book'
import { appState } from '../src/background/services/app-state'
import { confirmBackup, exportBackup } from '../src/background/services/backup'
import { pathMissesCoinMessage } from '../src/background/services/fee-bumps'
import * as addresses from '../src/background/services/miniscript-addresses'
import { miniscriptDetails } from '../src/background/services/miniscript-details'
import {
  addMiniscriptWallet,
  keepInviteLink,
  miniscriptKey,
  notDescriptorMessage,
  openWithSeeds,
} from '../src/background/services/miniscript-wallets'
import { oneOrdinalsAddressMessage } from '../src/background/services/ordinals-addresses'
import { currentReceiveAddresses, newOrdinalsAddress } from '../src/background/services/receive'
import {
  confirmSend,
  prepareChild,
  prepareInscriptionSend,
  prepareRefresh,
} from '../src/background/services/send'
import { notRefreshPathMessage } from '../src/background/services/send-plans'
import { LockedError, lock, unlock } from '../src/background/services/session'
import { spendOptions } from '../src/background/services/spend-options'
import { choosePathMessage, notSoloMessage } from '../src/background/services/spend-paths'
import { applyLockToSnapshot, syncActiveWallet } from '../src/background/services/sync'
import { walletAddresses } from '../src/background/services/wallet-addresses'
import { namedInPortalMessage, renameWalletKey } from '../src/background/services/wallet-key-names'
import { reviewImport } from '../src/background/services/wallet-review'
import {
  addMnemonicWallet,
  removeWallet,
  requireActiveWallet,
} from '../src/background/services/wallets'
import { loadWalletState, updateWalletState } from '../src/background/state/state-store'
import { type MiniscriptWalletRecord, summarizeWallet } from '../src/background/state/wallet-state'
import { localPortalUrl as portalUrl } from '../src/config/portal'
import { ownWalletAddressMessage } from '../src/shared/address-book'
import { backupFirstMessage } from '../src/shared/miniscript-backup'
import { localKeys, sessionKeys } from '../src/shared/storage-keys'
import type { WalletSnapshot } from '../src/shared/wallet-types'
import { acceptedBroadcast, externalAddress, type FakeChain, medianTimeAt } from './fake-chain'
import { type BackupDetails, sealedBackup } from './sealed-backups'
import {
  activeAccountState,
  send,
  startWallet,
  syncedAddresses,
  vaultPassword,
} from './service-setup'

let cosigner: string
let secondCosigner: string
let ownSeed: Uint8Array
let chain: FakeChain
let parentWalletId: string

function recoveryDescriptor(ownKey: string, otherKey?: string): string {
  return `tr(${ownKey}/<0;1>/*,and_v(v:pk(${otherKey ?? cosigner}/<0;1>/*),older(10)))`
}

// Each block adds a confirmation to every coin, bringing a 10-block lock closer to opening.
function mineBlocks(count: number) {
  for (let block = 0; block < count; block += 1) chain.mine()
}

async function addRecoveryWallet(name = 'Vault') {
  const { key } = await miniscriptKey(parentWalletId)

  return addMiniscriptWallet({ name, parentWalletId, text: recoveryDescriptor(key) })
}

function receiveAddress(descriptor: string, index: number, chain: AddressChain = 'receive') {
  const [derived] = deriveScripts({ descriptor, network: 'regtest', chain, indexes: [index] })

  return derived?.address ?? ''
}

beforeAll(async () => {
  const cosignerSeed = await mnemonicToSeed(`${'zoo '.repeat(11)}wrong`, '')

  ownSeed = await mnemonicToSeed(
    'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
    '',
  )
  cosigner = keyExpressionAt(cosignerSeed, "m/87'/1'/0'", networks.regtest)
  secondCosigner = keyExpressionAt(cosignerSeed, "m/87'/1'/1'", networks.regtest)
  loadMiniscript(
    readFileSync(
      new URL('../../../packages/miniscript/wasm/saffron_miniscript_bg.wasm', import.meta.url),
    ),
  )
})

beforeEach(async () => {
  chain = await startWallet()
  parentWalletId = (await requireActiveWallet()).id
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('miniscript keys', () => {
  it("offers the seed's next BIP87 key, and moves on once a wallet uses it", async () => {
    const first = await miniscriptKey(parentWalletId)

    expect(first.key).toMatch(/^\[73c5da0a\/87'\/1'\/0'\]tpub/)
    expect(await miniscriptKey(parentWalletId)).toEqual(first)

    await addRecoveryWallet()

    expect((await miniscriptKey(parentWalletId)).key).toMatch(/^\[73c5da0a\/87'\/1'\/1'\]tpub/)
  })
})

describe('adding a miniscript wallet', () => {
  it.each(['lock', 'removal'])('stops after a %s during the address check', async (change) => {
    const firstAddress = addresses.firstAddress
    const check = vi.spyOn(addresses, 'firstAddress').mockImplementationOnce(async (...args) => {
      const address = await firstAddress(...args)

      if (change === 'removal') await removeWallet(parentWalletId)
      else {
        await lock()
        await unlock(vaultPassword)
      }

      return address
    })

    try {
      await expect(addRecoveryWallet()).rejects.toThrow(
        change === 'removal' ? 'belongs to a recovery phrase wallet' : LockedError,
      )
      expect((await loadWalletState()).activeWalletId).toBe(
        change === 'removal' ? null : parentWalletId,
      )
    } finally {
      check.mockRestore()
    }
  })

  it('adds it under its seed, active, from the first block, and asks for a backup', async () => {
    const summary = await addRecoveryWallet()
    const record = await requireActiveWallet()

    expect(summary).toMatchObject({
      name: 'Vault',
      kind: 'miniscript',
      layout: 'lanes',
      parentWalletId,
      backupStep: 'download',
    })
    expect(record).toMatchObject({ kind: 'miniscript', localKeys: [0], createdAtHeight: 0 })
  })

  it('refuses a wallet with none of the seed keys', async () => {
    await expect(
      addMiniscriptWallet({
        name: '',
        parentWalletId,
        text: recoveryDescriptor(cosigner, secondCosigner),
      }),
    ).rejects.toThrow("None of this wallet's keys belong to a recovery phrase in Saffron")
  })

  it('refuses a wallet whose keys belong only to another recovery phrase in Saffron', async () => {
    await addMnemonicWallet({
      name: 'Cold storage',
      mnemonic: `${'zoo '.repeat(11)}wrong`,
      passphrase: '',
    })

    await expect(
      addMiniscriptWallet({
        name: '',
        parentWalletId,
        text: recoveryDescriptor(cosigner, secondCosigner),
      }),
    ).rejects.toThrow("None of this wallet's keys belong to this recovery phrase")
  })

  it("refuses a key that claims the seed's fingerprint but isn't derived from it", async () => {
    const { key } = await miniscriptKey(parentWalletId)
    const impostor = cosigner.replace(/^\[[^\]]+\]/, "[73c5da0a/87'/1'/5']")

    await expect(
      addMiniscriptWallet({ name: '', parentWalletId, text: recoveryDescriptor(key, impostor) }),
    ).rejects.toThrow("claims the fingerprint of one of Saffron's recovery phrases")
  })

  // With the seed's own key in the wallet too, a key that only claims another seed of Saffron's
  // would pass for the user's.
  it("refuses a key that claims another of Saffron's seeds but isn't derived from it", async () => {
    await addMnemonicWallet({
      name: 'Cold storage',
      mnemonic: `${'zoo '.repeat(11)}wrong`,
      passphrase: '',
    })

    const { key } = await miniscriptKey(parentWalletId)
    const stranger = keyExpressionAt(new Uint8Array(32).fill(3), "m/87'/1'/0'", networks.regtest)
    const impostor = stranger.replace(/^\[[^/]+/, `[${cosigner.slice(1, 9)}`)

    await expect(
      addMiniscriptWallet({
        name: '',
        parentWalletId,
        text: `wsh(multi(2,${key}/<0;1>/*,${impostor}/<0;1>/*,${secondCosigner}/<0;1>/*))`,
      }),
    ).rejects.toThrow("claims the fingerprint of one of Saffron's recovery phrases")
  })

  it("refuses the seed's keys outside BIP87, which the account counter doesn't cover", async () => {
    const paymentKey = keyExpressionAt(ownSeed, "m/84'/1'/0'", networks.regtest)

    await expect(
      addMiniscriptWallet({ name: '', parentWalletId, text: recoveryDescriptor(paymentKey) }),
    ).rejects.toThrow("claims one of Saffron's recovery phrases at m/84'/1'/0'")
  })

  it('moves the account counter past the highest account a wallet uses', async () => {
    const laterKey = keyExpressionAt(ownSeed, "m/87'/1'/3'", networks.regtest)

    await addMiniscriptWallet({ name: '', parentWalletId, text: recoveryDescriptor(laterKey) })

    expect((await miniscriptKey(parentWalletId)).key).toMatch(/^\[73c5da0a\/87'\/1'\/4'\]tpub/)
  })

  // Each pair starts in the other order, so whichever of two lands last, one pair's is the earlier key.
  it('keeps the account counter past both of two wallets added at once', async () => {
    const addAtOnce = (accounts: number[]) =>
      Promise.all(
        accounts.map((account) =>
          addMiniscriptWallet({
            name: '',
            parentWalletId,
            text: recoveryDescriptor(
              keyExpressionAt(ownSeed, `m/87'/1'/${account}'`, networks.regtest),
            ),
          }),
        ),
      )

    await addAtOnce([3, 1])

    expect((await miniscriptKey(parentWalletId)).key).toMatch(/^\[73c5da0a\/87'\/1'\/4'\]tpub/)

    await addAtOnce([5, 7])

    expect((await miniscriptKey(parentWalletId)).key).toMatch(/^\[73c5da0a\/87'\/1'\/8'\]tpub/)
  })

  it('refuses a wallet whose addresses another wallet already has', async () => {
    const { key } = await miniscriptKey(parentWalletId)
    const leaves = (first: string, second: string) =>
      `tr(${key}/<0;1>/*,{pk(${first}/<0;1>/*),pk(${second}/<0;1>/*)})`

    await addMiniscriptWallet({
      name: 'First',
      parentWalletId,
      text: leaves(cosigner, secondCosigner),
    })

    await expect(
      addMiniscriptWallet({ name: '', parentWalletId, text: leaves(secondCosigner, cosigner) }),
    ).rejects.toThrow('the same addresses as First')
  })

  it('refuses the same wallet twice, and a malformed one with the engine message', async () => {
    const { key } = await miniscriptKey(parentWalletId)

    await addRecoveryWallet('First')

    await expect(
      addMiniscriptWallet({ name: '', parentWalletId, text: recoveryDescriptor(key) }),
    ).rejects.toThrow('already added as First')
    await expect(
      addMiniscriptWallet({ name: '', parentWalletId, text: `wsh(pk(${key}/<0;1>/*),pk(A))` }),
    ).rejects.toThrow('key too short')
  })

  it('points a policy, or a descriptor Saffron has no wallets for, to the signing portal', async () => {
    const { key } = await miniscriptKey(parentWalletId)

    for (const text of ['or(pk(A), and(pk(B),older(10)))', `sh(wsh(pk(${key}/<0;1>/*)))`]) {
      await expect(addMiniscriptWallet({ name: '', parentWalletId, text })).rejects.toThrow(
        notDescriptorMessage,
      )
    }
  })

  it('keeps the seed until its miniscript wallets are removed', async () => {
    const summary = await addRecoveryWallet()

    await expect(removeWallet(parentWalletId)).rejects.toThrow('miniscript wallets')

    await removeWallet(summary.id)
    await removeWallet(parentWalletId)

    expect((await loadWalletState()).wallets).toEqual([])
  })
})

function mainnetBackup(): string {
  const mainnetKey = (account: number) =>
    keyExpressionAt(ownSeed, `m/87'/0'/${account}'`, networks.mainnet)
  const analysis = analyzeWallet(
    `tr(${mainnetKey(0)}/<0;1>/*,and_v(v:pk(${mainnetKey(1)}/<0;1>/*),older(10)))`,
    'mainnet',
  )

  return backupFile({
    name: 'Vault',
    network: 'mainnet',
    analysis,
    keyNames: ['Hot', 'Cold'],
    createdAtHeight: 200,
  }).contents
}

describe('backups', () => {
  async function recoveryBackup(details: Partial<BackupDetails>): Promise<string> {
    const { key } = await miniscriptKey(parentWalletId)

    return sealedBackup(recoveryDescriptor(key), {
      name: 'Vault',
      network: 'regtest',
      keyNames: ['Wallet1', ''],
      createdAtHeight: 200,
      ...details,
    })
  }

  const backupDetails = { name: 'Vault', network: 'regtest' as const, createdAtHeight: 200 }
  const waitsForNothing = { older: null, after: null, hashLocks: 0 }

  // A backup of the seed's key path beside a leaf where the cosigner signs alone, its key under a
  // name that reads as nobody's.
  async function reviewLeaf(leaf: string) {
    const { key } = await miniscriptKey(parentWalletId)
    const text = sealedBackup(`tr(${key}/<0;1>/*,and_v(v:pk(${cosigner}/<0;1>/*),${leaf}))`, {
      ...backupDetails,
      keyNames: ['', 'unspendable_'],
    })

    return reviewImport({ parentWalletId, text })
  }

  it('recognizes an imported miniscript wallet’s addresses when editing a contact', async () => {
    const { key } = await miniscriptKey(parentWalletId)
    const text = recoveryDescriptor(key)
    const { addresses } = await reviewImport({ parentWalletId, text })
    const contact = await saveContact({
      name: 'Vault contact',
      bitcoinAddress: addresses.ordinals,
      ordinalsAddress: null,
    })
    const vault = await addMiniscriptWallet({ name: 'Vault', parentWalletId, text })

    expect(await checkAddressBookAddress(addresses.ordinals)).toEqual({
      kind: 'own-wallet',
      walletName: vault.name,
    })
    await expect(saveContact({ ...contact, bitcoinAddress: addresses.payment })).rejects.toThrow(
      ownWalletAddressMessage(vault.name),
    )
  })

  it('shows no address until the user confirms the saved backup', async () => {
    await addRecoveryWallet()
    await syncActiveWallet()

    await expect(currentReceiveAddresses()).rejects.toThrow(backupFirstMessage)

    const record = await requireActiveWallet()

    if (record.kind !== 'miniscript') throw new Error('Expected a miniscript wallet')

    await expect(confirmBackup(record.id)).rejects.toThrow('Download the backup file first')

    const file = await exportBackup(record.id)

    await expect(currentReceiveAddresses()).rejects.toThrow(backupFirstMessage)
    expect(summarizeWallet(await requireActiveWallet()).backupStep).toBe('confirm')

    expect(file.fileName).toMatch(/^saffron-vault-[a-z0-9]{8}\.txt$/)
    expect(file.contents).not.toContain('tpub')
    expect(await openWithSeeds(file.contents, 'regtest')).toEqual({
      name: 'Vault',
      network: 'regtest',
      descriptor: record.descriptor,
      keyNames: ['Wallet1', ''],
      createdAtHeight: 0,
    })

    await confirmBackup(record.id)

    expect(summarizeWallet(await requireActiveWallet()).backupStep).toBeNull()

    const addresses = await syncedAddresses(currentReceiveAddresses())

    expect(addresses.ordinals).toBe(receiveAddress(record.descriptor, 0))
    expect(addresses.payment).toBe(receiveAddress(record.descriptor, 1))
    expect(addresses).toMatchObject({ ordinalsIndex: 0, ordinalsChain: false })
    expect(addresses.ordinalsAddresses).toHaveLength(1)
    expect((await appState()).primaryOrdinalsAddress).toBeNull()
    await expect(newOrdinalsAddress()).rejects.toThrow(oneOrdinalsAddressMessage)
  })

  it("refuses text that isn't a Saffron backup", async () => {
    const { key } = await miniscriptKey(parentWalletId)
    const analysis = analyzeWallet(recoveryDescriptor(key), 'regtest')
    const descriptorOnly = encryptedBackupText(
      encryptBackup({
        publicKeys: [extendedKeyPublicKey(key.slice(key.indexOf(']') + 1), networks.regtest)],
        contents: [{ kind: 'descriptor', text: analysis.descriptor }],
      }),
    )
    const refusals: [string, string][] = [
      ['{"format":"saffron-miniscript-wallet"}', notDescriptorMessage],
      ['QklQMTM4AQ==', 'This BIP138 backup is damaged'],
      [descriptorOnly, "This backup wasn't made by Saffron"],
    ]

    for (const [text, message] of refusals) {
      await expect(addMiniscriptWallet({ name: '', parentWalletId, text })).rejects.toThrow(message)
    }
  })

  it("refuses a backup that none of Saffron's recovery phrases opens", async () => {
    const text = sealedBackup(`tr(${cosigner}/<0;1>/*,pk(${secondCosigner}/<0;1>/*))`, {
      name: 'Vault',
      network: 'regtest',
      keyNames: ['', ''],
      createdAtHeight: 200,
    })

    await expect(addMiniscriptWallet({ name: '', parentWalletId, text })).rejects.toThrow(
      "None of Saffron's recovery phrases holds a key that opens this backup",
    )
  })

  it("refuses a backup whose height isn't a block height, which stored state would refuse", async () => {
    for (const createdAtHeight of [-1, 1e21, 1.5]) {
      const text = await recoveryBackup({ createdAtHeight })

      await expect(addMiniscriptWallet({ name: '', parentWalletId, text })).rejects.toThrow(
        "This backup's Saffron details are damaged",
      )
    }
  })

  // A mainnet wallet's keys sit at mainnet's paths, which a build that runs another network
  // derives no key at.
  it('opens no backup made for another network', async () => {
    const contents = mainnetBackup()

    await expect(addMiniscriptWallet({ name: '', parentWalletId, text: contents })).rejects.toThrow(
      "None of Saffron's recovery phrases holds a key that opens this backup",
    )
  })

  it('derives no key at a path the backup names outside BIP87, which a page could probe', async () => {
    const path = "m/84'/1'/0'/0/3"
    const [publicKey] = publicKeysAt(ownSeed, [path])
    const text = encryptedBackupText(
      encryptBackup({
        publicKeys: publicKey ? [publicKey] : [],
        derivationPaths: [path],
        contents: [{ kind: 'string', text: 'probe' }],
      }),
    )

    await expect(addMiniscriptWallet({ name: '', parentWalletId, text })).rejects.toThrow(
      "None of Saffron's recovery phrases holds a key that opens this backup",
    )
  })

  it('restores a wallet from its backup file', async () => {
    const text = await recoveryBackup({})
    const summary = await addMiniscriptWallet({ name: '', parentWalletId, text })
    const file = await exportBackup(summary.id)

    await removeWallet(summary.id)
    chain.mine()

    const restored = await addMiniscriptWallet({ name: '', parentWalletId, text: file.contents })

    expect(restored).toMatchObject({ name: 'Vault', backupStep: 'download' })
    expect(await requireActiveWallet()).toMatchObject({ createdAtHeight: 200 })
  })

  it('keeps the key names a backup gives, and writes them back', async () => {
    const text = await recoveryBackup({ keyNames: ['Hot', 'Cold'] })
    const restored = await addMiniscriptWallet({ name: '', parentWalletId, text })

    expect(await requireActiveWallet()).toMatchObject({ keyNames: ['Hot', 'Cold'] })
    expect(
      (await openWithSeeds((await exportBackup(restored.id)).contents, 'regtest')).keyNames,
    ).toEqual(['Hot', 'Cold'])
  })

  it('details a wallet: its script with keys named, who can spend, and its own key', async () => {
    const text = await recoveryBackup({ keyNames: ['Hot', 'Cold'] })
    const restored = await addMiniscriptWallet({ name: '', parentWalletId, text })
    const details = await miniscriptDetails(restored.id)

    expect(details).toMatchObject({
      parentName: 'Wallet 1',
      context: 'tr',
      script: 'tr(Hot,and_v(v:pk(Cold),older(10)))',
      keyNames: ['Hot', 'Cold'],
      paths: [
        { signers: [{ threshold: 1, keys: [0] }], older: null, after: null, hashLocks: 0 },
        { signers: [{ threshold: 1, keys: [1] }], older: 10, after: null, hashLocks: 0 },
      ],
    })
    expect(details.keys.map((key) => key.yours)).toEqual([true, false])
    await expect(miniscriptDetails(parentWalletId)).rejects.toThrow(
      'Only miniscript wallets have details',
    )
  })

  it('reads a wallet as linked to a portal only when it holds an invite link', async () => {
    const summary = await addRecoveryWallet()

    expect((await miniscriptDetails(summary.id)).portalLinked).toBe(false)

    // A record from before wallets kept their invite link has no such field.
    await updateWalletState((state) => ({
      state: {
        ...state,
        wallets: state.wallets.map((wallet) => {
          if (wallet.id !== summary.id || wallet.kind !== 'miniscript') return wallet

          const { inviteLink: _dropped, ...older } = wallet

          return older
        }),
      },
      result: null,
    }))

    expect((await miniscriptDetails(summary.id)).portalLinked).toBe(false)
  })

  it("names the seed's own key after its wallet in a wallet nothing named", async () => {
    const summary = await addRecoveryWallet()

    expect(await requireActiveWallet()).not.toHaveProperty('keyNames')
    expect(await miniscriptDetails(summary.id)).toMatchObject({
      script: 'tr(Wallet1,and_v(v:pk(Key B),older(10)))',
      keyNames: ['Wallet1', 'Key B'],
    })
  })

  it('reads the numbers an older backup gave its keys as no names', async () => {
    const text = await recoveryBackup({ keyNames: ['Key @0', 'Key @1'] })
    const restored = await addMiniscriptWallet({ name: '', parentWalletId, text })

    expect((await miniscriptDetails(restored.id)).keyNames).toEqual(['Wallet1', 'Key B'])
    expect(
      (await openWithSeeds((await exportBackup(restored.id)).contents, 'regtest')).keyNames,
    ).toEqual(['Wallet1', ''])
  })

  // Details opened before the wallet was shared still offers Rename, and the portal's names are
  // the wallet's from then on.
  it('renames no key of a wallet that is at a portal', async () => {
    const summary = await addRecoveryWallet()

    await renameWalletKey(summary.id, 1, 'Lawyer')
    await keepInviteLink(
      summary,
      `${portalUrl}/#secret12345678901234567890123456789012345678`,
      null,
    )

    await expect(renameWalletKey(summary.id, 1, 'Notary')).rejects.toThrow(namedInPortalMessage)
    expect((await miniscriptDetails(summary.id)).keyNames).toEqual(['Wallet1', 'Lawyer'])
  })

  it("renames a key, to no name another key shows, and keeps the others' names", async () => {
    const summary = await addRecoveryWallet()

    await renameWalletKey(summary.id, 1, 'Lawyer')

    expect((await miniscriptDetails(summary.id)).keyNames).toEqual(['Wallet1', 'Lawyer'])
    expect(await requireActiveWallet()).toMatchObject({ keyNames: ['', 'Lawyer'] })
    await expect(renameWalletKey(summary.id, 1, 'Wallet1')).rejects.toThrow(
      'Another key is already named Wallet1',
    )
    await expect(renameWalletKey(summary.id, 0, 'Cold key')).rejects.toThrow(
      'Key names start with a letter',
    )
    await expect(renameWalletKey(summary.id, 2, 'Extra')).rejects.toThrow(
      'The wallet has no such key',
    )

    await renameWalletKey(summary.id, 0, 'Mine')

    expect((await miniscriptDetails(summary.id)).script).toBe(
      'tr(Mine,and_v(v:pk(Lawyer),older(10)))',
    )
  })

  it('takes the key names the portal gives with its invite link, and keeps them without', async () => {
    const summary = await addRecoveryWallet()
    const inviteLink = `${portalUrl}/#secret`

    const linked = await keepInviteLink(summary, inviteLink, ['Mine', 'Lawyer'])

    expect((await miniscriptDetails(summary.id)).keyNames).toEqual(['Mine', 'Lawyer'])

    await keepInviteLink(linked, inviteLink, null)

    expect(await requireActiveWallet()).toMatchObject({
      inviteLink,
      keyNames: ['Mine', 'Lawyer'],
    })
  })

  it("names a cosigner's key after the Saffron wallet whose recovery phrase derives it", async () => {
    const summary = await addRecoveryWallet()

    await addMnemonicWallet({
      name: 'Cold storage',
      mnemonic: `${'zoo '.repeat(11)}wrong`,
      passphrase: '',
    })

    expect((await miniscriptDetails(summary.id)).keyNames).toEqual(['Wallet1', 'ColdStorage'])
    expect(
      (await openWithSeeds((await exportBackup(summary.id)).contents, 'regtest')).keyNames,
    ).toEqual(['Wallet1', 'ColdStorage'])
  })

  it('warns when this Saffron alone completes a path meant for several signers', async () => {
    const { key } = await miniscriptKey(parentWalletId)
    const summary = await addMiniscriptWallet({
      name: 'Shared',
      parentWalletId,
      text: `wsh(multi(2,${key}/<0;1>/*,${cosigner}/<0;1>/*,${secondCosigner}/<0;1>/*))`,
    })

    expect((await miniscriptDetails(summary.id)).heldPaths).toEqual([])

    await addMnemonicWallet({
      name: 'Cold storage',
      mnemonic: `${'zoo '.repeat(11)}wrong`,
      passphrase: '',
    })

    expect((await miniscriptDetails(summary.id)).heldPaths).toEqual([0])
  })

  it("counts another seed's key at a path Saffron doesn't sign with", async () => {
    const { key } = await miniscriptKey(parentWalletId)
    const cosignerSeed = await mnemonicToSeed(`${'zoo '.repeat(11)}wrong`, '')
    const outsideBip87 = keyExpressionAt(cosignerSeed, "m/48'/1'/0'/2'", networks.regtest)
    const stranger = keyExpressionAt(new Uint8Array(32).fill(3), "m/87'/1'/0'", networks.regtest)
    const summary = await addMiniscriptWallet({
      name: 'Shared',
      parentWalletId,
      text: `wsh(multi(2,${key}/<0;1>/*,${outsideBip87}/<0;1>/*,${stranger}/<0;1>/*))`,
    })

    await addMnemonicWallet({
      name: 'Cold storage',
      mnemonic: `${'zoo '.repeat(11)}wrong`,
      passphrase: '',
    })

    expect((await miniscriptDetails(summary.id)).heldPaths).toEqual([0])
  })

  it('refuses a backup that names other than each key once', async () => {
    const text = await recoveryBackup({ keyNames: ['Cold'] })

    await expect(addMiniscriptWallet({ name: '', parentWalletId, text })).rejects.toThrow(
      "Name each of the wallet's 2 keys",
    )
  })

  // recoveryDescriptor's first key is the seed's own, the key path, and its second a cosigner's.
  it('refuses a backup that names a key as the unspendable key is written, or two keys alike', async () => {
    const unspendable = await recoveryBackup({ keyNames: ['unspendable', 'Cold'] })
    const twice = await recoveryBackup({ keyNames: ['Cold', 'Cold'] })

    await expect(
      addMiniscriptWallet({ name: '', parentWalletId, text: unspendable }),
    ).rejects.toThrow('No key can be named unspendable')
    await expect(addMiniscriptWallet({ name: '', parentWalletId, text: twice })).rejects.toThrow(
      'Two keys are named Cold',
    )
  })

  // A Taproot key path is a spend path of one key. Whoever wrote the backup named that key, and a
  // name like the one the script writes for the unspendable key would make a wallet one stranger
  // spends alone read as a 2-of-3.
  it("says which keys it doesn't hold spend alone now, whatever they are named", async () => {
    const { key } = await miniscriptKey(parentWalletId)
    const stranger = keyExpressionAt(new Uint8Array(32).fill(3), "m/87'/1'/0'", networks.regtest)
    const shared = `multi_a(2,${key}/<0;1>/*,${secondCosigner}/<0;1>/*,${stranger}/<0;1>/*)`
    const takenAlone = await sealedBackup(`tr(${cosigner}/<0;1>/*,${shared})`, {
      ...backupDetails,
      keyNames: ['unspendable_', '', 'Bob', 'Carol'],
    })

    expect((await reviewImport({ parentWalletId, text: takenAlone })).soloKeys).toEqual([
      { position: 0, paths: [waitsForNothing] },
    ])

    const summary = await addMiniscriptWallet({ name: '', parentWalletId, text: takenAlone })

    expect((await miniscriptDetails(summary.id)).soloKeys).toEqual([
      { position: 0, paths: [waitsForNothing] },
    ])
  })

  // Whoever chose a hash lock's digest knows its secret, and a wait can be a single block: neither
  // keeps a key from spending alone, whatever it is named.
  it("says a key it doesn't hold spends alone with a secret, after a wait, or both", async () => {
    const digest = sha256Hex('07'.repeat(32))

    expect(await reviewLeaf(`sha256(${digest})`)).toMatchObject({
      problem: null,
      soloKeys: [{ position: 1, paths: [{ ...waitsForNothing, hashLocks: 1 }] }],
    })
    expect((await reviewLeaf('older(1)')).soloKeys).toEqual([
      { position: 1, paths: [{ ...waitsForNothing, older: 1 }] },
    ])
    expect((await reviewLeaf(`and_v(v:sha256(${digest}),older(144))`)).soloKeys).toEqual([
      { position: 1, paths: [{ ...waitsForNothing, older: 144, hashLocks: 1 }] },
    ])
  })

  // A block height that has passed is no lock, though its path still reads as one; one still to
  // come is said with the key. The chain is at block 200.
  it("says a key it doesn't hold spends alone after a block height, or now once it has passed", async () => {
    expect((await reviewLeaf('after(100)')).soloKeys).toEqual([
      { position: 1, paths: [waitsForNothing] },
    ])
    expect((await reviewLeaf('after(1000)')).soloKeys).toEqual([
      { position: 1, paths: [{ ...waitsForNothing, after: 1_000 }] },
    ])
  })

  it('says each path a key spends alone along, or only that it spends alone now', async () => {
    const { key } = await miniscriptKey(parentWalletId)
    const heir = `${cosigner}/<0;1>/*`
    const leaves = (height: number) =>
      `tr(${key}/<0;1>/*,{and_v(v:pk(${heir}),after(${height})),and_v(v:pk(${heir}),older(10))})`

    expect((await reviewImport({ parentWalletId, text: leaves(1_000) })).soloKeys).toEqual([
      {
        position: 1,
        paths: [
          { ...waitsForNothing, after: 1_000 },
          { ...waitsForNothing, older: 10 },
        ],
      },
    ])
    expect((await reviewImport({ parentWalletId, text: leaves(100) })).soloKeys).toEqual([
      { position: 1, paths: [waitsForNothing] },
    ])
  })

  // Details reads no chain: a block height reads as still to come until the wallet's own read
  // shows the chain past it.
  it("says in Details what a key it doesn't hold waits for, holding a height to the last read", async () => {
    const { key } = await miniscriptKey(parentWalletId)
    const digest = sha256Hex('07'.repeat(32))
    const summary = await addMiniscriptWallet({
      name: '',
      parentWalletId,
      text: `tr(${key}/<0;1>/*,{and_v(v:pk(${cosigner}/<0;1>/*),sha256(${digest})),and_v(v:pk(${secondCosigner}/<0;1>/*),after(100))})`,
    })

    expect((await miniscriptDetails(summary.id)).soloKeys).toEqual([
      { position: 1, paths: [{ ...waitsForNothing, hashLocks: 1 }] },
      { position: 2, paths: [{ ...waitsForNothing, after: 100 }] },
    ])

    await syncActiveWallet()

    expect((await miniscriptDetails(summary.id)).soloKeys).toEqual([
      { position: 1, paths: [{ ...waitsForNothing, hashLocks: 1 }] },
      { position: 2, paths: [waitsForNothing] },
    ])
  })

  // A path that needs no signature would let anyone spend once it has waited, or with its secret,
  // and no review lists it: the engine refuses such a wallet before any review.
  it('refuses a wallet with a path that needs no signature, only a secret or a wait', async () => {
    const { key } = await miniscriptKey(parentWalletId)
    const digest = sha256Hex('07'.repeat(32))
    const own = `${key}/<0;1>/*`

    for (const text of [
      `tr(${own},sha256(${digest}))`,
      `tr(${own},older(10))`,
      `tr(${own},or_d(pk(${cosigner}/<0;1>/*),sha256(${digest})))`,
      `wsh(or_d(pk(${own}),sha256(${digest})))`,
      `wsh(or_d(pk(${own}),older(10)))`,
    ]) {
      await expect(reviewImport({ parentWalletId, text })).rejects.toThrow(
        'All spend paths must require a signature',
      )
    }
  })

  // A backup found on chain is shown this way before it is restored: anyone who knows one of the
  // wallet's keys can write one this seed opens.
  it('reviews a backup as it would add it, and adds nothing', async () => {
    const { key } = await miniscriptKey(parentWalletId)
    const text = await recoveryBackup({ keyNames: ['', 'Lawyer'] })
    const review = await reviewImport({ parentWalletId, text })

    expect(review).toMatchObject({ name: 'Vault', ownKeys: [0], heldPaths: [], problem: null })
    expect(review.keys).toMatchObject([
      { name: 'Wallet1', expression: key },
      { name: 'Lawyer', expression: cosigner },
    ])
    expect(review.paths).toHaveLength(2)
    expect(review.addresses.ordinals).toBe(receiveAddress(recoveryDescriptor(key), 0))
    expect((await requireActiveWallet()).id).toBe(parentWalletId)

    await addMiniscriptWallet({ name: '', parentWalletId, text })

    expect((await reviewImport({ parentWalletId, text })).problem).toBe(
      'This wallet is already added as Vault',
    )
  })

  it('reviews a backup under a seed that holds none of its keys as one it would refuse', async () => {
    const text = await recoveryBackup({})
    const other = await addMnemonicWallet({
      name: 'Savings',
      mnemonic: 'legal winner thank year wave sausage worth useful legal winner thank yellow',
      passphrase: '',
    })

    expect(await reviewImport({ parentWalletId: other.id, text })).toMatchObject({
      ownKeys: [],
      heldKeys: [0],
      problem: "None of this wallet's keys belong to this recovery phrase",
    })
  })

  // Names can't say whose a key is: the backup's writer chose them. So the name of any recovery
  // phrase wallet in Saffron stays off a key none of them holds, and the review marks held keys.
  it("shows a key a backup names after another of Saffron's wallets as unnamed, and marks the held one", async () => {
    await addMnemonicWallet({
      name: 'Savings',
      mnemonic: 'legal winner thank year wave sausage worth useful legal winner thank yellow',
      passphrase: '',
    })

    const text = await recoveryBackup({ keyNames: ['', 'savings'] })
    const review = await reviewImport({ parentWalletId, text })
    const summary = await addMiniscriptWallet({ name: '', parentWalletId, text })

    expect(review.keys.map((key) => key.name)).toEqual(['Wallet1', 'Key B'])
    expect(review.heldKeys).toEqual([0])
    expect((await miniscriptDetails(summary.id)).keyNames).toEqual(['Wallet1', 'Key B'])
    await expect(renameWalletKey(summary.id, 1, 'Savings_2')).rejects.toThrow(
      'Savings_2 reads as one of your wallets',
    )
    await renameWalletKey(summary.id, 1, 'Lawyer')

    expect((await miniscriptDetails(summary.id)).keyNames).toEqual(['Wallet1', 'Lawyer'])
  })

  it("shows a cosigner's key a backup names after this seed's wallet as unnamed", async () => {
    const text = await recoveryBackup({ keyNames: ['', 'Wallet1'] })
    const summary = await addMiniscriptWallet({ name: '', parentWalletId, text })

    expect((await miniscriptDetails(summary.id)).keyNames).toEqual(['Wallet1', 'Key B'])
  })
})

describe('coins', () => {
  it('syncs coins as script spends and protects the ordinals address', async () => {
    const record = await addedWallet(recoveryDescriptor((await miniscriptKey(parentWalletId)).key))

    chain.fund(receiveAddress(record.descriptor, 0), 10_000n)
    chain.fund(receiveAddress(record.descriptor, 1), 50_000n)
    chain.fund(receiveAddress(record.descriptor, 0, 'change'), 20_000n)

    const { snapshot, utxos } = await syncActiveWallet()

    expect(snapshot.balances).toMatchObject({ available: '70000', protected: '10000' })
    expect(utxos.map((utxo) => utxo.spend)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'script', chain: 'receive', index: 1, path: null }),
        expect.objectContaining({ kind: 'script', chain: 'change', index: 0, path: null }),
      ]),
    )
  })

  it('has one ordinals address, since the receive index after it is its first payment address', async () => {
    const record = await addedWallet(recoveryDescriptor((await miniscriptKey(parentWalletId)).key))
    const addresses = await walletAddresses(record, networks.regtest)

    chain.fund(receiveAddress(record.descriptor, 1), 50_000n)

    const { snapshot, used } = await syncActiveWallet()

    expect(addresses.ordinalsChain).toBe(false)
    expect(addresses.ordinals(0).address).toBe(receiveAddress(record.descriptor, 0))
    expect(() => addresses.ordinals(1)).toThrow('no ordinals address at index 1')
    expect(used).toMatchObject({ receive: [0], change: [], ordinals: [] })
    expect(snapshot.utxos).toMatchObject([{ role: 'receive', protectionReasons: [] }])
  })
})

describe('spending alone', () => {
  it("spends the key path with the seed's key, and refuses paths it can't complete", async () => {
    const record = await addedWallet(recoveryDescriptor((await miniscriptKey(parentWalletId)).key))
    const keyPath = pathIndexOf(record, 'key')

    chain.fund(receiveAddress(record.descriptor, 1), 50_000n)
    await syncActiveWallet()

    expect(await spendOptions()).toEqual({
      options: [
        {
          pathIndex: keyPath,
          signatureCount: 1,
          older: null,
          after: null,
          hashes: [],
          inputSize: 58,
          ready: '50000',
          waiting: '0',
        },
      ],
      cosigned: [],
      cosigns: false,
    })
    await expect(send('10000')).rejects.toThrow(choosePathMessage)
    await expect(send('10000', pathIndexOf(record, 'leaf'))).rejects.toThrow(notSoloMessage)

    const preview = await send('10000', keyPath)
    const transaction = await broadcastOf(preview.planId)

    expect(preview.spendPath).toEqual({ signatureCount: 1, older: null, after: null, hashes: [] })
    expect(transaction.getInput(0).sequence).toBe(0xfffffffd)
    expect(transaction.getInput(0).finalScriptWitness).toHaveLength(1)
    expect(transaction.vsize).toBeLessThanOrEqual(preview.virtualSize)
  })

  it('waits for a relative timelock, then spends along its leaf', async () => {
    const { key } = await miniscriptKey(parentWalletId)
    const record = await addedWallet(
      `tr(${cosigner}/<0;1>/*,and_v(v:pk(${key}/<0;1>/*),older(10)))`,
    )
    const leaf = pathIndexOf(record, 'leaf')

    chain.fund(receiveAddress(record.descriptor, 1), 50_000n)
    await syncActiveWallet()

    expect((await spendOptions())?.options).toEqual([
      expect.objectContaining({ pathIndex: leaf, older: 10, ready: '0', waiting: '50000' }),
    ])
    expect(await miniscriptDetails(record.id)).toMatchObject({
      policySummary: 'Solo after ~100 minutes · Taproot',
      signs: true,
    })
    await expect(send('10000', leaf)).rejects.toThrow('Insufficient funds')

    for (let block = 1; block < 10; block += 1) chain.mine()
    await syncActiveWallet()

    const preview = await send('10000', leaf)
    const transaction = await broadcastOf(preview.planId)

    expect(preview.spendPath).toEqual({ signatureCount: 1, older: 10, after: null, hashes: [] })
    expect(transaction.getInput(0).sequence).toBe(10)
    expect(transaction.getInput(0).finalScriptWitness).toHaveLength(3)
    expect(transaction.vsize).toBeLessThanOrEqual(preview.virtualSize)
  })

  it('speeds up a coin coming in only along a path an unconfirmed coin can take', async () => {
    const { key } = await miniscriptKey(parentWalletId)
    const record = await addedWallet(
      `tr(${cosigner}/<0;1>/*,and_v(v:pk(${key}/<0;1>/*),older(10)))`,
    )

    const aged = chain.fund(receiveAddress(record.descriptor, 1), 50_000n)

    mineBlocks(10)

    const fresh = chain.fund(receiveAddress(record.descriptor, 3), 50_000n)
    const txid = chain.payInMempool(
      chain.fund(externalAddress, 20_000n),
      receiveAddress(record.descriptor, 2),
    )
    const { snapshot } = await syncActiveWallet()

    expect(snapshot.activity.find((entry) => entry.txid === txid)?.bump).toBeNull()
    expect(snapshot.utxos.filter((utxo) => utxo.plain).map((utxo) => utxo.outpoint)).toEqual([aged])
    expect(snapshot.utxos.some((utxo) => utxo.outpoint === fresh)).toBe(true)
    await expect(
      prepareChild({ txid, feeRate: 20, pathIndex: pathIndexOf(record, 'leaf'), preimages: [] }),
    ).rejects.toThrow(pathMissesCoinMessage)
  })

  it('offers no child and combines no coins when the seed completes no path alone', async () => {
    const { key } = await miniscriptKey(parentWalletId)
    const record = await addedWallet(
      `tr(${cosigner}/<0;1>/*,and_v(v:pk(${key}/<0;1>/*),pk(${secondCosigner}/<0;1>/*)))`,
    )

    chain.fund(receiveAddress(record.descriptor, 1), 50_000n)
    chain.fund(receiveAddress(record.descriptor, 3), 50_000n)

    const txid = chain.payInMempool(
      chain.fund(externalAddress, 20_000n),
      receiveAddress(record.descriptor, 2),
    )
    const { snapshot } = await syncActiveWallet()

    expect(snapshot.activity.find((entry) => entry.txid === txid)?.bump).toBeNull()
    expect(snapshot.utxos.filter((utxo) => utxo.plain)).toEqual([])
  })

  it('counts a time-based relative lock from the median time before the coin confirmed', async () => {
    const { key } = await miniscriptKey(parentWalletId)
    const older = relativeTimeFlag + 2
    const record = await addedWallet(
      `tr(${cosigner}/<0;1>/*,and_v(v:pk(${key}/<0;1>/*),older(${older})))`,
    )
    const leaf = pathIndexOf(record, 'leaf')

    chain.fund(receiveAddress(record.descriptor, 1), 50_000n)
    await syncActiveWallet()

    expect((await spendOptions())?.options).toEqual([
      expect.objectContaining({ pathIndex: leaf, older, ready: '0', waiting: '50000' }),
    ])

    chain.mine()
    await syncActiveWallet()

    const transaction = await broadcastOf((await send('10000', leaf)).planId)

    expect(transaction.getInput(0).sequence).toBe(older)
  })

  it('waits for an absolute date until the median time past is beyond it', async () => {
    const { key } = await miniscriptKey(parentWalletId)
    const after = medianTimeAt(chain.tipHeight()) + 300
    const record = await addedWallet(
      `tr(${cosigner}/<0;1>/*,and_v(v:pk(${key}/<0;1>/*),after(${after})))`,
    )
    const leaf = pathIndexOf(record, 'leaf')

    chain.fund(receiveAddress(record.descriptor, 1), 50_000n)
    await syncActiveWallet()

    expect((await spendOptions())?.options).toEqual([
      expect.objectContaining({ pathIndex: leaf, after, ready: '0', waiting: '50000' }),
    ])

    chain.mine()
    await syncActiveWallet()

    const transaction = await broadcastOf((await send('10000', leaf)).planId)

    expect(transaction.lockTime).toBe(after)
  })

  // Send reads the paths again every few seconds. Naming a path's cosigners reads every recovery
  // phrase Saffron holds, which a wallet with no such path has no names to show for.
  it('reads no recovery phrase to list the paths of a wallet with none to cosign', async () => {
    const { key } = await miniscriptKey(parentWalletId)
    const record = await addedWallet(`tr(${cosigner}/<0;1>/*,pk(${key}/<0;1>/*))`)

    chain.fund(receiveAddress(record.descriptor, 1), 50_000n)
    await syncActiveWallet()

    const reads = vi.spyOn(fakeBrowser.storage.local, 'get')
    const choices = await spendOptions()
    const read = reads.mock.calls.map(([keys]) => keys)

    reads.mockRestore()

    expect(choices?.options).toHaveLength(1)
    expect(choices?.cosigned).toEqual([])
    expect(read).not.toContain(localKeys.walletSecret(parentWalletId))
  })

  it('lists the paths the seed signs but needs cosigners for', async () => {
    const { key } = await miniscriptKey(parentWalletId)
    const record = await addedWallet(
      `tr(${cosigner}/<0;1>/*,and_v(v:pk(${key}/<0;1>/*),and_v(v:pk(${secondCosigner}/<0;1>/*),older(10))))`,
    )

    // The key beside the seed's on that path goes by its letter, since nobody named it. The
    // wallet isn't at a portal yet, so the default one is where the path continues.
    const signers = {
      pathIndex: pathIndexOf(record, 'leaf'),
      signatureCount: 1,
      cosignerSignatures: 1,
      cosigners: 'Key C',
      portal: { origin: portalUrl, shared: false },
      older: 10,
      after: null,
      hashes: [],
    }

    chain.fund(receiveAddress(record.descriptor, 1), 50_000n)
    await syncActiveWallet()

    expect(await spendOptions()).toEqual({
      options: [],
      cosigned: [{ ...signers, ready: '0', waiting: '50000' }],
      cosigns: true,
    })

    for (let block = 1; block < 10; block += 1) chain.mine()
    await syncActiveWallet()

    expect((await spendOptions())?.cosigned).toEqual([{ ...signers, ready: '50000', waiting: '0' }])

    await keepInviteLink(record, 'http://localhost:5174/#secret', null)
    expect((await spendOptions())?.cosigned[0]?.portal).toEqual({
      origin: 'http://localhost:5174',
      shared: true,
    })

    // Refresh, Combine coins and a fee bump list only the paths the seed completes alone, so they
    // learn just that it signs others: nobody is named, no recovery phrase is read to name anyone,
    // and no path's coins are added up.
    const reads = vi.spyOn(fakeBrowser.storage.local, 'get')
    const unlisted = await spendOptions(false)
    const read = reads.mock.calls.map(([keys]) => keys)

    reads.mockRestore()

    expect(unlisted).toEqual({ options: [], cosigned: [], cosigns: true })
    expect(read).not.toContain(localKeys.walletSecret(parentWalletId))
    expect((await syncActiveWallet()).snapshot.miniscriptPolicy).toEqual({
      summary: '2 spend paths · Taproot · Cosigned',
      canSpendAlone: false,
      cosigns: true,
    })
  })

  // The engine finalizes no path whose signature a preimage could stand in for, and the seed's key
  // is on that path alone.
  it('says the seed signs nothing when its only path is one the engine can finalize no spend along', async () => {
    const { key } = await miniscriptKey(parentWalletId)
    const digest = sha256Hex('07'.repeat(32))

    const record = await addedWallet(
      `tr(${cosigner}/<0;1>/*,and_v(v:pk(${secondCosigner}/<0;1>/*),or_d(pk(${key}/<0;1>/*),sha256(${digest}))))`,
    )

    expect(await spendOptions()).toEqual({ options: [], cosigned: [], cosigns: false })
    expect((await miniscriptDetails(record.id)).signs).toBe(false)
    expect((await syncActiveWallet()).snapshot.miniscriptPolicy).toEqual({
      summary: "3 spend paths · Taproot · Can't sign",
      canSpendAlone: false,
      cosigns: false,
    })
  })

  it('spends a wsh wallet with its previous transaction', async () => {
    const { key } = await miniscriptKey(parentWalletId)
    const record = await addedWallet(
      `wsh(or_d(pk(${key}/<0;1>/*),and_v(v:pk(${cosigner}/<0;1>/*),older(10))))`,
    )
    const [solo] = (await spendOptions())?.options ?? []

    chain.fund(receiveAddress(record.descriptor, 1), 50_000n)
    await syncActiveWallet()

    const preview = await send('10000', solo?.pathIndex ?? null)
    const transaction = await broadcastOf(preview.planId)

    expect(transaction.getInput(0).finalScriptWitness).toHaveLength(2)
    expect(transaction.vsize).toBeLessThanOrEqual(preview.virtualSize)
  })

  it("refuses to sign a wsh coin whose funding transaction Esplora didn't send", async () => {
    const { key } = await miniscriptKey(parentWalletId)
    const record = await addedWallet(
      `wsh(or_d(pk(${key}/<0;1>/*),and_v(v:pk(${cosigner}/<0;1>/*),older(10))))`,
    )
    const [solo] = (await spendOptions())?.options ?? []
    const [fundingTxid = ''] = chain.fund(receiveAddress(record.descriptor, 1), 50_000n).split(':')

    chain.blankTransactionHex(fundingTxid)
    await syncActiveWallet()

    const preview = await send('10000', solo?.pathIndex ?? null)

    await expect(confirmSend(preview.planId)).rejects.toThrow(
      'Esplora returned an invalid transaction',
    )
  })

  it('refuses to sign a wsh coin whose funding transaction pays other than Esplora lists', async () => {
    const { key } = await miniscriptKey(parentWalletId)
    const record = await addedWallet(
      `wsh(or_d(pk(${key}/<0;1>/*),and_v(v:pk(${cosigner}/<0;1>/*),older(10))))`,
    )
    const [solo] = (await spendOptions())?.options ?? []

    chain.misstateValue(chain.fund(receiveAddress(record.descriptor, 1), 50_000n), 60_000n)
    await syncActiveWallet()

    const preview = await send('10000', solo?.pathIndex ?? null)

    await expect(confirmSend(preview.planId)).rejects.toThrow(
      "isn't what its previous transaction pays",
    )
  })

  it('sends an inscription from the ordinals address, and waits for its timelock', async () => {
    const { key } = await miniscriptKey(parentWalletId)
    const record = await addedWallet(recoveryDescriptor(key))
    const inscription = `${'ab'.repeat(32)}i0`

    chain.inscribe(chain.fund(receiveAddress(record.descriptor, 0), 10_000n), inscription)
    chain.fund(receiveAddress(record.descriptor, 1), 50_000n)
    await syncActiveWallet()

    const preview = await prepareInscriptionSend({
      inscriptionId: inscription,
      recipient: externalAddress,
      feeRate: 1,
      pathIndex: pathIndexOf(record, 'key'),
      preimages: [],
    })
    const transaction = await broadcastOf(preview.planId)

    expect(transaction.getOutput(0).amount).toBe(10_000n)
    expect(transaction.inputsLength).toBe(2)

    const { key: laterKey } = await miniscriptKey(parentWalletId)
    const delayed = await addedWallet(
      `tr(${cosigner}/<0;1>/*,and_v(v:pk(${laterKey}/<0;1>/*),older(10)))`,
    )
    const delayedInscription = `${'cd'.repeat(32)}i0`

    chain.inscribe(chain.fund(receiveAddress(delayed.descriptor, 0), 10_000n), delayedInscription)
    await syncActiveWallet()

    await expect(
      prepareInscriptionSend({
        inscriptionId: delayedInscription,
        recipient: externalAddress,
        feeRate: 1,
        pathIndex: pathIndexOf(delayed, 'leaf'),
        preimages: [],
      }),
    ).rejects.toThrow(inscriptionSendMessages.timelocked)
  })

  it('warns before a relative lock opens, and refreshes the coins to the next change address', async () => {
    const record = await addedWallet(recoveryDescriptor((await miniscriptKey(parentWalletId)).key))
    const keyPath = pathIndexOf(record, 'key')

    chain.fund(receiveAddress(record.descriptor, 1), 50_000n)
    expect((await syncActiveWallet()).snapshot.refresh).toBeNull()
    mineBlocks(8)

    const { snapshot } = await syncActiveWallet()

    expect(snapshot.refresh).toEqual({
      value: '50000',
      coinCount: 1,
      keptCount: 0,
      soonest: { kind: 'blocks', blocks: 1 },
      pathIndex: keyPath,
      holdsRefreshKey: true,
    })
    expect(snapshot.utxos.map((utxo) => utxo.opensIn)).toEqual([{ kind: 'blocks', blocks: 1 }])
    expect(snapshot.utxos.map((utxo) => utxo.openingDue)).toEqual([true])

    const dueOutpoint = snapshot.utxos[0]?.outpoint as string
    await applyLockToSnapshot(record, 'regtest', [dueOutpoint])
    const snapshotKey = sessionKeys.snapshot(record.id, 'regtest')
    const patched = (await fakeBrowser.storage.session.get(snapshotKey))[snapshotKey] as
      | WalletSnapshot
      | undefined
    expect(patched?.refresh?.keptCount).toBe(1)

    await syncActiveWallet()
    const preview = await prepareRefresh({ feeRate: 1, pathIndex: keyPath })

    expect(preview.outputs.map((output) => output.address)).toEqual([
      receiveAddress(record.descriptor, 0, 'change'),
    ])
    expect((await broadcastOf(preview.planId)).inputsLength).toBe(1)
    expect(await activeAccountState()).toMatchObject({ reservedChangeIndex: 0 })
  })

  it('leaves a refresh the seed cannot make alone to the portal', async () => {
    const { key } = await miniscriptKey(parentWalletId)
    const record = await addedWallet(
      `tr(${cosigner}/<0;1>/*,and_v(v:pk(${key}/<0;1>/*),older(10)))`,
    )

    chain.fund(receiveAddress(record.descriptor, 1), 50_000n)
    mineBlocks(8)

    expect((await syncActiveWallet()).snapshot.refresh).toMatchObject({
      coinCount: 1,
      pathIndex: null,
      holdsRefreshKey: false,
    })
  })

  it('refreshes only along a path without a wait', async () => {
    const { key } = await miniscriptKey(parentWalletId)
    const record = await addedWallet(
      recoveryDescriptor(key, keyExpressionAt(ownSeed, "m/87'/1'/7'", networks.regtest)),
    )

    chain.fund(receiveAddress(record.descriptor, 1), 50_000n)
    await syncActiveWallet()

    await expect(
      prepareRefresh({ feeRate: 1, pathIndex: pathIndexOf(record, 'leaf') }),
    ).rejects.toThrow(notRefreshPathMessage)
  })

  it('spends a hash leaf with its secret, and refuses a missing or wrong one', async () => {
    const secret = '07'.repeat(32)
    const digest = sha256Hex(secret)
    const { key } = await miniscriptKey(parentWalletId)
    const record = await addedWallet(
      `tr(${cosigner}/<0;1>/*,{and_v(v:pk(${key}/<0;1>/*),sha256(${digest})),pk(${key}/<0;1>/*)})`,
    )
    const hashPath = pathIndexOf(record, 'leaf')
    const offered = ((await spendOptions())?.options ?? []).map((option) => option.pathIndex)

    expect(offered).toEqual([hashPath, hashPath + 1])

    chain.fund(receiveAddress(record.descriptor, 1), 50_000n)
    await syncActiveWallet()

    await expect(send('10000', hashPath)).rejects.toThrow(
      `This spend needs the secret for sha256(${digest})`,
    )
    await expect(send('10000', hashPath, ['08'.repeat(32)])).rejects.toThrow(
      "A secret doesn't match any hash lock on this path",
    )

    const preview = await send('10000', hashPath, [secret])
    const transaction = await broadcastOf(preview.planId)

    expect(preview.spendPath?.hashes).toEqual([{ kind: 'sha256', digest }])
    expect(transaction.getInput(0).finalScriptWitness?.map((item) => hex.encode(item))).toContain(
      secret,
    )
    expect(transaction.vsize).toBeLessThanOrEqual(preview.virtualSize)
  })

  it("doesn't offer signers a hash lock beside them could replace", async () => {
    const digest = sha256Hex('07'.repeat(32))
    const { key: first } = await miniscriptKey(parentWalletId)
    const second = keyExpressionAt(ownSeed, "m/87'/1'/7'", networks.regtest)
    const record = await addedWallet(
      `tr(${cosigner}/<0;1>/*,and_v(v:pk(${first}/<0;1>/*),or_d(pk(${second}/<0;1>/*),sha256(${digest}))))`,
    )
    const analysis = analyzeWallet(record.descriptor, 'regtest')
    const offered = ((await spendOptions())?.options ?? []).map(
      (option) => analysis.paths[option.pathIndex],
    )

    expect(analysis.paths).toHaveLength(3)
    expect(offered).toEqual([expect.objectContaining({ hashes: [{ kind: 'sha256', digest }] })])
  })
})

function sha256Hex(secretHex: string): string {
  return createHash('sha256').update(hex.decode(secretHex)).digest('hex')
}

async function addedWallet(text: string): Promise<MiniscriptWalletRecord> {
  await addMiniscriptWallet({ name: '', parentWalletId, text })

  const record = await requireActiveWallet()

  if (record.kind !== 'miniscript') throw new Error('Expected a miniscript wallet')

  return record
}

function pathIndexOf(record: MiniscriptWalletRecord, kind: SpendBranch['kind']): number {
  return analyzeWallet(record.descriptor, 'regtest').paths.findIndex(
    (path) => path.branch.kind === kind,
  )
}

async function broadcastOf(planId: string): Promise<Transaction> {
  let broadcastHex = ''

  chain.replyToBroadcast((transactionHex) => {
    broadcastHex = transactionHex

    return acceptedBroadcast(transactionHex)
  })
  await confirmSend(planId)

  return Transaction.fromRaw(hex.decode(broadcastHex))
}
