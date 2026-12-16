import { rejectionMessage } from './broadcast-rejections'
import { transactionIdOf } from './transaction-id'

// A failed `broadcast` carries the HTTP status as the error's `status` when the server answered,
// as the chain package's requests do, and none when no answer came.
export type Broadcaster = {
  broadcast(transactionHex: string): Promise<string>
  transactionHex(txid: string): Promise<string>
}

export const mayHaveGoneOutMessage = "This may have gone out, though the server didn't say so."

// A broadcast the server didn't refuse, which Esplora doesn't show yet.
export class UnknownBroadcastError extends Error {}

// If the broadcast reached the node but its answer was lost, or another member already sent it,
// a transaction Esplora knows is a success, so nobody is asked to pay twice. A refusal is told in
// plain words. Any other failure may have gone out, so its error says so, with the caller's words
// for where to look before sending again: sending the same transaction again is safe, building
// another pays twice. Nothing is retried.
export async function broadcastTransaction(
  esplora: Broadcaster,
  signed: { transactionHex: string; txid: string },
  checkFirst: string,
): Promise<void> {
  try {
    await esplora.broadcast(signed.transactionHex)
  } catch (error) {
    if (await isKnown(esplora, signed.txid)) return
    if (!isRefusal(error)) {
      throw new UnknownBroadcastError(`${mayHaveGoneOutMessage} ${checkFirst}`, { cause: error })
    }

    const message = rejectionMessage(error.message)

    if (message) throw new Error(message, { cause: error })

    throw error
  }
}

// A proxy can return a 4xx too. Look for Esplora's answer from the node.
function isRefusal(error: unknown): error is Error {
  const status = (error as { status?: unknown } | null)?.status

  return (
    error instanceof Error &&
    status === 400 &&
    error.message.startsWith('HTTP 400: sendrawtransaction RPC error:')
  )
}

async function isKnown(esplora: Broadcaster, txid: string): Promise<boolean> {
  try {
    return transactionIdOf(await esplora.transactionHex(txid)) === txid
  } catch {
    return false
  }
}
