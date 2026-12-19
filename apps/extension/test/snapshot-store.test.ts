import { sealJson } from '@saffron/vault'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import { handlers } from '../src/background/handlers'
import { appState } from '../src/background/services/app-state'
import { lock, requireSession, unlock } from '../src/background/services/session'
import { syncActiveWallet } from '../src/background/services/sync'
import { resetVault } from '../src/background/services/vault-reset'
import {
  addPrivateKeyWallet,
  removeWallet,
  requireActiveWallet,
  selectWallet,
} from '../src/background/services/wallets'
import { keptSnapshotCharacters, storeSnapshot } from '../src/background/state/snapshot-store'
import { hasCachedWalletState } from '../src/background/state/state-store'
import { readStorage } from '../src/background/storage/extension-storage'
import { localKeys, sessionKeys } from '../src/shared/storage-keys'
import { snapshotFormat, type WalletSnapshot } from '../src/shared/wallet-types'
import type { FakeChain } from './fake-chain'
import { paymentAddress, restartBrowser, startWallet, vaultPassword } from './service-setup'

let chain: FakeChain

beforeEach(async () => {
  chain = await startWallet()
  chain.fund(await paymentAddress('receive', 0), 50_000n)
})

afterEach(() => {
  vi.restoreAllMocks()
})

// How often session storage was asked for the wallet's snapshot, by its key or with everything.
function snapshotReads(walletId: string, reads: { mock: { calls: unknown[][] } }): number {
  const key = sessionKeys.snapshot(walletId, 'regtest')

  return reads.mock.calls.filter(([keys]) => keys == null || [keys].flat().includes(key)).length
}

function sessionSnapshot(walletId: string): Promise<WalletSnapshot | null> {
  return readStorage<WalletSnapshot>('session', sessionKeys.snapshot(walletId, 'regtest'))
}

function sealedSnapshot(walletId: string): Promise<unknown> {
  return readStorage('local', localKeys.sealedSnapshot(walletId, 'regtest'))
}

async function addSyncedWallet(privateKeyByte: number): Promise<string> {
  const { id } = await addPrivateKeyWallet({
    name: '',
    privateKey: privateKeyByte.toString(16).padStart(64, '0'),
    scriptType: 'p2wpkh',
  })

  await syncActiveWallet()

  return id
}

describe('kept snapshots', () => {
  it('show the last balances once unlocked after a browser restart, sealed meanwhile', async () => {
    const walletId = (await requireActiveWallet()).id
    const { snapshot } = await syncActiveWallet()

    expect(JSON.stringify(await sealedSnapshot(walletId))).not.toContain(snapshot.utxos[0]?.address)

    await restartBrowser()

    expect((await appState()).activeWalletId).toBeNull()
    expect(await sessionSnapshot(walletId)).toBeNull()

    await unlock(vaultPassword)
    await appState()

    expect(await sessionSnapshot(walletId)).toEqual(snapshot)
  })

  it('are never read by the service worker for app.state once session storage holds them, and never cross state/unlock/select replies', async () => {
    const walletId = (await requireActiveWallet()).id

    await syncActiveWallet()
    await lock()

    const reads = vi.spyOn(fakeBrowser.storage.session, 'get')
    const unlocked = await handlers['vault.unlock']({ password: vaultPassword })

    expect('snapshot' in unlocked).toBe(false)

    const state = await appState()

    expect(state.activeWalletId).toBe(walletId)
    expect('snapshot' in state).toBe(false)
    expect(snapshotReads(walletId, reads)).toBe(0)

    const selected = await handlers['wallet.select']({ walletId })

    expect('snapshot' in selected).toBe(false)
    expect(await sessionSnapshot(walletId)).not.toBeNull()
  })

  it('answers app.state locked if lock() completes while snapshot restoration is running', async () => {
    const walletId = (await requireActiveWallet()).id

    await syncActiveWallet()
    await restartBrowser()
    await unlock(vaultPassword)

    const originalSet = fakeBrowser.storage.session.set.bind(fakeBrowser.storage.session)
    let enteredRestore = () => {}
    const restoreEntered = new Promise<void>((resolve) => {
      enteredRestore = resolve
    })
    let releaseRestore = () => {}
    const restoreBlocked = new Promise<void>((resolve) => {
      releaseRestore = resolve
    })

    vi.spyOn(fakeBrowser.storage.session, 'set').mockImplementation(async (items) => {
      if (Object.hasOwn(items, sessionKeys.snapshot(walletId, 'regtest'))) {
        enteredRestore()
        await restoreBlocked
      }

      return originalSet(items)
    })

    const reading = appState()

    await restoreEntered
    await lock()
    releaseRestore()

    const answered = await reading

    expect(answered.vault.unlocked).toBe(false)
    expect(answered.activeWalletId).toBeNull()
    expect(answered.wallets).toEqual([])
  })

  it('answers app.state locked without caching erased state when resetVault lands mid-read', async () => {
    await lock()
    await unlock(vaultPassword)

    const originalGet = fakeBrowser.storage.local.get.bind(fakeBrowser.storage.local)
    let enteredRead = () => {}
    const readEntered = new Promise<void>((resolve) => {
      enteredRead = resolve
    })
    let releaseRead = () => {}
    const readBlocked = new Promise<void>((resolve) => {
      releaseRead = resolve
    })
    let held = false

    vi.spyOn(fakeBrowser.storage.local, 'get').mockImplementation(async (keys) => {
      const result = await originalGet(keys)
      if (
        !held &&
        Array.isArray(keys) &&
        (keys as readonly string[]).includes(localKeys.walletState)
      ) {
        held = true
        enteredRead()
        await readBlocked
      }
      return result
    })

    const reading = appState()

    await readEntered
    await resetVault()
    releaseRead()

    const answered = await reading

    expect(answered.vault.unlocked).toBe(false)
    expect(hasCachedWalletState()).toBe(false)
  })

  it('keep every wallet synced, however many, for a switch back', async () => {
    const first = (await requireActiveWallet()).id

    await syncActiveWallet()

    const others = [
      await addSyncedWallet(1),
      await addSyncedWallet(2),
      await addSyncedWallet(3),
      await addSyncedWallet(4),
    ]

    for (const kept of [first, ...others]) {
      expect(await sessionSnapshot(kept)).not.toBeNull()
      expect(await sealedSnapshot(kept)).not.toBeNull()
    }

    await selectWallet(first)

    expect((await appState()).activeWalletId).toBe(first)
    expect((await sessionSnapshot(first))?.walletId).toBe(first)
  })

  it('drop the ones synced longest ago once they no longer fit together', async () => {
    const first = (await requireActiveWallet()).id
    const second = await addSyncedWallet(1)
    const half = 'x'.repeat(keptSnapshotCharacters / 2)

    await fakeBrowser.storage.session.set({
      [sessionKeys.snapshot(first, 'regtest')]: {
        ...(await sessionSnapshot(first)),
        syncedAt: 1,
        filler: half,
      },
      [sessionKeys.snapshot(second, 'regtest')]: {
        ...(await sessionSnapshot(second)),
        syncedAt: 2,
        filler: half,
      },
    })

    const third = await addSyncedWallet(2)

    expect(await sessionSnapshot(first)).toBeNull()
    expect(await sealedSnapshot(first)).toBeNull()

    for (const kept of [second, third]) expect(await sessionSnapshot(kept)).not.toBeNull()
  })

  it("keep only a wallet's own snapshot when another wouldn't fit beside it", async () => {
    const first = (await requireActiveWallet()).id
    const second = await addSyncedWallet(1)

    await fakeBrowser.storage.session.set({
      [sessionKeys.snapshot(second, 'regtest')]: {
        ...(await sessionSnapshot(second)),
        filler: 'x'.repeat(keptSnapshotCharacters),
      },
    })
    await selectWallet(first)
    await syncActiveWallet()

    expect(await sessionSnapshot(second)).toBeNull()
    expect(await sessionSnapshot(first)).not.toBeNull()
  })

  it('are sealed again only when a sync finds more than a new sync time', async () => {
    const walletId = (await requireActiveWallet()).id
    const { snapshot } = await syncActiveWallet()
    const sealed = await sealedSnapshot(walletId)

    await storeSnapshot({ ...snapshot, syncedAt: snapshot.syncedAt + 1 }, [walletId])

    expect(await sealedSnapshot(walletId)).toEqual(sealed)
    expect((await sessionSnapshot(walletId))?.syncedAt).toBe(snapshot.syncedAt + 1)

    await storeSnapshot({ ...snapshot, utxos: [] }, [walletId])

    expect(await sealedSnapshot(walletId)).not.toEqual(sealed)
  })

  it('stay in session storage only when one is too large to seal', async () => {
    const walletId = (await requireActiveWallet()).id
    const { snapshot } = await syncActiveWallet()
    const large = { ...snapshot, filler: 'x'.repeat(keptSnapshotCharacters) } as WalletSnapshot

    await storeSnapshot(large, [walletId])

    expect(await sessionSnapshot(walletId)).toEqual(large)
    expect(await sealedSnapshot(walletId)).toBeNull()
  })

  it('try the restore again after one fails', async () => {
    const walletId = (await requireActiveWallet()).id
    const { snapshot } = await syncActiveWallet()
    const key = localKeys.sealedSnapshot(walletId, 'regtest')
    const sealed = await sealedSnapshot(walletId)

    await restartBrowser()
    await unlock(vaultPassword)

    const session = await requireSession()

    await fakeBrowser.storage.local.set({
      [key]: await sealJson(session.dataKey, session.vaultId, 'another purpose', {}),
    })

    await expect(appState()).rejects.toThrow()

    await fakeBrowser.storage.local.set({ [key]: sealed })
    await appState()

    expect(await sessionSnapshot(walletId)).toEqual(snapshot)
  })

  it('report a failed restore only once the others under way have finished', async () => {
    const first = (await requireActiveWallet()).id

    await syncActiveWallet()

    const second = await addSyncedWallet(2)
    const kept = await sessionSnapshot(second)

    await restartBrowser()
    await unlock(vaultPassword)

    const session = await requireSession()

    await fakeBrowser.storage.local.set({
      [localKeys.sealedSnapshot(first, 'regtest')]: await sealJson(
        session.dataKey,
        session.vaultId,
        'another purpose',
        {},
      ),
    })

    const write = fakeBrowser.storage.session.set.bind(fakeBrowser.storage.session)
    let markHeld = () => {}
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      markHeld = resolve
    })
    const released = new Promise<void>((resolve) => {
      release = resolve
    })

    vi.spyOn(fakeBrowser.storage.session, 'set').mockImplementation(async (items) => {
      if (Object.hasOwn(items, sessionKeys.snapshot(second, 'regtest'))) {
        markHeld()
        await released
      }

      return write(items)
    })

    let reported = false
    const state = appState().finally(() => {
      reported = true
    })

    state.catch(() => undefined)
    await held
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(reported).toBe(false)

    release()

    await expect(state).rejects.toThrow()
    expect(await sessionSnapshot(second)).toEqual(kept)
  })

  it('survive a rebuild that keeps their format, and never show one of another format', async () => {
    const walletId = (await requireActiveWallet()).id
    const { snapshot } = await syncActiveWallet()
    const session = await requireSession()

    await fakeBrowser.storage.local.set({
      [localKeys.sealedSnapshot(walletId, 'regtest')]: await sealJson(
        session.dataKey,
        session.vaultId,
        `snapshot:${walletId}:regtest`,
        { format: snapshotFormat + 1, snapshot },
      ),
    })
    await restartBrowser()
    await unlock(vaultPassword)
    await appState()

    expect(await sessionSnapshot(walletId)).toBeNull()
    expect(await sealedSnapshot(walletId)).toBeNull()
  })

  // A popup reading a field an older snapshot lacks would break, so every change of shape takes a
  // new format, which drops the snapshots sealed before it.
  it('keep one shape per format', async () => {
    const { snapshot } = await syncActiveWallet()

    expect(shapes[snapshotFormat]).toBe(shapeOf(snapshot))
  })

  it('go with their wallet', async () => {
    const walletId = (await requireActiveWallet()).id

    await syncActiveWallet()
    await removeWallet(walletId)

    expect(await sessionSnapshot(walletId)).toBeNull()
    expect(await sealedSnapshot(walletId)).toBeNull()
  })

  it('go with their wallet from every network, as one an earlier build kept on another', async () => {
    const walletId = (await requireActiveWallet()).id
    const elsewhere = localKeys.sealedSnapshot(walletId, 'mainnet')

    await syncActiveWallet()
    await fakeBrowser.storage.local.set({ [elsewhere]: await sealedSnapshot(walletId) })
    await removeWallet(walletId)

    expect(await readStorage('local', elsewhere)).toBeNull()
  })
})

// Bump snapshotFormat in wallet-types.ts and add the new shape here; never edit an earlier one.
const shapes: Record<number, string> = {
  1: '{activity:[{blockTime:null,confirmations:number,netValue:string,txid:string}],balances:{available:string,pending:string,protected:string,total:string},inscriptions:[],network:string,refresh:null,sweep:null,syncedAt:number,utxos:[{address:string,confirmations:number,hasRunes:boolean,inscriptionCount:number,opensIn:null,outpoint:string,pending:boolean,protectionReasons:[],role:string,strayBitcoin:boolean,utxoClass:string,value:string}],walletId:string}',
  2: '{activity:[{blockTime:null,confirmations:number,netValue:string,txid:string}],balances:{available:string,pending:string,protected:string,total:string},inscriptions:[],network:string,refresh:null,syncedAt:number,utxos:[{address:string,confirmations:number,hasRunes:boolean,inscriptionCount:number,opensIn:null,outpoint:string,pending:boolean,protectionReasons:[],role:string,strayBitcoin:boolean,utxoClass:string,value:string}],walletId:string}',
  3: '{activity:[{blockTime:null,confirmations:number,netValue:string,txid:string}],balances:{available:string,pending:string,protected:string,total:string},inscriptions:[],network:string,refresh:null,syncedAt:number,utxos:[{address:string,confirmations:number,hasRunes:boolean,inscriptionCount:number,openingDue:boolean,opensIn:null,outpoint:string,pending:boolean,protectionReasons:[],role:string,strayBitcoin:boolean,utxoClass:string,value:string}],walletId:string}',
  4: '{activity:[{blockTime:null,confirmations:number,netValue:string,txid:string}],balances:{available:string,pending:string,protected:string,total:string},inscriptions:[],network:string,refresh:null,syncedAt:number,utxos:[{address:string,confirmations:number,hasRunes:boolean,inscriptionCount:number,openingDue:boolean,opensIn:null,outpoint:string,pending:boolean,protectionReasons:[],role:string,strayBitcoin:boolean,utxoClass:string,value:string}],walletId:string}',
  5: '{activity:[{blockTime:null,bump:null,confirmations:number,feeRate:null,netValue:string,txid:string}],balances:{available:string,pending:string,protected:string,total:string},inscriptions:[],network:string,refresh:null,syncedAt:number,utxos:[{address:string,confirmations:number,hasRunes:boolean,inscriptionCount:number,openingDue:boolean,opensIn:null,outpoint:string,pending:boolean,protectionReasons:[],role:string,strayBitcoin:boolean,utxoClass:string,value:string}],walletId:string}',
  6: '{activity:[{blockTime:null,bump:null,confirmations:number,netValue:string,txid:string}],balances:{available:string,pending:string,protected:string,total:string},inscriptions:[],network:string,refresh:null,syncedAt:number,utxos:[{address:string,confirmations:number,hasRunes:boolean,inscriptionCount:number,openingDue:boolean,opensIn:null,outpoint:string,pending:boolean,plain:boolean,protectionReasons:[],role:string,strayBitcoin:boolean,utxoClass:string,value:string}],walletId:string}',
  7: '{activity:[{blockTime:null,bump:null,confirmations:number,netValue:string,txid:string}],balances:{available:string,pending:string,protected:string,total:string},inscriptions:[],network:string,refresh:null,syncedAt:number,utxos:[{address:string,confirmations:number,hasRunes:boolean,inscriptionCount:number,openingDue:boolean,opensIn:null,outpoint:string,pending:boolean,plain:boolean,protectionReasons:[],role:string,strayBitcoin:boolean,utxoClass:string,value:string}],walletId:string}',
  8: '{activity:[{blockTime:null,bump:null,confirmations:number,netValue:string,txid:string}],balances:{available:string,pending:string,protected:string,total:string},inscriptions:[],network:string,refresh:null,syncedAt:number,utxos:[{address:string,confirmations:number,hasRunes:boolean,inscriptionCount:number,openingDue:boolean,opensIn:null,outpoint:string,pending:boolean,plain:boolean,protectionReasons:[],role:string,strayBitcoin:boolean,value:string}],walletId:string}',
  9: '{activity:[{blockTime:null,bump:null,confirmations:number,netValue:string,txid:string}],balances:{available:string,pending:string,protected:string,total:string},collections:null,inscriptions:[],network:string,refresh:null,syncedAt:number,utxos:[{address:string,confirmations:number,hasRunes:boolean,inscriptionCount:number,openingDue:boolean,opensIn:null,outpoint:string,pending:boolean,plain:boolean,protectionReasons:[],role:string,strayBitcoin:boolean,value:string}],walletId:string}',
  10: '{activity:[{blockTime:null,bump:null,confirmations:number,netValue:string,txid:string}],balances:{available:string,pending:string,protected:string,total:string},collections:null,inscriptions:[],miniscriptPolicy:null,network:string,refresh:null,syncedAt:number,utxos:[{address:string,confirmations:number,hasRunes:boolean,inscriptionCount:number,openingDue:boolean,opensIn:null,outpoint:string,pending:boolean,plain:boolean,protectionReasons:[],role:string,strayBitcoin:boolean,value:string}],walletId:string}',
  11: '{activity:[{blockTime:null,bump:null,confirmations:number,netValue:string,txid:string}],balances:{available:string,pending:string,protected:string,total:string},collections:null,inscriptions:[],miniscriptPolicy:null,network:string,refresh:null,syncedAt:number,utxos:[{address:string,confirmations:number,hasRunes:boolean,inscriptionCount:number,openingDue:boolean,opensIn:null,outpoint:string,pending:boolean,plain:boolean,protectionReasons:[],role:string,strayBitcoin:boolean,value:string}],walletId:string}',
  12: '{activity:[{blockTime:null,bump:null,confirmations:number,netValue:string,txid:string}],balances:{available:string,pending:string,protected:string,total:string},collections:null,inscriptions:[],miniscriptPolicy:null,network:string,refresh:null,syncedAt:number,utxos:[{address:string,confirmations:number,inscriptionCount:number,openingDue:boolean,opensIn:null,outpoint:string,pending:boolean,plain:boolean,protectionReasons:[],role:string,strayBitcoin:boolean,value:string}],walletId:string}',
  13: '{activity:[{blockTime:null,bump:null,confirmations:number,netValue:string,txid:string}],balances:{available:string,pending:string,protected:string,total:string},collections:null,inscriptions:[],miniscriptPolicy:null,moreActivity:boolean,network:string,refresh:null,syncedAt:number,utxos:[{address:string,confirmations:number,inscriptionCount:number,openingDue:boolean,opensIn:null,outpoint:string,pending:boolean,plain:boolean,protectionReasons:[],role:string,strayBitcoin:boolean,value:string}],walletId:string}',
  14: '{activity:[{blockHeight:number,blockTime:null,bump:null,confirmations:number,netValue:string,txid:string}],balances:{available:string,pending:string,protected:string,total:string},collections:null,inscriptions:[],miniscriptPolicy:null,moreActivity:boolean,network:string,refresh:null,syncedAt:number,tipHeight:number,tipMedianTime:number,utxos:[{address:string,confirmations:number,inscriptionCount:number,openingDue:boolean,opensIn:null,outpoint:string,pending:boolean,plain:boolean,protectionReasons:[],role:string,strayBitcoin:boolean,value:string}],walletId:string}',
  15: '{activity:[{blockHeight:number,blockTime:null,bump:null,confirmations:number,netValue:string,txid:string}],balances:{available:string,pending:string,protected:string,total:string},collections:null,inscriptions:[],miniscriptPolicy:null,moreActivity:boolean,network:string,refresh:null,syncedAt:number,tipHeight:number,tipMedianTime:number,utxos:[{address:string,confirmations:number,inscriptionCount:number,openingDue:boolean,opensIn:null,outpoint:string,pending:boolean,plain:boolean,protectionReasons:[],role:string,strayBitcoin:boolean,value:string}],walletId:string}',
}

function shapeOf(value: unknown): string {
  if (Array.isArray(value)) return `[${value.length > 0 ? shapeOf(value[0]) : ''}]`
  if (value === null) return 'null'
  if (typeof value !== 'object') return typeof value

  const entries = Object.entries(value).sort(([first], [second]) => first.localeCompare(second))

  return `{${entries.map(([key, entry]) => `${key}:${shapeOf(entry)}`).join(',')}}`
}
