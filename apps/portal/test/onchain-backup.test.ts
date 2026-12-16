import type { BackupLookup } from '@saffron/chain'
import {
  backupCommit,
  backupInscriptionTxid,
  backupReveal,
  mayHaveGoneOutMessage,
  networks,
  newRevealKey,
  readBackupInscription,
  transactionIdOf,
} from '@saffron/core'
import {
  backupFile,
  backupLookupTags,
  encryptBackup,
  encryptedBackupText,
  openingPublicKeys,
  shownKeyNames,
  type WalletAnalysis,
} from '@saffron/miniscript'
import { providerErrorCodes, type SaffronProvider } from '@saffron/provider'
import { hex } from '@scure/base'
import { parseHTML } from 'linkedom'
import { h, render } from 'preact'
import { act } from 'preact/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  backUpOnChain,
  backupWaitsMessage,
  checkRevealFirst,
  finishBackup,
  waitingBackup,
  walletBackupOnChain,
} from '../src/onchain/onchain-backup'
import {
  type PendingReveal,
  pendingReveals,
  savePendingReveal,
  updatePendingReveal,
} from '../src/onchain/pending-reveals'
import { requireSaffron, saffronInBrowser } from '../src/saffron'
import type { BuiltWallet } from '../src/setup/wallet-setup'
import { OnChainBackup } from '../src/ui/components/onchain-backup'
import { loadEngine } from './engine'
import { accountKey, testWallet } from './wallet-fixtures'

vi.mock('../src/config', () => ({
  relayOrigin: () => 'http://relay.test',
  esploraUrl: () => 'http://esplora.test',
  ordUrl: () => 'http://ord.test',
}))
vi.mock('../src/saffron', () => ({ requireSaffron: vi.fn(), saffronInBrowser: vi.fn() }))

const { window, document } = parseHTML('<!doctype html><html><body><main></main></body></html>')

Object.assign(globalThis, { window, document })

type Request = { route: string; body: string | null }

const checksum = 'fhnvke4c'
const commitTxid = 'ab'.repeat(32)

function newPending(): PendingReveal {
  const { network, ...source } = {
    revealKey: newRevealKey(),
    text: 'QklQMTM4AQ',
    tags: ['ef'.repeat(32)],
    network: networks.regtest,
  }

  return {
    ...source,
    ...backupCommit({ ...source, network }, 2),
    commitTxid: null,
    attemptedInscriptionId: null,
    inscriptionId: null,
  }
}

// The reveal of this commit coin, as finishing the backup builds it.
function revealOf(pending: PendingReveal): { hex: string; inscriptionId: string } {
  return backupReveal(
    { ...pending, network: networks.regtest },
    { txid: commitTxid, vout: 1, amount: pending.amount },
  )
}

// The record once its reveal of this commit coin went out.
function revealed(pending: PendingReveal): PendingReveal {
  const { inscriptionId } = revealOf(pending)

  return { ...pending, commitTxid, attemptedInscriptionId: inscriptionId, inscriptionId }
}

// Esplora's answer for a transaction it knows, as far as the portal reads it: in its mempool, or
// in a block.
function knownTransaction(txid: string, inBlock = false): () => Response {
  const status = inBlock
    ? { confirmed: true, block_height: 100, block_hash: '00'.repeat(32), block_time: 1_700_000_000 }
    : { confirmed: false }

  return () =>
    Response.json({
      txid,
      status,
      weight: 600,
      vin: [{ txid: 'ee'.repeat(32), vout: 0, prevout: { value: 1_000 } }],
      vout: [{ value: 330 }],
    })
}

// The relay's answer to a filing it takes.
function taken(): Response {
  return new Response(null, { status: 204 })
}

// Esplora's answer for a commit address whose coin is spent, or was never paid.
function noCoin(): Response {
  return Response.json([])
}

function paid(pending: PendingReveal): () => Response {
  return () =>
    Response.json([
      { txid: commitTxid, vout: 1, value: Number(pending.amount), status: { confirmed: false } },
    ])
}

function builtWallet(): BuiltWallet {
  loadEngine()

  const { analysis } = testWallet('pk(@0)', [accountKey(0)])

  return { analysis, backup: { contents: 'QklQMTM4AQ' } } as BuiltWallet
}

// Esplora's answer to a broadcast its node took: the transaction's ID.
function acceptedBroadcast(transactionHex: string | null): Response {
  return new Response(transactionIdOf(transactionHex ?? ''))
}

// Esplora and the relay, as far as finishing a backup reaches them.
function serve(answers: Record<string, (body: string | null) => Response>): Request[] {
  const requests: Request[] = []

  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const route = `${init.method ?? 'GET'} ${url}`
    const body = typeof init.body === 'string' ? init.body : null

    requests.push({ route, body })

    return answers[route]?.(body) ?? new Response('not found', { status: 404 })
  })

  return requests
}

beforeEach(() => localStorage.clear())
afterEach(() => vi.unstubAllGlobals())

describe('finishing a backup on chain', () => {
  // A reveal in the mempool can still be dropped, or the payment it spends replaced, and only its
  // key reveals the commit again.
  it('reveals a commit Saffron paid while the page was closed, files it, and keeps the key while no block holds the reveal', async () => {
    const pending = newPending()

    await savePendingReveal(checksum, pending)

    const requests = serve({
      [`GET http://esplora.test/address/${pending.address}/utxo`]: paid(pending),
      'POST http://esplora.test/tx': acceptedBroadcast,
      'POST http://relay.test/backups/regtest': taken,
    })
    const finished = await finishBackup(checksum, 'regtest', 0)
    const broadcast = requests.find(({ route }) => route === 'POST http://esplora.test/tx')
    const filed = requests.find(({ route }) => route.startsWith('POST http://relay.test'))
    const { inscriptionId } = revealOf(pending)

    expect(finished).toBeNull()
    expect(readBackupInscription(broadcast?.body ?? '')).toEqual({
      text: pending.text,
      tags: pending.tags,
    })
    expect(JSON.parse(filed?.body ?? '{}')).toEqual({ inscriptionId })
    expect(pendingReveals(checksum)).toEqual([
      { ...pending, attemptedInscriptionId: inscriptionId, inscriptionId },
    ])
    expect(waitingBackup(checksum)).toEqual({ stage: 'revealed' })
  })

  describe('after its reveal went out', () => {
    function revealTxid(pending: PendingReveal): string {
      return backupInscriptionTxid(revealOf(pending).inscriptionId) ?? ''
    }

    it('files it again at each look while no block holds it, and keeps the key', async () => {
      const pending = revealed(newPending())
      const txid = revealTxid(pending)

      await savePendingReveal(checksum, pending)

      const requests = serve({
        [`GET http://esplora.test/tx/${txid}`]: knownTransaction(txid),
        'POST http://relay.test/backups/regtest': taken,
      })

      expect(await finishBackup(checksum, 'regtest', 0)).toBeNull()
      expect(requests.map(({ route }) => route)).toEqual([
        `GET http://esplora.test/tx/${txid}`,
        'POST http://relay.test/backups/regtest',
      ])
      expect(pendingReveals(checksum)).toEqual([pending])
    })

    // Anyone who sees the commit address can pay it its amount again, and one backup takes one
    // reveal.
    it("spends no other coin of the commit's amount on a second reveal", async () => {
      const pending = revealed(newPending())
      const txid = revealTxid(pending)
      const other = { txid: 'cd'.repeat(32), vout: 0, value: Number(pending.amount) }

      await savePendingReveal(checksum, pending)

      const requests = serve({
        [`GET http://esplora.test/address/${pending.address}/utxo`]: () =>
          Response.json([{ ...other, status: { confirmed: false } }]),
        [`GET http://esplora.test/tx/${txid}`]: knownTransaction(txid, true),
        'POST http://esplora.test/tx': acceptedBroadcast,
        'POST http://relay.test/backups/regtest': taken,
      })

      expect(await finishBackup(checksum, 'regtest', 0)).toBe(pending.inscriptionId)
      expect(requests.map(({ route }) => route)).not.toContain('POST http://esplora.test/tx')
    })

    it('forgets the key once a block holds it', async () => {
      const pending = revealed(newPending())
      const txid = revealTxid(pending)

      await savePendingReveal(checksum, pending)
      serve({
        [`GET http://esplora.test/address/${pending.address}/utxo`]: noCoin,
        [`GET http://esplora.test/tx/${txid}`]: knownTransaction(txid, true),
        'POST http://relay.test/backups/regtest': taken,
      })

      expect(await finishBackup(checksum, 'regtest', 0)).toBe(pending.inscriptionId)
      expect(pendingReveals(checksum)).toEqual([])
    })

    it('files a confirmed reveal whose ID the portal saved only after broadcast', async () => {
      const pending = revealed(newPending())
      const { attemptedInscriptionId: _absent, revealKey, amount, ...stored } = pending
      const txid = revealTxid(pending)

      localStorage.setItem(
        'saffron-portal-pending-reveals',
        JSON.stringify({
          [checksum]: [{ ...stored, revealKey: hex.encode(revealKey), amount: String(amount) }],
        }),
      )
      const requests = serve({
        [`GET http://esplora.test/address/${pending.address}/utxo`]: noCoin,
        [`GET http://esplora.test/tx/${txid}`]: knownTransaction(txid, true),
        'POST http://relay.test/backups/regtest': taken,
      })

      expect(await finishBackup(checksum, 'regtest', 0)).toBe(pending.inscriptionId)
      expect(requests.at(-1)).toEqual({
        route: 'POST http://relay.test/backups/regtest',
        body: JSON.stringify({ inscriptionId: pending.inscriptionId }),
      })
      expect(pendingReveals(checksum)).toEqual([])
    })

    it('waits for its payment again once Esplora knows neither the reveal nor the commit coin', async () => {
      const pending = revealed(newPending())

      await savePendingReveal(checksum, pending)

      const requests = serve({
        [`GET http://esplora.test/address/${pending.address}/utxo`]: noCoin,
      })

      expect(await finishBackup(checksum, 'regtest', 0)).toBeNull()
      expect(requests.map(({ route }) => route)).not.toContain(
        'POST http://relay.test/backups/regtest',
      )
      expect(pendingReveals(checksum)).toEqual([{ ...pending, inscriptionId: null }])
      expect(waitingBackup(checksum)).toEqual({ stage: 'paid', commitTxid })
    })

    // A fee bump of the commit pays the same address again in another transaction, which drops the
    // reveal of the first.
    it('reveals the payment that replaced the one it spent', async () => {
      const pending = revealed(newPending())
      const replacement = { txid: 'ba'.repeat(32), vout: 0, amount: pending.amount }
      const again = backupReveal({ ...pending, network: networks.regtest }, replacement)

      await savePendingReveal(checksum, pending)

      const requests = serve({
        [`GET http://esplora.test/address/${pending.address}/utxo`]: () =>
          Response.json([
            {
              txid: replacement.txid,
              vout: replacement.vout,
              value: Number(pending.amount),
              status: { confirmed: false },
            },
          ]),
        'POST http://esplora.test/tx': acceptedBroadcast,
        'POST http://relay.test/backups/regtest': taken,
      })
      const finished = await finishBackup(checksum, 'regtest', 0)
      const broadcast = requests.find(({ route }) => route === 'POST http://esplora.test/tx')

      expect(finished).toBeNull()
      expect(`${transactionIdOf(broadcast?.body ?? '')}i0`).toBe(again.inscriptionId)
      expect(again.inscriptionId).not.toBe(pending.inscriptionId)
      expect(pendingReveals(checksum)).toEqual([
        {
          ...pending,
          attemptedInscriptionId: again.inscriptionId,
          inscriptionId: again.inscriptionId,
        },
      ])
    })
  })

  it('says a reveal a proxy failed may have gone out, and keeps the key', async () => {
    const pending = newPending()

    await savePendingReveal(checksum, pending)
    serve({
      [`GET http://esplora.test/address/${pending.address}/utxo`]: paid(pending),
      'POST http://esplora.test/tx': () => new Response('Bad Gateway', { status: 502 }),
    })

    await expect(finishBackup(checksum, 'regtest', 0)).rejects.toThrow(
      `${mayHaveGoneOutMessage} ${checkRevealFirst}`,
    )
    expect(pendingReveals(checksum)).toEqual([
      { ...pending, attemptedInscriptionId: revealOf(pending).inscriptionId },
    ])
    expect(waitingBackup(checksum)).toEqual({ stage: 'asked' })
  })

  describe('after a reveal that may have gone out', () => {
    const failedBroadcast = () => new Response('Bad Gateway', { status: 502 })

    // Its inscription ID, and the reveal's txid.
    async function triedOnce(
      pending: PendingReveal,
    ): Promise<{ inscriptionId: string; txid: string }> {
      await savePendingReveal(checksum, pending)
      serve({
        [`GET http://esplora.test/address/${pending.address}/utxo`]: paid(pending),
        'POST http://esplora.test/tx': failedBroadcast,
      })
      await expect(finishBackup(checksum, 'regtest', 0)).rejects.toThrow(mayHaveGoneOutMessage)

      const { inscriptionId } = revealOf(pending)

      return { inscriptionId, txid: backupInscriptionTxid(inscriptionId) ?? '' }
    }

    it('files it at the next look once Esplora knows it, though the commit coin is gone', async () => {
      const pending = newPending()
      const { inscriptionId, txid } = await triedOnce(pending)
      const requests = serve({
        [`GET http://esplora.test/address/${pending.address}/utxo`]: noCoin,
        [`GET http://esplora.test/tx/${txid}`]: knownTransaction(txid),
        'POST http://relay.test/backups/regtest': taken,
      })

      expect(await finishBackup(checksum, 'regtest', 0)).toBeNull()
      expect(requests.map(({ route }) => route)).not.toContain('POST http://esplora.test/tx')
      expect(requests.at(-1)).toEqual({
        route: 'POST http://relay.test/backups/regtest',
        body: JSON.stringify({ inscriptionId }),
      })
      expect(pendingReveals(checksum)).toEqual([
        { ...pending, attemptedInscriptionId: inscriptionId, inscriptionId },
      ])
    })

    it('files it and forgets the key at the next look, when a block holds it by then', async () => {
      const pending = newPending()
      const { inscriptionId, txid } = await triedOnce(pending)

      serve({
        [`GET http://esplora.test/address/${pending.address}/utxo`]: noCoin,
        [`GET http://esplora.test/tx/${txid}`]: knownTransaction(txid, true),
        'POST http://relay.test/backups/regtest': taken,
      })

      expect(await finishBackup(checksum, 'regtest', 0)).toBe(inscriptionId)
      expect(pendingReveals(checksum)).toEqual([])
    })

    it('broadcasts it again while the commit coin is still there, and files it', async () => {
      const pending = newPending()
      const { inscriptionId } = await triedOnce(pending)
      const requests = serve({
        [`GET http://esplora.test/address/${pending.address}/utxo`]: paid(pending),
        'POST http://esplora.test/tx': acceptedBroadcast,
        'POST http://relay.test/backups/regtest': taken,
      })

      expect(await finishBackup(checksum, 'regtest', 0)).toBeNull()
      expect(requests.map(({ route }) => route)).toContain('POST http://esplora.test/tx')
      expect(pendingReveals(checksum)).toEqual([
        { ...pending, attemptedInscriptionId: inscriptionId, inscriptionId },
      ])
    })

    it('keeps waiting while Esplora shows neither the commit coin nor the reveal', async () => {
      const pending = newPending()
      const { inscriptionId, txid } = await triedOnce(pending)
      const requests = serve({
        [`GET http://esplora.test/address/${pending.address}/utxo`]: noCoin,
      })

      expect(await finishBackup(checksum, 'regtest', 0)).toBeNull()
      expect(requests.map(({ route }) => route)).toContain(`GET http://esplora.test/tx/${txid}`)
      expect(pendingReveals(checksum)).toEqual([
        { ...pending, attemptedInscriptionId: inscriptionId },
      ])
      expect(waitingBackup(checksum)).toEqual({ stage: 'asked' })
    })
  })

  it("keeps the reveal key while the commit isn't paid", async () => {
    const pending = newPending()

    await savePendingReveal(checksum, pending)
    serve({
      [`GET http://esplora.test/address/${pending.address}/utxo`]: noCoin,
    })

    expect(await finishBackup(checksum, 'regtest', 0)).toBeNull()
    expect(pendingReveals(checksum)).toEqual([pending])
  })

  it("reveals Saffron's payment, not another coin of its amount at the same address", async () => {
    const pending = { ...newPending(), commitTxid }
    const { inscriptionId } = revealOf(pending)
    const coin = { vout: 1, value: Number(pending.amount), status: { confirmed: false } }

    await savePendingReveal(checksum, pending)
    serve({
      [`GET http://esplora.test/address/${pending.address}/utxo`]: () =>
        Response.json([
          { ...coin, txid: 'cd'.repeat(32) },
          { ...coin, txid: commitTxid },
        ]),
      'POST http://esplora.test/tx': acceptedBroadcast,
      'POST http://relay.test/backups/regtest': taken,
    })

    expect(await finishBackup(checksum, 'regtest', 0)).toBeNull()
    expect(pendingReveals(checksum)).toEqual([
      { ...pending, attemptedInscriptionId: inscriptionId, inscriptionId },
    ])
  })

  it('reveals whichever of two payments Esplora shows, and keeps the keys of both', async () => {
    const first = newPending()
    const second = newPending()
    const { inscriptionId } = revealOf(second)

    await savePendingReveal(checksum, first)
    await savePendingReveal(checksum, second)
    serve({
      [`GET http://esplora.test/address/${first.address}/utxo`]: noCoin,
      [`GET http://esplora.test/address/${second.address}/utxo`]: paid(second),
      'POST http://esplora.test/tx': acceptedBroadcast,
      'POST http://relay.test/backups/regtest': taken,
    })

    expect(await finishBackup(checksum, 'regtest', 0)).toBeNull()
    expect(pendingReveals(checksum)).toEqual([
      first,
      { ...second, attemptedInscriptionId: inscriptionId, inscriptionId },
    ])
  })

  it('keeps both keys when another tab saves a commit between the read and write', async () => {
    const first = newPending()
    const second = newPending()
    const write = localStorage.setItem.bind(localStorage)
    let saving: Promise<void> | undefined
    const storage = vi.spyOn(localStorage, 'setItem').mockImplementationOnce((key, value) => {
      saving = savePendingReveal(checksum, second)
      write(key, value)
    })

    try {
      await savePendingReveal(checksum, first)
      await saving
      expect(pendingReveals(checksum)).toEqual([first, second])
    } finally {
      storage.mockRestore()
    }
  })

  it('reads a backup stored before a wallet kept a list, with no word of whether Saffron paid', () => {
    const { commitTxid: _unknown, revealKey, amount, ...stored } = newPending()

    localStorage.setItem(
      'saffron-portal-pending-reveals',
      JSON.stringify({
        [checksum]: { ...stored, revealKey: hex.encode(revealKey), amount: String(amount) },
      }),
    )

    expect(pendingReveals(checksum)).toEqual([{ ...stored, revealKey, amount, commitTxid: null }])
    expect(waitingBackup(checksum)).toEqual({ stage: 'asked' })
  })
})

describe('starting a backup on chain', () => {
  const saffron = {
    requestAccounts: vi.fn(async () => []),
    getNetwork: vi.fn(async () => 'regtest'),
    sendBitcoin: vi.fn(async (): Promise<string> => {
      throw Object.assign(new Error('User rejected the request'), {
        code: providerErrorCodes.userRejected,
      })
    }),
  }

  beforeEach(() => {
    vi.mocked(requireSaffron).mockReturnValue(saffron as never)
    saffron.sendBitcoin.mockClear()
    serve({ 'GET http://esplora.test/fee-estimates': () => Response.json({}) })
  })

  it('asks Saffron for nothing over a backup that waits, unless the member starts another', async () => {
    const wallet = builtWallet()
    const pending = newPending()

    await savePendingReveal(wallet.analysis.checksum, pending)

    await expect(backUpOnChain(wallet, 'regtest', false)).rejects.toThrow(backupWaitsMessage)
    expect(saffron.sendBitcoin).not.toHaveBeenCalled()
    expect(pendingReveals(wallet.analysis.checksum)).toEqual([pending])
  })

  it.each([false, true])(
    "keeps another tab's progress when payment answers late (confirmed: %s)",
    async (confirmed) => {
      const wallet = builtWallet()
      const { checksum } = wallet.analysis
      let expected: PendingReveal | undefined

      saffron.sendBitcoin.mockImplementationOnce(async () => {
        const [pending] = pendingReveals(checksum)

        if (!pending) throw new Error('Missing commit')

        expected = revealed(pending)
        const txid = backupInscriptionTxid(expected.inscriptionId ?? '') ?? ''

        serve({
          [`GET http://esplora.test/address/${pending.address}/utxo`]: paid(pending),
          'POST http://esplora.test/tx': acceptedBroadcast,
          'POST http://relay.test/backups/regtest': taken,
        })
        await finishBackup(checksum, 'regtest', 0)

        // The commit coin is spent. Only the stored reveal ID can find the backup now.
        serve({
          [`GET http://esplora.test/tx/${txid}`]: knownTransaction(txid, confirmed),
          'POST http://relay.test/backups/regtest': taken,
        })
        if (confirmed) await finishBackup(checksum, 'regtest', 0)

        return commitTxid
      })

      const result = backUpOnChain(wallet, 'regtest', false)

      if (confirmed) {
        await expect(result).rejects.toThrow('This backup changed in another tab')
        expect(pendingReveals(checksum)).toEqual([])
      } else {
        expect(await result).toBeNull()
        expect(pendingReveals(checksum)).toEqual([expected])
      }
    },
  )

  // Only its key spends a commit, and the page can go away while Saffron's window is open, so the
  // key that waits is never written over: both are stored before Saffron answers.
  it('keeps the key of a backup that waits beside another, before Saffron answers and after it is turned down', async () => {
    const wallet = builtWallet()
    const { checksum } = wallet.analysis
    const pending = newPending()
    let whileAsked: PendingReveal[] = []

    await savePendingReveal(checksum, pending)
    serve({
      'GET http://esplora.test/fee-estimates': () => Response.json({}),
      [`GET http://esplora.test/address/${pending.address}/utxo`]: noCoin,
    })
    saffron.sendBitcoin.mockImplementationOnce(async () => {
      whileAsked = pendingReveals(checksum)

      throw new Error('User rejected the request')
    })

    await expect(backUpOnChain(wallet, 'regtest', true)).rejects.toThrow('User rejected')
    expect(whileAsked).toHaveLength(2)
    expect(whileAsked[0]).toEqual(pending)
    expect(pendingReveals(checksum)).toEqual([pending])
  })

  it('looks once more before another payment, and pays for none once that look reveals the one Esplora now shows', async () => {
    const wallet = builtWallet()
    const { checksum } = wallet.analysis
    const pending = newPending()
    const { inscriptionId } = revealOf(pending)

    await savePendingReveal(checksum, pending)
    serve({
      [`GET http://esplora.test/address/${pending.address}/utxo`]: paid(pending),
      'POST http://esplora.test/tx': acceptedBroadcast,
      'POST http://relay.test/backups/regtest': taken,
    })

    expect(await backUpOnChain(wallet, 'regtest', true)).toBeNull()
    expect(saffron.sendBitcoin).not.toHaveBeenCalled()
    expect(pendingReveals(checksum)).toEqual([
      { ...pending, attemptedInscriptionId: inscriptionId, inscriptionId },
    ])
  })

  it('pays for no other backup while a reveal waits for its block', async () => {
    const wallet = builtWallet()
    const { checksum } = wallet.analysis
    const pending = revealed(newPending())
    const txid = backupInscriptionTxid(pending.inscriptionId ?? '') ?? ''

    await savePendingReveal(checksum, pending)
    serve({
      [`GET http://esplora.test/address/${pending.address}/utxo`]: noCoin,
      [`GET http://esplora.test/tx/${txid}`]: knownTransaction(txid),
      'POST http://relay.test/backups/regtest': taken,
    })

    expect(await backUpOnChain(wallet, 'regtest', true)).toBeNull()
    expect(saffron.sendBitcoin).not.toHaveBeenCalled()
    expect(pendingReveals(checksum)).toEqual([pending])
  })

  it("keeps the key when Saffron stopped before answering, which doesn't say it didn't pay", async () => {
    const wallet = builtWallet()

    saffron.sendBitcoin.mockRejectedValueOnce(
      Object.assign(new Error('Saffron stopped before answering'), {
        code: providerErrorCodes.internal,
      }),
    )

    await expect(backUpOnChain(wallet, 'regtest', false)).rejects.toThrow('stopped')
    expect(waitingBackup(wallet.analysis.checksum)).toEqual({ stage: 'asked' })
  })

  it('keeps the key when Saffron says the payment may have gone out', async () => {
    const wallet = builtWallet()

    saffron.sendBitcoin.mockRejectedValueOnce(
      Object.assign(new Error(mayHaveGoneOutMessage), {
        code: providerErrorCodes.broadcastUnknown,
      }),
    )

    await expect(backUpOnChain(wallet, 'regtest', false)).rejects.toThrow(mayHaveGoneOutMessage)
    expect(waitingBackup(wallet.analysis.checksum)).toEqual({ stage: 'asked' })
  })

  it('keeps nothing for a first payment the member turns down', async () => {
    const wallet = builtWallet()

    await expect(backUpOnChain(wallet, 'regtest', false)).rejects.toThrow('User rejected')
    expect(pendingReveals(wallet.analysis.checksum)).toEqual([])
  })
})

describe('looking a backup up on chain', () => {
  const filed = new Map<string, string[]>()
  const reveals = new Map<string, string>()
  const inBlocks = new Set<string>()

  beforeEach(() => {
    filed.clear()
    reveals.clear()
    inBlocks.clear()
  })

  function wallet(): WalletAnalysis {
    loadEngine()

    return testWallet('thresh(2,pk(@0),pk(@1))', [accountKey(0), accountKey(1)], 'tr').analysis
  }

  // A backup of the wallet as anyone who knows its keys can write one, for the keys they pick.
  function writtenBackup(analysis: WalletAnalysis, publicKeys: Uint8Array[]): string {
    const details = {
      name: 'Vault',
      network: 'regtest',
      keyNames: shownKeyNames(analysis, []),
      createdAtHeight: 100,
    }

    return encryptedBackupText(
      encryptBackup({
        publicKeys,
        contents: [
          { kind: 'descriptor', text: analysis.descriptor },
          {
            kind: 'vendor',
            tag: new TextEncoder().encode('saffron'),
            data: new TextEncoder().encode(JSON.stringify(details)),
          },
        ],
      }),
    )
  }

  // Inscribed and burned, in a block unless its reveal still waits in the mempool, and filed under
  // these tags.
  function inscribed(text: string, tags: string[], inBlock = true): string {
    const source = { revealKey: newRevealKey(), text, tags, network: networks.regtest }
    const { amount } = backupCommit(source, 1)
    const reveal = backupReveal(source, { txid: hex.encode(newRevealKey()), vout: 0, amount })
    const txid = backupInscriptionTxid(reveal.inscriptionId) ?? ''

    reveals.set(txid, reveal.hex)
    if (inBlock) inBlocks.add(txid)

    for (const tag of tags) filed.set(tag, [...(filed.get(tag) ?? []), reveal.inscriptionId])

    return reveal.inscriptionId
  }

  // The relay's index, asked for all the tags together, and Esplora's reveals.
  function serveFiled(tags: string[]): void {
    const lookup: BackupLookup = {
      filed: Object.fromEntries(tags.map((tag) => [tag, filed.get(tag) ?? []])),
    }

    serve({
      [`GET http://relay.test/backups/regtest?tags=${tags.join(',')}`]: () => Response.json(lookup),
      ...Object.fromEntries(
        [...reveals].flatMap(([txid, reveal]) => [
          [`GET http://esplora.test/tx/${txid}/hex`, () => new Response(reveal)],
          [
            `GET http://esplora.test/tx/${txid}/status`,
            () =>
              Response.json(
                inBlocks.has(txid)
                  ? {
                      confirmed: true,
                      block_height: 100,
                      block_hash: '00'.repeat(32),
                      block_time: 1_700_000_000,
                    }
                  : { confirmed: false },
              ),
          ],
          [`GET http://esplora.test/tx/${txid}`, knownTransaction(txid, inBlocks.has(txid))],
        ]),
      ),
    })
  }

  function backupOf(analysis: WalletAnalysis): string {
    return backupFile({
      name: 'Vault',
      network: 'regtest',
      analysis,
      keyNames: shownKeyNames(analysis, []),
      createdAtHeight: 100,
    }).contents
  }

  // A cosigner can file a backup that only their own key opens, under every key's tag; for the
  // others the row offers Back up on chain all the same.
  it('reads a wallet as backed up only from a backup each of its keys opens', async () => {
    const analysis = wallet()
    const [first] = openingPublicKeys(analysis, 'regtest')
    const tags = backupLookupTags(analysis, 'regtest')

    inscribed(writtenBackup(analysis, [first as Uint8Array]), tags)
    serveFiled(tags)

    expect(await walletBackupOnChain(analysis, 'regtest')).toBeNull()

    const kept = inscribed(backupOf(analysis), tags)

    serveFiled(tags)

    expect(await walletBackupOnChain(analysis, 'regtest')).toBe(kept)
  })

  // The index files a reveal as soon as it is broadcast, and one in the mempool can still be
  // dropped, or the payment it spends replaced.
  it('reads a wallet as backed up only once a block holds the reveal', async () => {
    const analysis = wallet()
    const tags = backupLookupTags(analysis, 'regtest')
    const waiting = inscribed(backupOf(analysis), tags, false)

    serveFiled(tags)

    expect(await walletBackupOnChain(analysis, 'regtest')).toBeNull()

    inBlocks.add(backupInscriptionTxid(waiting) ?? '')
    serveFiled(tags)

    expect(await walletBackupOnChain(analysis, 'regtest')).toBe(waiting)
  })
})

describe('a backup that waits', () => {
  it('says what this browser knows of it: asked, paid, or revealed', async () => {
    const pending = newPending()

    expect(waitingBackup(checksum)).toBeNull()

    await savePendingReveal(checksum, pending)
    expect(waitingBackup(checksum)).toEqual({ stage: 'asked' })

    await updatePendingReveal(checksum, pending, { commitTxid })
    expect(waitingBackup(checksum)).toEqual({ stage: 'paid', commitTxid })

    const { inscriptionId } = revealOf(pending)

    await updatePendingReveal(checksum, pending, {
      attemptedInscriptionId: inscriptionId,
      inscriptionId,
    })
    expect(waitingBackup(checksum)).toEqual({ stage: 'revealed' })
    expect(pendingReveals(checksum)).toEqual([revealed(pending)])
  })
})

describe('the Backup row', () => {
  const burnWarning =
    'If Saffron warns that the payment spends an inscription, reject it; the backup would destroy the inscription.'

  function row(): Element {
    const root = document.querySelector('main')

    if (!root) throw new Error('The test document has no root')

    return root
  }

  // Shown afresh, so it looks the backup up as it does when the page opens.
  async function showRow(wallet: BuiltWallet): Promise<void> {
    await act(() => {
      render(null, row())
      render(h(OnChainBackup, { wallet, network: 'regtest' }), row())
    })
    await settle()
  }

  async function settle(): Promise<void> {
    for (let turn = 0; turn < 20; turn += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
    }
  }

  beforeEach(() => {
    vi.mocked(saffronInBrowser).mockReturnValue({} as SaffronProvider)
  })

  afterEach(async () => {
    await act(() => {
      render(null, row())
    })
  })

  it('says a payment that takes an inscription would destroy it, while it offers to pay and not once the backup is kept', async () => {
    const wallet = builtWallet()
    const tags = backupLookupTags(wallet.analysis, 'regtest')
    const lookup: BackupLookup = { filed: Object.fromEntries(tags.map((tag) => [tag, []])) }

    serve({
      [`GET http://relay.test/backups/regtest?tags=${tags.join(',')}`]: () => Response.json(lookup),
    })
    await showRow(wallet)

    expect([...row().querySelectorAll('button')].map((button) => button.textContent)).toEqual([
      'Back up on chain',
    ])
    expect(row().textContent).toContain(burnWarning)

    const pending = revealed(newPending())
    const txid = backupInscriptionTxid(pending.inscriptionId ?? '') ?? ''

    await savePendingReveal(wallet.analysis.checksum, pending)
    serve({
      [`GET http://esplora.test/address/${pending.address}/utxo`]: noCoin,
      [`GET http://esplora.test/tx/${txid}`]: knownTransaction(txid, true),
      'POST http://relay.test/backups/regtest': taken,
    })
    await showRow(wallet)

    expect(row().textContent).toContain('Inscribed for good')
    expect(row().textContent).not.toContain(burnWarning)
  })

  it('says a backup whose reveal is out waits for a block, offers no payment meanwhile, and says it is kept once a block holds it', async () => {
    const wallet = builtWallet()
    const tags = backupLookupTags(wallet.analysis, 'regtest')
    const lookup: BackupLookup = { filed: Object.fromEntries(tags.map((tag) => [tag, []])) }
    const pending = revealed(newPending())
    const txid = backupInscriptionTxid(pending.inscriptionId ?? '') ?? ''
    const answers = {
      [`GET http://relay.test/backups/regtest?tags=${tags.join(',')}`]: () => Response.json(lookup),
      [`GET http://esplora.test/address/${pending.address}/utxo`]: noCoin,
      'POST http://relay.test/backups/regtest': taken,
    }

    await savePendingReveal(wallet.analysis.checksum, pending)
    serve({ ...answers, [`GET http://esplora.test/tx/${txid}`]: knownTransaction(txid) })
    await showRow(wallet)

    expect(row().textContent).toContain(
      'This backup is inscribed, and waits for a block to confirm it.',
    )
    expect(row().textContent).not.toContain('Inscribed for good')
    expect(row().textContent).not.toContain(burnWarning)
    expect([...row().querySelectorAll('button')].map((button) => button.textContent)).toEqual([
      'Check again',
    ])

    serve({ ...answers, [`GET http://esplora.test/tx/${txid}`]: knownTransaction(txid, true) })
    await act(() => {
      row().querySelector('button')?.click()
    })
    await settle()

    expect(row().textContent).toContain('Inscribed for good')
    expect(pendingReveals(wallet.analysis.checksum)).toEqual([])
  })
})
