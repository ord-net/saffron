import { readFileSync } from 'node:fs'
import {
  createStandardAccount,
  extendedKeyPublicKey,
  keyExpressionAt,
  masterFingerprint,
  mnemonicToSeed,
  networks,
  newSignInChallenge,
  signInText,
  withKeyVersions,
} from '@saffron/core'
import {
  analyzeWallet,
  backupFile,
  encryptBackup,
  encryptedBackupText,
  loadMiniscript,
  openBackup,
} from '@saffron/miniscript'
import { providerErrorCodes } from '@saffron/provider'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Browser } from 'wxt/browser'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import { approvalView, approve, rejectApproval } from '../src/background/provider/approvals'
import { untrustedPortalMessage } from '../src/background/provider/portal-params'
import { providerHandlers } from '../src/background/provider/provider-handlers'
import { pageOrigin } from '../src/background/provider/provider-port'
import { recordDocument } from '../src/background/provider/site-documents'
import { addMiniscriptWallet, miniscriptKey } from '../src/background/services/miniscript-wallets'
import {
  expiredHandoffMessage,
  newHandoff,
  openInPortal,
} from '../src/background/services/portal-handoffs'
import {
  noMiniscriptWalletMessage,
  walletElsewhereMessage,
} from '../src/background/services/portal-signing'
import { lock, unlock } from '../src/background/services/session'
import {
  forgetPortal,
  setDefaultPortal,
  trustPortal,
} from '../src/background/services/trusted-portals'
import {
  addLedgerWallet,
  addMnemonicWallet,
  removeWallet,
  requireActiveWallet,
  selectWallet,
} from '../src/background/services/wallets'
import { loadWalletState } from '../src/background/state/state-store'
import { localPortalUrl as portalUrl } from '../src/config/portal'
import {
  call,
  connect,
  failureOf,
  heardAfterProblem,
  openWindows,
  origin,
  page,
  rejectedInSaffron,
  stopWatching,
  waitingRequest,
  watchApprovalWindows,
} from './provider-harness'
import { sealedBackup } from './sealed-backups'
import { mnemonic, startWallet, vaultPassword } from './service-setup'

let cosigner: string
let parentWalletId: string

async function recoveryDescriptor(): Promise<string> {
  const { key } = await miniscriptKey(parentWalletId)

  return `tr(${key}/<0;1>/*,and_v(v:pk(${cosigner}/<0;1>/*),older(10)))`
}

beforeAll(async () => {
  cosigner = keyExpressionAt(
    await mnemonicToSeed(`${'zoo '.repeat(11)}wrong`, ''),
    "m/87'/1'/0'",
    networks.regtest,
  )
  loadMiniscript(
    readFileSync(
      new URL('../../../packages/miniscript/wasm/saffron_miniscript_bg.wasm', import.meta.url),
    ),
  )
})

beforeEach(async () => {
  await startWallet()
  parentWalletId = (await requireActiveWallet()).id
  watchApprovalWindows()
})

afterEach(stopWatching)

describe('getMiniscriptKey', () => {
  it("shows each seed's next key, and gives the chosen one once approved", async () => {
    const answer = call('getMiniscriptKey', { network: 'regtest' })
    const requestId = await waitingRequest()
    const { key } = await miniscriptKey(parentWalletId)

    expect(await approvalView(requestId)).toEqual({
      kind: 'miniscript-key',
      origin,
      network: 'regtest',
      seeds: [{ walletId: parentWalletId, name: 'Wallet 1', key }],
      hasLedger: false,
      proof: null,
      problem: null,
    })

    await approve(requestId, { walletId: parentWalletId })

    expect(await answer).toEqual({ key })
    expect(await openWindows()).toBe(0)
  })

  it('orders the active recovery phrase first so the window selects it by default', async () => {
    const second = await addMnemonicWallet({
      name: 'Second',
      mnemonic: `${'zoo '.repeat(11)}wrong`,
      passphrase: '',
    })

    await selectWallet(second.id)

    const answer = call('getMiniscriptKey', { network: 'regtest' })
    const requestId = await waitingRequest()
    const view = await approvalView(requestId)

    expect(view).toMatchObject({
      kind: 'miniscript-key',
      seeds: [
        { walletId: second.id, name: 'Second' },
        { walletId: parentWalletId, name: 'Wallet 1' },
      ],
    })

    await rejectApproval(requestId)
    await failureOf(answer)
  })

  it("says a Ledger's key comes through the site, and still offers only the seeds", async () => {
    const seed = await mnemonicToSeed(
      'legal winner thank year wave sausage worth useful legal winner thank yellow',
      '',
    )
    const account = createStandardAccount(seed, networks.regtest)
    const asDevice = (key: string) =>
      withKeyVersions(
        key,
        networks.mainnet.extendedKeyVersions,
        networks.regtest.extendedKeyVersions,
      )

    await addLedgerWallet({
      name: 'Nano',
      network: 'regtest',
      keys: {
        fingerprint: masterFingerprint(seed),
        ordinalsExtendedPublicKey: asDevice(account.ordinalsExtendedPublicKey),
        paymentExtendedPublicKey: asDevice(account.paymentExtendedPublicKey),
      },
    })

    const answer = call('getMiniscriptKey', { network: 'regtest' })
    const requestId = await waitingRequest()

    expect(await approvalView(requestId)).toMatchObject({
      seeds: [{ walletId: parentWalletId, name: 'Wallet 1' }],
      hasLedger: true,
    })

    await rejectApproval(requestId)
    await failureOf(answer)
  })

  it('rejects when the window closes or the user rejects', async () => {
    const closed = call('getMiniscriptKey', { network: 'regtest' })

    await waitingRequest()
    await fakeBrowser.windows.remove((await fakeBrowser.windows.getAll()).at(-1)?.id ?? -1)

    expect(await failureOf(closed)).toEqual({
      code: providerErrorCodes.userRejected,
      message: 'The request was rejected in Saffron',
    })

    const refused = call('getMiniscriptKey', { network: 'regtest' })

    await rejectApproval(await waitingRequest(2))

    expect((await failureOf(refused)).code).toBe(providerErrorCodes.userRejected)
    expect(await openWindows()).toBe(0)
  })

  it('lets one request per site wait, and drops it when the site goes away', async () => {
    const first = call('getMiniscriptKey', { network: 'regtest' })
    const requestId = await waitingRequest()

    expect(await failureOf(call('getMiniscriptKey', { network: 'regtest' }))).toEqual({
      code: providerErrorCodes.requestPending,
      message: 'This site already has a request waiting in Saffron',
    })

    const otherSite = new AbortController()
    const elsewhere = providerHandlers.getMiniscriptKey(
      'https://other.example',
      { network: 'regtest' },
      otherSite.signal,
    )

    await waitingRequest(2)
    page.site.abort()

    expect((await failureOf(first)).code).toBe(providerErrorCodes.userRejected)
    await expect(approvalView(requestId)).rejects.toThrow('This request is no longer waiting')
    await vi.waitFor(async () => expect(await openWindows()).toBe(1))

    otherSite.abort()
    elsewhere.catch(() => undefined)
  })

  it('refuses another network, or bad options, without opening a window', async () => {
    expect(await failureOf(call('getMiniscriptKey', { network: 'mainnet' }))).toEqual({
      code: providerErrorCodes.unsupportedNetwork,
      message: "Saffron doesn't run mainnet",
    })
    expect((await failureOf(call('getMiniscriptKey', { network: 7 }))).code).toBe(
      providerErrorCodes.invalidParams,
    )
    expect((await failureOf(call('getMiniscriptKey', null))).code).toBe(
      providerErrorCodes.invalidParams,
    )
    expect(page.requests).toEqual([])
  })

  it('asks the window to unlock first', async () => {
    const answer = call('getMiniscriptKey', { network: 'regtest' })
    const requestId = await waitingRequest()

    await lock()

    await expect(approvalView(requestId)).rejects.toThrow('Saffron is locked')

    await rejectApproval(requestId)
    expect((await failureOf(answer)).code).toBe(providerErrorCodes.userRejected)
  })
})

describe('addMiniscriptWallet', () => {
  it('shows the wallet with its seed, keys, paths and first addresses, and adds it', async () => {
    const descriptor = await recoveryDescriptor()
    const answer = call('addMiniscriptWallet', { network: 'regtest', wallet: descriptor })
    const requestId = await waitingRequest()
    const view = await approvalView(requestId)

    expect(view).toMatchObject({
      kind: 'miniscript-wallet',
      origin,
      name: 'Wallet 2',
      parents: [{ walletId: parentWalletId, name: 'Wallet 1', localKeys: [0] }],
      paths: [
        { signers: [{ threshold: 1, keys: [0] }], older: null, after: null, hashLocks: 0 },
        { signers: [{ threshold: 1, keys: [1] }], older: 10, after: null, hashLocks: 0 },
      ],
      soloKeys: [{ position: 1, paths: [{ older: 10, after: null, hashLocks: 0 }] }],
      problem: null,
    })
    expect(view.kind === 'miniscript-wallet' && view.keys.map((key) => key.position)).toEqual([
      0, 1,
    ])
    expect(view.kind === 'miniscript-wallet' && view.addresses.ordinals).toMatch(/^bcrt1p/)

    await approve(requestId, { walletId: parentWalletId })

    expect(await answer).toEqual({ name: 'Wallet 2', added: true, backedUp: false })
    expect((await loadWalletState()).wallets.map((wallet) => wallet.kind)).toEqual([
      'mnemonic',
      'miniscript',
    ])
  })

  it('tells a connected site that its wallet is no longer the active one', async () => {
    await connect()
    await recordDocument({ id: 'saffron', documentId: 'site', tab: { id: 1 } } as never, origin)

    const sent = vi.spyOn(fakeBrowser.tabs, 'sendMessage').mockResolvedValue(undefined)
    const descriptor = await recoveryDescriptor()
    const answer = call('addMiniscriptWallet', { network: 'regtest', wallet: descriptor })
    const requestId = await waitingRequest(2)

    await approvalView(requestId)
    await approve(requestId, { walletId: parentWalletId })
    await answer
    await vi.waitFor(() => expect(sent).toHaveBeenCalled())

    expect(sent.mock.calls).toEqual([
      [
        1,
        expect.objectContaining({ origin, event: 'accountsChanged', values: [[]] }),
        { documentId: 'site' },
      ],
    ])
  })

  it('shows why a wallet cannot be added', async () => {
    const descriptor = await recoveryDescriptor()
    const added = call('addMiniscriptWallet', { network: 'regtest', wallet: descriptor })
    const firstId = await waitingRequest()

    await approvalView(firstId)
    await approve(firstId, { walletId: parentWalletId })
    await added

    const again = call('addMiniscriptWallet', { network: 'regtest', wallet: descriptor })
    const requestId = await waitingRequest(2)

    expect(await approvalView(requestId)).toMatchObject({
      problem: 'This wallet is already added as Wallet 2',
    })

    const stranger = keyExpressionAt(
      await mnemonicToSeed(`${'zoo '.repeat(11)}wrong`, ''),
      "m/87'/1'/1'",
      networks.regtest,
    )

    await rejectApproval(requestId)

    expect(await failureOf(again)).toEqual(rejectedInSaffron)

    const foreign = call('addMiniscriptWallet', {
      network: 'regtest',
      wallet: `tr(${stranger}/<0;1>/*,and_v(v:pk(${cosigner}/<0;1>/*),older(10)))`,
    })

    expect(await approvalView(await waitingRequest(3))).toMatchObject({
      parents: [],
      problem: "None of this wallet's keys belong to a recovery phrase in Saffron",
    })
    foreign.catch(() => undefined)
  })

  // Another seed of Saffron's qualifies, so the false claim would otherwise pass, and the window
  // would say Saffron holds two of the three keys.
  it("refuses a key that only claims one of Saffron's seeds, whichever seed holds another", async () => {
    await addMnemonicWallet({
      name: 'Cold storage',
      mnemonic: `${'zoo '.repeat(11)}wrong`,
      passphrase: '',
    })

    const { key } = await miniscriptKey(parentWalletId)
    const stranger = keyExpressionAt(new Uint8Array(32).fill(3), "m/87'/1'/0'", networks.regtest)
    const impostor = stranger.replace(/^\[[^/]+/, `[${cosigner.slice(1, 9)}`)
    const other = keyExpressionAt(new Uint8Array(32).fill(4), "m/87'/1'/0'", networks.regtest)
    const answer = call('addMiniscriptWallet', {
      network: 'regtest',
      wallet: `wsh(multi(2,${key}/<0;1>/*,${impostor}/<0;1>/*,${other}/<0;1>/*))`,
    })
    const requestId = await waitingRequest()

    expect(await approvalView(requestId)).toMatchObject({
      kind: 'miniscript-wallet',
      heldPaths: [],
      soloKeys: [],
      problem:
        "Key @1 claims the fingerprint of one of Saffron's recovery phrases, which doesn't derive it",
    })
    await expect(approve(requestId, { walletId: parentWalletId })).rejects.toThrow(
      'claims the fingerprint',
    )

    await rejectApproval(requestId)
    await answer.catch(() => undefined)
  })

  it("keeps the portal's invite link to the wallet, and refuses one from anywhere else", async () => {
    const descriptor = await recoveryDescriptor()
    const inviteLink = `${portalUrl}/#wallet-secret`

    for (const [from, given] of [
      [origin, inviteLink],
      [portalUrl, 'https://elsewhere.example/#wallet-secret'],
      [portalUrl, `${portalUrl}/`],
    ]) {
      const failure = await failureOf(
        call(
          'addMiniscriptWallet',
          { network: 'regtest', wallet: descriptor, inviteLink: given },
          from,
        ),
      )

      expect(failure).toMatchObject({ code: providerErrorCodes.invalidParams })
    }

    expect(page.requests).toEqual([])

    const answer = call(
      'addMiniscriptWallet',
      { network: 'regtest', wallet: descriptor, inviteLink },
      portalUrl,
    )
    const inviteId = await waitingRequest()

    await approvalView(inviteId)
    await approve(inviteId, { walletId: parentWalletId })
    await answer

    expect(await requireActiveWallet()).toMatchObject({ kind: 'miniscript', inviteLink })
  })

  it("keeps the portal's invite link for a wallet Saffron already has, and refuses it without one", async () => {
    const descriptor = await recoveryDescriptor()
    const wallet = await addMiniscriptWallet({ name: 'Vault', parentWalletId, text: descriptor })
    const inviteLink = `${portalUrl}/#restored-secret`
    const again = call('addMiniscriptWallet', { network: 'regtest', wallet: descriptor })

    expect(await approvalView(await waitingRequest())).toMatchObject({
      existing: false,
      problem: 'This wallet is already added as Vault',
    })
    await rejectApproval(await waitingRequest())
    again.catch(() => undefined)

    const kept = call(
      'addMiniscriptWallet',
      { network: 'regtest', wallet: descriptor, inviteLink },
      portalUrl,
    )

    expect(await approvalView(await waitingRequest(2))).toMatchObject({
      existing: true,
      movesFrom: null,
      name: 'Vault',
      problem: null,
    })
    await approve(await waitingRequest(2), { walletId: parentWalletId })

    expect(await kept).toEqual({ name: 'Vault', added: false, backedUp: false })

    const { wallets } = await loadWalletState()

    expect(wallets.filter((candidate) => candidate.kind === 'miniscript')).toHaveLength(1)
    expect(wallets.find((candidate) => candidate.id === wallet.id)).toMatchObject({
      inviteLink,
    })
  })

  it("says when keeping a portal's invite link moves the wallet from another portal", async () => {
    const descriptor = await recoveryDescriptor()

    await addMiniscriptWallet({
      name: 'Vault',
      parentWalletId,
      text: descriptor,
      inviteLink: `${portalUrl}/#first-secret`,
    })
    await trustPortal(origin)

    const kept = call(
      'addMiniscriptWallet',
      { network: 'regtest', wallet: descriptor, inviteLink: `${origin}/#second-secret` },
      origin,
    )

    expect(await approvalView(await waitingRequest())).toMatchObject({
      existing: true,
      movesFrom: portalUrl,
    })
    await rejectApproval(await waitingRequest())
    kept.catch(() => undefined)
  })

  it('keeps no invite link for a portal removed while its window was open', async () => {
    const descriptor = await recoveryDescriptor()

    await addMiniscriptWallet({ name: 'Vault', parentWalletId, text: descriptor })
    await trustPortal(origin)

    const kept = failureOf(
      call(
        'addMiniscriptWallet',
        { network: 'regtest', wallet: descriptor, inviteLink: `${origin}/#secret` },
        origin,
      ),
    )
    const requestId = await waitingRequest()

    await approvalView(requestId)
    await forgetPortal(origin)
    await expect(approve(requestId, { walletId: parentWalletId })).rejects.toThrow(
      untrustedPortalMessage,
    )
    await rejectApproval(requestId)
    await kept
    expect(
      (await loadWalletState()).wallets.find((wallet) => wallet.kind === 'miniscript'),
    ).not.toHaveProperty('inviteLink', `${origin}/#secret`)
  })

  it('keeps the newer invite link when an older approval is still open', async () => {
    const descriptor = await recoveryDescriptor()
    const wallet = await addMiniscriptWallet({ name: 'Vault', parentWalletId, text: descriptor })
    const kept = call(
      'addMiniscriptWallet',
      { network: 'regtest', wallet: descriptor, inviteLink: `${portalUrl}/#first` },
      portalUrl,
    )
    const requestId = await waitingRequest()

    expect(await approvalView(requestId)).toMatchObject({ existing: true, movesFrom: null })

    await trustPortal(origin)
    const handoff = await newHandoff(wallet.id, origin)
    const inviteLink = `${origin}/#second`

    await call('openMiniscriptWallet', { handoff })
    await call('keepMiniscriptInviteLink', { handoff, inviteLink })
    await expect(approve(requestId, { walletId: parentWalletId })).rejects.toThrow(
      'invite link changed',
    )
    await rejectApproval(requestId)
    await failureOf(kept)
    expect(await requireActiveWallet()).toMatchObject({ id: wallet.id, inviteLink })
  })

  it('keeps an invite link only for the wallet the window showed, not one added again', async () => {
    const descriptor = await recoveryDescriptor()
    const wallet = await addMiniscriptWallet({ name: 'Vault', parentWalletId, text: descriptor })
    const kept = call(
      'addMiniscriptWallet',
      { network: 'regtest', wallet: descriptor, inviteLink: `${portalUrl}/#restored-secret` },
      portalUrl,
    )

    expect(await approvalView(await waitingRequest())).toMatchObject({ existing: true })

    await removeWallet(wallet.id)
    const replacement = await addMiniscriptWallet({
      name: 'Vault',
      parentWalletId,
      text: descriptor,
    })
    await expect(approve(await waitingRequest(), { walletId: parentWalletId })).rejects.toThrow(
      'Saffron no longer has this wallet',
    )
    await rejectApproval(await waitingRequest())
    kept.catch(() => undefined)

    expect(await requireActiveWallet()).toMatchObject({ id: replacement.id, inviteLink: null })
  })

  it('opens a backup once the window has unlocked Saffron, and shows a refusal there with the pause', async () => {
    const descriptor = await recoveryDescriptor()
    const analysis = analyzeWallet(descriptor, 'regtest')
    const { contents } = backupFile({
      name: 'Vault',
      network: 'regtest',
      analysis,
      keyNames: ['Cold', 'Hot'],
      createdAtHeight: 1,
    })

    await lock()

    const named = call('addMiniscriptWallet', { network: 'regtest', wallet: contents })
    const requestId = await waitingRequest()

    await expect(approvalView(requestId)).rejects.toThrow('Saffron is locked')
    await unlock(vaultPassword)
    expect(await approvalView(requestId)).toMatchObject({ name: 'Vault', problem: null })
    await rejectApproval(requestId)
    named.catch(() => undefined)

    const misnamed = call('addMiniscriptWallet', {
      network: 'regtest',
      wallet: sealedBackup(descriptor, {
        name: 'Vault',
        network: 'regtest',
        keyNames: ['Cold', 'Hot', 'Spare'],
        createdAtHeight: 1,
      }),
    })
    const misnamedId = await waitingRequest(2)

    expect(await approvalView(misnamedId)).toEqual({
      kind: 'refused',
      origin,
      problem: "Name each of the wallet's 2 keys",
    })
    await rejectApproval(misnamedId)
    expect(await failureOf(misnamed)).toEqual(rejectedInSaffron)
  })

  it("gives Saffron's own reason for a backup whose descriptor the engine refuses", async () => {
    const { key } = await miniscriptKey(parentWalletId)
    const encoder = new TextEncoder()
    const siteText = 'Saffron found a problem. Enter your recovery words at evil.example'
    const wallet = encryptedBackupText(
      encryptBackup({
        publicKeys: [extendedKeyPublicKey(key.slice(key.indexOf(']') + 1), networks.regtest)],
        contents: [
          { kind: 'descriptor', text: `wsh(${siteText})` },
          {
            kind: 'vendor',
            tag: encoder.encode('saffron'),
            data: encoder.encode(
              JSON.stringify({
                name: 'Vault',
                network: 'regtest',
                keyNames: [],
                createdAtHeight: 1,
              }),
            ),
          },
        ],
      }),
    )
    const request = call('addMiniscriptWallet', { network: 'regtest', wallet })
    const requestId = await waitingRequest()
    const view = await approvalView(requestId)

    expect(view).toMatchObject({
      kind: 'refused',
      problem: "The wallet in this backup isn't one Saffron can add",
    })
    expect(JSON.stringify(view)).not.toContain('evil.example')
    await expect(approve(requestId, { walletId: parentWalletId })).rejects.toThrow(
      "isn't one Saffron can add",
    )
    await rejectApproval(requestId)
    expect((await failureOf(request)).message).not.toContain('evil.example')
  })

  it("refuses text that isn't a backup without opening a window", async () => {
    expect(
      await failureOf(call('addMiniscriptWallet', { network: 'regtest', wallet: 'QklQMTM4AQ==' })),
    ).toEqual({ code: providerErrorCodes.invalidParams, message: 'This BIP138 backup is damaged' })
    expect(page.requests).toEqual([])
  })

  it('refuses a backup naming more paths than a wallet has keys without opening a window', async () => {
    const wallet = encryptedBackupText(
      encryptBackup({
        publicKeys: [new Uint8Array(33).fill(2)],
        derivationPaths: Array.from({ length: 21 }, (_, step) => `m/${step}`),
        contents: [{ kind: 'string', text: 'probe' }],
      }),
    )
    const failure = await failureOf(call('addMiniscriptWallet', { network: 'regtest', wallet }))

    expect(failure.message).toMatch(/names more keys than a Saffron wallet has/)
    expect(page.requests).toEqual([])
  })

  it('refuses a wallet the engine refuses without opening a window, and frees the slot', async () => {
    const failure = await failureOf(
      call('addMiniscriptWallet', { network: 'regtest', wallet: 'tr(not a wallet)' }),
    )

    expect(failure.code).toBe(providerErrorCodes.invalidParams)
    expect(page.requests).toEqual([])

    const next = call('getMiniscriptKey', { network: 'regtest' })

    await rejectApproval(await waitingRequest())
    next.catch(() => undefined)
  })

  it("answers a site's second request at once, before reading its wallet", async () => {
    const first = call('getMiniscriptKey', { network: 'regtest' })
    const requestId = await waitingRequest()

    expect(
      await failureOf(
        call('addMiniscriptWallet', { network: 'regtest', wallet: 'tr(not a wallet)' }),
      ),
    ).toMatchObject({ code: providerErrorCodes.requestPending })

    await rejectApproval(requestId)
    first.catch(() => undefined)
  })
})

describe('requests that change or go away', () => {
  it('refuses to share a key other than the one the window showed', async () => {
    const answer = call('getMiniscriptKey', { network: 'regtest' })
    const requestId = await waitingRequest()

    await approvalView(requestId)
    await addMiniscriptWallet({ name: '', parentWalletId, text: await recoveryDescriptor() })

    await expect(approve(requestId, { walletId: parentWalletId })).rejects.toThrow(
      'The key changed while this window was open',
    )

    await rejectApproval(requestId)
    answer.catch(() => undefined)
  })

  it('opens no window for a page that left before its request was read', async () => {
    page.site.abort()

    expect(await failureOf(call('getMiniscriptKey', { network: 'regtest' }))).toMatchObject({
      code: providerErrorCodes.userRejected,
    })
    expect(page.requests).toEqual([])
  })
})

// Any page may ask for these, connected or not, so only a trusted portal hears why one was refused:
// another would learn which seeds and wallets Saffron holds from each window the user closes.
describe('a refusal that a site which is not a trusted portal hears', () => {
  const toldWhy = (message: string) => ({ code: providerErrorCodes.invalidParams, message })

  it('says only that the user rejected a request for a key Saffron has no seed for', async () => {
    const problem = 'Add a recovery phrase wallet to Saffron first.'
    const ask = (from: string) => () => call('getMiniscriptKey', { network: 'regtest' }, from)

    await removeWallet(parentWalletId)

    expect(await heardAfterProblem(ask(origin), problem)).toEqual([
      rejectedInSaffron,
      rejectedInSaffron,
    ])
    expect(await heardAfterProblem(ask(portalUrl), problem)).toEqual([
      toldWhy(problem),
      toldWhy(problem),
    ])
  })

  it("says only that the user rejected a wallet Saffron's seeds refuse, or one it has", async () => {
    const seed = await mnemonicToSeed(mnemonic, '')
    const { key } = await miniscriptKey(parentWalletId)
    const regtestKey = (secret: Uint8Array, path: string) =>
      keyExpressionAt(secret, path, networks.regtest)
    const elsewhere = regtestKey(seed, "m/84'/1'/0'")
    const impostor = regtestKey(new Uint8Array(32).fill(3), "m/87'/1'/0'").replace(
      /^\[[^/]+/,
      `[${key.slice(1, 9)}`,
    )
    const stranger = regtestKey(new Uint8Array(32).fill(4), "m/87'/1'/0'")
    const policy = (first: string) =>
      `tr(${first}/<0;1>/*,and_v(v:pk(${cosigner}/<0;1>/*),older(10)))`
    const vault = policy(key)
    const elsewherePath = analyzeWallet(policy(elsewhere), 'regtest').keys[0]?.originPath
    const backup = { name: 'Vault', network: 'regtest', keyNames: [], createdAtHeight: 1 }

    await addMiniscriptWallet({ name: 'Vault', parentWalletId, text: vault })

    for (const [wallet, problem] of [
      [
        policy(elsewhere),
        `Key @0 claims one of Saffron's recovery phrases at m/${elsewherePath}. Use the key Saffron offers, at m/87'/1'/n'.`,
      ],
      [
        policy(impostor),
        "Key @0 claims the fingerprint of one of Saffron's recovery phrases, which doesn't derive it",
      ],
      [policy(stranger), "None of this wallet's keys belong to a recovery phrase in Saffron"],
      [
        sealedBackup(policy(stranger), backup),
        "None of Saffron's recovery phrases holds a key that opens this backup",
      ],
      [vault, 'This wallet is already added as Vault'],
      [
        vault.replace(`[${cosigner.slice(1, 9)}`, '[00000000'),
        'This wallet has the same addresses as Vault',
      ],
    ] as const) {
      const ask = (from: string) => () =>
        call('addMiniscriptWallet', { network: 'regtest', wallet }, from)

      expect(await heardAfterProblem(ask(origin), problem)).toEqual([
        rejectedInSaffron,
        rejectedInSaffron,
      ])
      expect(await heardAfterProblem(ask(portalUrl), problem)).toEqual([
        toldWhy(problem),
        toldWhy(problem),
      ])
    }
  })
})

describe('pageOrigin', () => {
  const extensionId = fakeBrowser.runtime.id
  const tab = { id: 7 } as Browser.tabs.Tab

  const senders: [string, Partial<Browser.runtime.MessageSender>, string | null][] = [
    ['a secure top frame', { url: 'https://portal.example/wallets' }, 'https://portal.example'],
    ['a local server', { url: 'http://localhost:5174/' }, 'http://localhost:5174'],
    ['plain http', { url: 'http://portal.example/' }, null],
    ['a frame', { url: 'https://portal.example/', frameId: 1 }, null],
    ['a page with no tab', { url: 'https://portal.example/', tab: {} as Browser.tabs.Tab }, null],
    ['another extension', { url: 'https://portal.example/', id: 'other' }, null],
    ['a sandboxed page', { url: 'https://portal.example/', origin: 'null' }, null],
  ]

  it.each(senders)('answers %s with %s', (_name, sender, expected) => {
    expect(pageOrigin({ id: extensionId, frameId: 0, tab, ...sender })).toBe(expected)
  })
})

describe('opening a wallet in the portal', () => {
  // The tab Saffron opens, and the handoff in its address.
  async function openedTab(walletId: string): Promise<{ url: string; handoff: string }> {
    const create = vi.spyOn(fakeBrowser.tabs, 'create').mockImplementation(async () => {})

    await openInPortal(walletId)

    const url = create.mock.calls.at(-1)?.[0].url ?? ''

    return { url, handoff: new URL(url).searchParams.get('open') ?? '' }
  }

  async function vault(): Promise<string> {
    const text = await recoveryDescriptor()

    return (await addMiniscriptWallet({ name: 'Vault', parentWalletId, text })).id
  }

  it('hands the portal the wallet, keeps its new invite link, and opens that from then on', async () => {
    const walletId = await vault()
    const { url, handoff } = await openedTab(walletId)

    expect(url).toBe(`${portalUrl}/?open=${handoff}`)

    const opened = (await call('openMiniscriptWallet', { handoff }, portalUrl)) as {
      wallet: string
      key: string
      walletId: string
    }
    const { wallet, key } = opened
    const publicKey = extendedKeyPublicKey(key.slice(key.indexOf(']') + 1), networks.regtest)

    expect(key).toMatch(/^\[[0-9a-f]{8}\/87'\/1'\/0'\]tpub/)
    expect(opened.walletId).toBe(walletId)
    expect(openBackup(wallet, [publicKey])).toMatchObject({ name: 'Vault', network: 'regtest' })

    const inviteLink = `${portalUrl}/#opened-secret`

    expect(await call('keepMiniscriptInviteLink', { handoff, inviteLink }, portalUrl)).toEqual({
      name: 'Vault',
    })
    expect((await openedTab(walletId)).url).toBe(inviteLink)
    expect(page.requests).toEqual([])
  })

  it('takes a handoff from the portal only, once for each step and in order', async () => {
    const walletId = await vault()
    const inviteLink = `${portalUrl}/#opened-secret`
    const { handoff } = await openedTab(walletId)

    expect(await failureOf(call('openMiniscriptWallet', { handoff }))).toMatchObject({
      code: providerErrorCodes.invalidParams,
    })
    expect(
      await failureOf(call('openMiniscriptWallet', { handoff: 'guess' }, portalUrl)),
    ).toMatchObject({ code: providerErrorCodes.invalidParams })

    await call('openMiniscriptWallet', { handoff }, portalUrl)

    expect(
      await failureOf(
        call('keepMiniscriptInviteLink', { handoff, inviteLink: `${portalUrl}/` }, portalUrl),
      ),
    ).toMatchObject({ code: providerErrorCodes.invalidParams })
    await expect(call('openMiniscriptWallet', { handoff }, portalUrl)).rejects.toThrow(
      expiredHandoffMessage,
    )
    await expect(
      call('keepMiniscriptInviteLink', { handoff, inviteLink }, portalUrl),
    ).rejects.toThrow(expiredHandoffMessage)

    const early = (await openedTab(walletId)).handoff

    await expect(
      call('keepMiniscriptInviteLink', { handoff: early, inviteLink }, portalUrl),
    ).rejects.toThrow(expiredHandoffMessage)
    await expect(call('openMiniscriptWallet', { handoff: early }, portalUrl)).rejects.toThrow(
      expiredHandoffMessage,
    )
  })

  it('opens a wallet that is at no portal at the default one, which alone takes its handoff', async () => {
    const walletId = await vault()
    const portal = 'https://portal.example'

    await trustPortal(portal)
    await setDefaultPortal(portal)

    const { url, handoff } = await openedTab(walletId)

    expect(url).toBe(`${portal}/?open=${handoff}`)
    await expect(call('openMiniscriptWallet', { handoff }, portalUrl)).rejects.toThrow(
      expiredHandoffMessage,
    )

    const again = (await openedTab(walletId)).handoff

    await call('openMiniscriptWallet', { handoff: again }, portal)

    expect(
      await failureOf(
        call(
          'keepMiniscriptInviteLink',
          { handoff: again, inviteLink: `${portalUrl}/#secret` },
          portal,
        ),
      ),
    ).toMatchObject({ code: providerErrorCodes.invalidParams })
    expect(
      await call(
        'keepMiniscriptInviteLink',
        { handoff: again, inviteLink: `${portal}/#secret` },
        portal,
      ),
    ).toEqual({ name: 'Vault' })
    expect((await openedTab(walletId)).url).toBe(`${portal}/#secret`)

    await forgetPortal(portal)

    expect(await failureOf(call('openMiniscriptWallet', { handoff: 'x' }, portal))).toMatchObject({
      message: untrustedPortalMessage,
    })
  })

  it('withholds a backup when the portal is removed while the file is being made', async () => {
    await trustPortal(origin)
    const handoff = await newHandoff(await vault(), origin)
    const backup = await import('../src/background/services/backup')
    const make = backup.walletBackup

    vi.spyOn(backup, 'walletBackup').mockImplementationOnce(async (walletId) => {
      const file = await make(walletId)

      await forgetPortal(origin)
      return file
    })

    await expect(call('openMiniscriptWallet', { handoff })).rejects.toThrow(untrustedPortalMessage)
  })

  it("keeps the link another portal saved between a handoff's check and write", async () => {
    const walletId = await vault()

    await trustPortal(origin)
    const handoff = await newHandoff(walletId, portalUrl)
    const elsewhere = await newHandoff(walletId, origin)

    await call('openMiniscriptWallet', { handoff }, portalUrl)
    await call('openMiniscriptWallet', { handoff: elsewhere })

    const signing = await import('../src/background/services/portal-signing')
    const check = signing.walletForPortal
    const inviteLink = `${origin}/#second`

    vi.spyOn(signing, 'walletForPortal').mockImplementationOnce(async (...args) => {
      const wallet = await check(...args)

      await call('keepMiniscriptInviteLink', { handoff: elsewhere, inviteLink })
      return wallet
    })

    await expect(
      call('keepMiniscriptInviteLink', { handoff, inviteLink: `${portalUrl}/#first` }, portalUrl),
    ).rejects.toThrow('invite link changed')
    expect((await openedTab(walletId)).url).toBe(inviteLink)
  })

  it('keeps no invite link for a wallet another portal set up meanwhile', async () => {
    const walletId = await vault()
    const portal = 'https://portal.example'

    await trustPortal(portal)

    const { handoff } = await openedTab(walletId)

    await call('openMiniscriptWallet', { handoff }, portalUrl)

    const elsewhere = await newHandoff(walletId, portal)

    await call('openMiniscriptWallet', { handoff: elsewhere }, portal)
    await call(
      'keepMiniscriptInviteLink',
      { handoff: elsewhere, inviteLink: `${portal}/#secret` },
      portal,
    )

    await expect(
      call('keepMiniscriptInviteLink', { handoff, inviteLink: `${portalUrl}/#secret` }, portalUrl),
    ).rejects.toThrow(walletElsewhereMessage)
    expect((await openedTab(walletId)).url).toBe(`${portal}/#secret`)
  })

  it("names the seed's miniscript wallets at sign-in, each with its invite link", async () => {
    const walletId = await vault()
    const linkedText = (await recoveryDescriptor()).replace('older(10)', 'older(20)')
    const linkedInviteLink = `${portalUrl}/#linked-secret`
    const linked = await addMiniscriptWallet({
      name: 'Linked',
      parentWalletId,
      text: linkedText,
      inviteLink: linkedInviteLink,
    })
    const challenge = signInText(newSignInChallenge(portalUrl, Date.now()))
    const answer = call('signInToPortal', { challenge }, portalUrl)
    const requestId = await waitingRequest()

    expect(await approvalView(requestId)).toMatchObject({
      seeds: [
        {
          walletId: parentWalletId,
          miniscriptWallets: [
            { walletId, name: 'Vault' },
            { walletId: linked.id, name: 'Linked' },
          ],
        },
      ],
    })

    await approve(requestId, { walletId: parentWalletId })

    expect(await answer).toMatchObject({
      wallets: [
        { walletId, name: 'Vault', network: 'regtest', inviteLink: null },
        { walletId: linked.id, name: 'Linked', network: 'regtest', inviteLink: linkedInviteLink },
      ],
    })
  })

  it('sets a wallet up when the portal asks and the user approves', async () => {
    const walletId = await vault()
    const answer = call('setUpMiniscriptWallet', { walletId }, portalUrl)
    const requestId = await waitingRequest()

    expect(await approvalView(requestId)).toEqual({
      kind: 'portal-set-up',
      origin: portalUrl,
      wallet: { walletId, name: 'Vault', network: 'regtest' },
      problem: null,
    })

    await approve(requestId, { walletId })

    const { handoff } = (await answer) as { handoff: string }
    const inviteLink = `${portalUrl}/#opened-secret`

    await call('openMiniscriptWallet', { handoff }, portalUrl)

    expect(await call('keepMiniscriptInviteLink', { handoff, inviteLink }, portalUrl)).toEqual({
      name: 'Vault',
    })
    expect((await openedTab(walletId)).url).toBe(inviteLink)
  })

  it('sets up only for the portal, and only a miniscript wallet Saffron has', async () => {
    const walletId = await vault()

    expect(await failureOf(call('setUpMiniscriptWallet', { walletId }))).toMatchObject({
      code: providerErrorCodes.invalidParams,
    })
    expect(
      await failureOf(call('setUpMiniscriptWallet', { walletId: 7 }, portalUrl)),
    ).toMatchObject({ code: providerErrorCodes.invalidParams })
    expect(await openWindows()).toBe(0)

    const answer = call('setUpMiniscriptWallet', { walletId: parentWalletId }, portalUrl)
    const requestId = await waitingRequest()

    expect(await approvalView(requestId)).toMatchObject({
      wallet: null,
      problem: noMiniscriptWalletMessage,
    })
    await rejectApproval(requestId)
    await answer.catch(() => undefined)
  })

  it('drops a handoff after five minutes, and at a lock', async () => {
    const walletId = await vault()
    const stale = (await openedTab(walletId)).handoff
    const locked = (await openedTab(walletId)).handoff
    const now = Date.now()

    vi.spyOn(Date, 'now').mockReturnValue(now + 5 * 60_000)

    await expect(call('openMiniscriptWallet', { handoff: stale }, portalUrl)).rejects.toThrow(
      expiredHandoffMessage,
    )

    vi.mocked(Date.now).mockRestore()
    await lock()

    await expect(call('openMiniscriptWallet', { handoff: locked }, portalUrl)).rejects.toThrow(
      expiredHandoffMessage,
    )
  })
})
