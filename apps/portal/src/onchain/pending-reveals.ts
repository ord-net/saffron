import { hex } from '@scure/base'

// A backup whose commit Saffron was asked to pay, kept in this browser until its reveal is in a
// block, so a page closed meanwhile still finishes it, and the commit isn't lost: until then the
// reveal can be dropped, or the payment it spends replaced, and only this key reveals the commit
// again. The reveal key spends only that commit, so one that waits is never written over: a wallet
// keeps a list, by its descriptor checksum, each one found by its commit's address.
export type PendingReveal = {
  revealKey: Uint8Array
  text: string
  tags: string[]
  address: string
  amount: bigint
  commitTxid: string | null // once Saffron answered that it paid
  attemptedInscriptionId: string | null // the last reveal's, from just before its broadcast
  inscriptionId: string | null // while the last look found the reveal out
}

type StoredReveal = Omit<
  PendingReveal,
  'revealKey' | 'amount' | 'commitTxid' | 'attemptedInscriptionId'
> & {
  revealKey: string
  amount: string
  commitTxid?: string | null // absent in one stored before Saffron's answer was kept
  attemptedInscriptionId?: string | null // older records kept only the ID after broadcast
}

const storageKey = 'saffron-portal-pending-reveals'
const changedMessage = 'This backup changed in another tab. Reload the page to check it.'

// One stored before a wallet kept a list is a list of one.
function listOf(entry: StoredReveal | StoredReveal[] | undefined): StoredReveal[] {
  return entry ? [entry].flat() : []
}

function attemptedId(stored: StoredReveal): string | null {
  return stored.attemptedInscriptionId ?? stored.inscriptionId
}

export function pendingReveals(checksum: string): PendingReveal[] {
  return listOf(storedReveals()[checksum]).map((stored) => ({
    ...stored,
    revealKey: hex.decode(stored.revealKey),
    amount: BigInt(stored.amount),
    commitTxid: stored.commitTxid ?? null,
    attemptedInscriptionId: attemptedId(stored),
  }))
}

export function savePendingReveal(checksum: string, reveal: PendingReveal): Promise<void> {
  return changeReveals(checksum, (reveals) => {
    if (reveals.some((other) => other.address === reveal.address)) throw new Error(changedMessage)

    reveals.push({
      ...reveal,
      revealKey: hex.encode(reveal.revealKey),
      amount: String(reveal.amount),
    })
  })
}

// A payment answer and a reveal can arrive in either order. Each updates only its part.
// A late check or broadcast can't change a newer attempt or bring a forgotten key back.
export function updatePendingReveal(
  checksum: string,
  pending: PendingReveal,
  change:
    | { commitTxid: string }
    | { attemptedInscriptionId?: string; inscriptionId: string | null }
    | 'forget',
): Promise<void> {
  return changeReveals(checksum, (reveals) => {
    const index = reveals.findIndex((other) => other.address === pending.address)
    const current = reveals[index]

    if (!current) throw new Error(changedMessage)
    if (change !== 'forget' && 'commitTxid' in change) {
      current.commitTxid = change.commitTxid
      return
    }

    const attemptedInscriptionId = attemptedId(current)

    if (attemptedInscriptionId !== pending.attemptedInscriptionId) throw new Error(changedMessage)

    if (change === 'forget') reveals.splice(index, 1)
    else reveals[index] = { ...current, attemptedInscriptionId, ...change }
  })
}

// Every wallet shares one storage entry. Hold its lock just for the read and write.
function changeReveals(checksum: string, change: (reveals: StoredReveal[]) => void): Promise<void> {
  return navigator.locks.request(storageKey, async () => {
    const all = storedReveals()
    const reveals = listOf(all[checksum])

    change(reveals)

    if (reveals.length === 0) delete all[checksum]
    else all[checksum] = reveals

    localStorage.setItem(storageKey, JSON.stringify(all))
  })
}

function storedReveals(): Record<string, StoredReveal | StoredReveal[]> {
  return JSON.parse(localStorage.getItem(storageKey) ?? '{}') as Record<
    string,
    StoredReveal | StoredReveal[]
  >
}
