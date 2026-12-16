import { describe, expect, it } from 'vitest'
import {
  type Broadcaster,
  broadcastTransaction,
  mayHaveGoneOutMessage,
  UnknownBroadcastError,
} from '../src/transactions/broadcast'
import { rejectionMessage } from '../src/transactions/broadcast-rejections'
import { transactionIdOf } from '../src/transactions/transaction-id'

const signed = { transactionHex: '00', txid: 'a'.repeat(64) }
const checkFirst = 'Look first.'

// A request that failed, with the status the server answered, if it answered.
function failure(message: string, status?: number): Error {
  return Object.assign(new Error(message), { status })
}

// Esplora doesn't show the transaction after the broadcast failed.
function failingBroadcast(error: Error): Broadcaster {
  return {
    broadcast: async () => {
      throw error
    },
    transactionHex: async () => {
      throw failure('HTTP 404: Transaction not found', 404)
    },
  }
}

function refusingNode(reason: string): Broadcaster {
  return failingBroadcast(
    failure(`HTTP 400: sendrawtransaction RPC error: {"code":-26,"message":"${reason}"}`, 400),
  )
}

describe('broadcast refusals', () => {
  it('tells a refusal in plain words, and keeps the node answer as the cause', async () => {
    const refusal = broadcastTransaction(
      refusingNode('min relay fee not met, 110 < 141'),
      signed,
      checkFirst,
    )

    await expect(refusal).rejects.toThrow('The fee rate is below the lowest one nodes pass on.')
    await expect(refusal).rejects.toHaveProperty(
      'cause.message',
      expect.stringContaining('min relay fee not met'),
    )
  })

  it('passes on an answer it has no words for', async () => {
    await expect(
      broadcastTransaction(refusingNode('something new'), signed, checkFirst),
    ).rejects.toThrow('something new')
  })

  it.each([
    ['no answer came', failure('Request timed out')],
    ['a proxy returned a generic bad request', failure('HTTP 400: Bad Request', 400)],
    ['the request timed out at a proxy', failure('HTTP 408: Request Timeout', 408)],
    ['a proxy rate limited the request', failure('HTTP 429: Too Many Requests', 429)],
    ['a proxy answered with a server error', failure('HTTP 502: Bad Gateway', 502)],
  ])(
    'says a broadcast may have gone out when %s and Esplora doesn’t show it',
    async (_name, error) => {
      const unknown = broadcastTransaction(failingBroadcast(error), signed, checkFirst)

      await expect(unknown).rejects.toThrow(`${mayHaveGoneOutMessage} ${checkFirst}`)
      await expect(unknown).rejects.toBeInstanceOf(UnknownBroadcastError)
      await expect(unknown).rejects.toHaveProperty('cause', error)
    },
  )

  // As the chain package's client refuses a 200 whose body isn't the transaction's ID: an error
  // with no status.
  describe('answered with something other than the transaction ID', () => {
    const transactionHex = `0200000001${'11'.repeat(32)}0000000000ffffffff01e803000000000000015100000000`
    const sent = { transactionHex, txid: transactionIdOf(transactionHex) }
    const refusedAnswer = failure("Esplora answered a broadcast without the transaction's ID")

    it('says it may have gone out when Esplora doesn’t show it', async () => {
      const unknown = broadcastTransaction(failingBroadcast(refusedAnswer), sent, checkFirst)

      await expect(unknown).rejects.toBeInstanceOf(UnknownBroadcastError)
      await expect(unknown).rejects.toThrow(`${mayHaveGoneOutMessage} ${checkFirst}`)
    })

    it('is a success when Esplora shows the transaction', async () => {
      const esplora = {
        ...failingBroadcast(refusedAnswer),
        transactionHex: async () => transactionHex,
      }

      await expect(broadcastTransaction(esplora, sent, checkFirst)).resolves.toBeUndefined()
    })
  })

  it('reads each reason the node gives', () => {
    expect(rejectionMessage('insufficient fee, rejecting replacement abc')).toContain(
      "doesn't pay enough more",
    )
    expect(rejectionMessage('mempool min fee not met, 300 < 1000')).toContain('network is busy')
    expect(rejectionMessage('bad-txns-inputs-missingorspent')).toBe(
      'One of these coins was already spent.',
    )
    expect(rejectionMessage('non-BIP68-final')).toBe("A coin's timelock hasn't passed yet.")
    expect(rejectionMessage('non-final')).toBe(
      "This transaction's timelock hasn't been reached yet.",
    )
    expect(rejectionMessage('bad-txns-premature-spend-of-coinbase')).toContain('100 confirmations')
    expect(rejectionMessage('too-long-mempool-chain, too many descendants')).toContain(
      'Wait for a confirmation',
    )
    expect(rejectionMessage('max-fee-exceeded')).toBe('The fee is higher than the node accepts.')
    expect(rejectionMessage('dust')).toBe('An output is too small for nodes to pass on.')
    expect(
      rejectionMessage('mandatory-script-verify-flag-failed (Invalid Schnorr signature)'),
    ).toContain('refused a signature')
  })
})
