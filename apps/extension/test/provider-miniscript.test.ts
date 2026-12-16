import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  keyExpressionAt,
  mayHaveGoneOutMessage,
  mnemonicToSeed,
  networks,
  transactionIdOf,
} from '@saffron/core'
import { analyzeWallet, loadMiniscript } from '@saffron/miniscript'
import { providerErrorCodes } from '@saffron/provider'
import { hex } from '@scure/base'
import { Transaction } from '@scure/btc-signer'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { approvalView, approve, rejectApproval } from '../src/background/provider/approvals'
import { scriptWalletMessage } from '../src/background/provider/connections'
import { confirmBackup, exportBackup } from '../src/background/services/backup'
import { addMiniscriptWallet, miniscriptKey } from '../src/background/services/miniscript-wallets'
import { lock, unlock } from '../src/background/services/session'
import { choosePathMessage } from '../src/background/services/spend-paths'
import { syncActiveWallet } from '../src/background/services/sync'
import { requireActiveWallet } from '../src/background/services/wallets'
import { localPortalUrl as portalUrl } from '../src/config/portal'
import { backupFirstMessage } from '../src/shared/miniscript-backup'
import { acceptedBroadcast, externalAddress, type FakeChain } from './fake-chain'
import {
  call,
  connect,
  failureOf,
  openWindows,
  page,
  rejectedInSaffron,
  stopWatching,
  waitingRequest,
  watchApprovalWindows,
} from './provider-harness'
import { paymentAddress, startWallet, vaultPassword } from './service-setup'

const secret = '07'.repeat(32)
const digest = createHash('sha256').update(hex.decode(secret)).digest('hex')

let chain: FakeChain
let cosigner: string
let walletId: string
let hashPath: number

// A leaf that needs the seed's key and a secret, and one that needs the key alone.
async function addHashWallet(): Promise<void> {
  const parentWalletId = (await requireActiveWallet()).id
  const { key } = await miniscriptKey(parentWalletId)
  const text = `tr(${cosigner}/<0;1>/*,{and_v(v:pk(${key}/<0;1>/*),sha256(${digest})),pk(${key}/<0;1>/*)})`

  await addMiniscriptWallet({ name: 'Vault', parentWalletId, text })

  const record = await requireActiveWallet()

  if (record.kind !== 'miniscript') throw new Error('Expected a miniscript wallet')

  walletId = record.id
  hashPath = analyzeWallet(record.descriptor, 'regtest').paths.findIndex(
    (path) => path.branch.kind === 'leaf',
  )
}

async function saveBackup(): Promise<void> {
  await exportBackup(walletId)
  await confirmBackup(walletId)
}

beforeAll(async () => {
  const cosignerSeed = await mnemonicToSeed(`${'zoo '.repeat(11)}wrong`, '')

  cosigner = keyExpressionAt(cosignerSeed, "m/87'/1'/0'", networks.regtest)
  loadMiniscript(
    readFileSync(
      new URL('../../../packages/miniscript/wasm/saffron_miniscript_bg.wasm', import.meta.url),
    ),
  )
})

beforeEach(async () => {
  chain = await startWallet()
  watchApprovalWindows()
  await addHashWallet()
})

afterEach(stopWatching)

describe('connecting a miniscript wallet', () => {
  // The window says why. The site has no connection yet, so it hears only a rejection, and can't
  // learn from it what kind of wallet is waiting.
  it('waits for its backup', async () => {
    const refused = call('requestAccounts', {})
    const requestId = await waitingRequest()

    expect(await approvalView(requestId)).toMatchObject({
      kind: 'refused',
      problem: expect.stringContaining(backupFirstMessage),
    })
    await rejectApproval(requestId)
    expect(await failureOf(refused)).toEqual(rejectedInSaffron)

    // A portal the user trusts hears why.
    const refusedPortal = call('requestAccounts', {}, portalUrl)
    const portalRequestId = await waitingRequest(2)

    await approvalView(portalRequestId)
    await rejectApproval(portalRequestId)
    expect(await failureOf(refusedPortal)).toMatchObject({
      code: providerErrorCodes.unauthorized,
      message: expect.stringContaining(backupFirstMessage),
    })

    await saveBackup()

    expect(await connect()).toHaveLength(1)
  })
})

describe('a connected miniscript wallet', () => {
  beforeEach(async () => {
    await saveBackup()
    await connect()
  })

  it('says it is a miniscript wallet, with its policy and none of its keys', async () => {
    expect(await call('getWalletInfo', null)).toEqual({
      kind: 'miniscript',
      policy: `tr(@0/**,{and_v(v:pk(@1/**),sha256(${digest})),pk(@1/**)})`,
    })
  })

  it('withholds the wallet policy if the site disconnects while it is read', async () => {
    const analysis = await import('../src/background/services/miniscript-analysis')
    const analyze = analysis.analyzeDescriptor
    vi.spyOn(analysis, 'analyzeDescriptor').mockImplementationOnce(async (...args) => {
      const result = await analyze(...args)
      await call('disconnect', {})
      return result
    })
    expect(await failureOf(call('getWalletInfo', null))).toMatchObject({
      code: providerErrorCodes.unauthorized,
    })
  })

  it('gives its addresses without a key, and refuses what needs one with 4200', async () => {
    await syncActiveWallet()

    expect(await call('getAddresses', {})).toEqual([
      expect.objectContaining({ purpose: 'ordinals', publicKey: '' }),
      expect.objectContaining({ purpose: 'payment', publicKey: '' }),
    ])

    for (const [method, params] of [
      ['getPublicKey', {}],
      ['getBitcoinUtxos', {}],
      ['signMessage', { text: 'hello' }],
      ['signPsbt', { psbt: hex.encode(new Transaction().toPSBT()) }],
    ] as const) {
      expect(await failureOf(call(method, params))).toEqual({
        code: providerErrorCodes.unsupported,
        message: scriptWalletMessage,
      })
    }

    expect(await openWindows()).toBe(0)
  })

  it('refuses a signature in the window once a locked Saffron unlocks', async () => {
    await lock()

    const refused = call('signMessage', { text: 'hello' })
    const requestId = await waitingRequest(page.requests.length + 1)

    await unlock(vaultPassword)

    expect(await approvalView(requestId)).toMatchObject({
      kind: 'refused',
      problem: scriptWalletMessage,
    })
    await rejectApproval(requestId)
    expect(await failureOf(refused)).toMatchObject({ code: providerErrorCodes.unsupported })
  })

  it('sends along the path the window chose, with its secret', async () => {
    chain.fund(await paymentAddress('receive', 0), 50_000n)

    const answer = call('sendBitcoin', { toAddress: externalAddress, satoshis: 10_000 })
    const requestId = await waitingRequest(page.requests.length + 1)
    const view = await approvalView(requestId)

    expect(view).toMatchObject({
      kind: 'send',
      sends: [
        { pathIndex: hashPath, preview: { spendPath: { hashes: [{ kind: 'sha256', digest }] } } },
        { pathIndex: hashPath + 1, preview: { spendPath: { hashes: [] } } },
      ],
    })
    await expect(approve(requestId, { walletId })).rejects.toThrow(choosePathMessage)
    await expect(approve(requestId, { walletId, pathIndex: hashPath })).rejects.toThrow(
      `This spend needs the secret for sha256(${digest})`,
    )
    await expect(
      approve(requestId, { walletId, pathIndex: hashPath, preimages: ['08'.repeat(32)] }),
    ).rejects.toThrow("A secret doesn't match any hash lock on this path")

    let broadcastHex = ''

    chain.replyToBroadcast((transactionHex) => {
      broadcastHex = transactionHex

      return acceptedBroadcast(transactionHex)
    })
    await approve(requestId, { walletId, pathIndex: hashPath, preimages: [secret] })

    const witness = Transaction.fromRaw(hex.decode(broadcastHex)).getInput(0).finalScriptWitness

    expect(await answer).toMatch(/^[0-9a-f]{64}$/)
    expect(witness?.map((item) => hex.encode(item))).toContain(secret)
  })

  it('allows only the original spend path after an unanswered broadcast', async () => {
    chain.fund(await paymentAddress('receive', 0), 50_000n)
    const broadcasts: string[] = []
    chain.replyToBroadcast((transactionHex) => {
      broadcasts.push(transactionIdOf(transactionHex))
      if (broadcasts.length === 1) throw new TypeError('Failed to fetch')

      return acceptedBroadcast(transactionHex)
    })

    const answer = call('sendBitcoin', { toAddress: externalAddress, satoshis: 10_000 })
    const requestId = await waitingRequest(page.requests.length + 1)
    const choice = { walletId, pathIndex: hashPath, preimages: [secret] }

    await approvalView(requestId)
    await expect(approve(requestId, choice)).rejects.toThrow(mayHaveGoneOutMessage)
    await expect(approve(requestId, { walletId, pathIndex: hashPath + 1 })).rejects.toThrow(
      mayHaveGoneOutMessage,
    )
    expect(broadcasts).toHaveLength(1)

    await approve(requestId, choice)
    const txid = await answer
    expect(broadcasts).toEqual([txid, txid])
  })
})
