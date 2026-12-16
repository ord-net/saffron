import { isCount } from '@saffron/core'
import { maximumWalletKeys } from './limits'
import type { HashLock, SignerGroup, SpendBranch, SpendPath } from './types'

// Each hash lock needs a preimage on the stack (rust-miniscript's MAX_STACK_SIZE).
const maximumHashLocks = 1_000

// Each hash lock's digest, as hex characters.
export const digestLengths: Record<HashLock['kind'], number> = {
  sha256: 64,
  hash256: 64,
  ripemd160: 40,
  hash160: 40,
}

// A path from a page or a posted event, rebuilt field by field in the engine's shape, so nothing deeper
// than a real path reaches the code that compares paths. Null when it isn't one.
export function parseSpendPath(value: unknown): SpendPath | null {
  if (!isRecord(value)) return null

  const branch = parseBranch(value.branch)
  const signers = parseSigners(value.signers)

  if (!branch || !signers) return null

  const hashes = listOf(value.hashes, maximumHashLocks, parseHashLock)
  const { older, after, sequence, lockTime, inputWeight } = value

  if (!hashes) return null
  if (!isCountOrNull(older) || !isCountOrNull(after)) return null
  if (!isUint32(sequence) || !isUint32(lockTime)) return null
  if (!isCount(inputWeight) || inputWeight === 0) return null

  return { branch, signers, older, after, hashes, sequence, lockTime, inputWeight }
}

function parseBranch(value: unknown): SpendBranch | null {
  if (!isRecord(value)) return null
  if (value.kind === 'key' || value.kind === 'script') return { kind: value.kind }
  if (value.kind !== 'leaf' || !isCount(value.leaf) || !isCount(value.depth)) return null

  return { kind: 'leaf', leaf: value.leaf, depth: value.depth }
}

// A path spends one branch, where the engine refuses repeated keys.
function parseSigners(value: unknown): SignerGroup[] | null {
  let remaining = maximumWalletKeys

  return listOf(value, maximumWalletKeys, (group) => {
    if (!isRecord(group) || !isCount(group.threshold)) return null

    const keys = listOf(group.keys, remaining, (key) => (isCount(key) ? key : null))

    if (!keys) return null
    remaining -= keys.length

    return { threshold: group.threshold, keys }
  })
}

function parseHashLock(value: unknown): HashLock | null {
  if (!isRecord(value) || !isHashKind(value.kind) || typeof value.digest !== 'string') return null

  const pattern = new RegExp(`^[0-9a-f]{${digestLengths[value.kind]}}$`)

  return pattern.test(value.digest) ? { kind: value.kind, digest: value.digest } : null
}

function isHashKind(value: unknown): value is HashLock['kind'] {
  return typeof value === 'string' && Object.hasOwn(digestLengths, value)
}

function listOf<Item>(
  value: unknown,
  maximum: number,
  parse: (item: unknown) => Item | null,
): Item[] | null {
  if (!Array.isArray(value) || value.length > maximum) return null

  const items: Item[] = []

  for (const entry of value) {
    const item = parse(entry)

    if (item === null) return null
    items.push(item)
  }

  return items
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCountOrNull(value: unknown): value is number | null {
  return value === null || isCount(value)
}

function isUint32(value: unknown): value is number {
  return isCount(value) && value <= 0xffff_ffff
}
