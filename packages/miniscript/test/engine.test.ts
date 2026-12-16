import { createHash } from 'node:crypto'
import { absoluteTimeThreshold, relativeTimeFlag } from '@saffron/core'
import { hex } from '@scure/base'
import { HDKey } from '@scure/bip32'
import { Transaction } from '@scure/btc-signer'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import {
  analyzeWallet,
  checkSecrets,
  collectSignatures,
  compileWallet,
  deriveScripts,
  finalizePsbt,
  maximumRelativeBlocks,
  maximumWalletKeys,
  needsLockStartTimes,
  parseSpendPath,
  privateKeyMessage,
  readKeyRecord,
  receiveAndChangeEnding,
  type SpendPath,
  templateKeyEnding,
  updatePsbt,
  type WalletAnalysis,
} from '../src'
import {
  loadEngine,
  pathWhere,
  privateKeyOf,
  signed,
  spendingPsbt,
  type TestKey,
  testKey,
} from './fixtures'

const transactionBaseWeight = 214
const primary = testKey(1)
const recovery = testKey(2)
const third = testKey(3)

function recoveryWallet(): WalletAnalysis {
  return compileWallet({
    text: 'or(99@pk(@0),1@and(pk(@1),older(10)))',
    keys: [primary.expression, recovery.expression],
    context: 'tr',
    network: 'regtest',
  })
}

function spend(
  analysis: WalletAnalysis,
  path: SpendPath,
  signers: TestKey[],
  preimages: string[] = [],
) {
  const [receive] = deriveScripts({
    descriptor: analysis.descriptor,
    network: 'regtest',
    chain: 'receive',
    indexes: [0],
  })

  if (!receive) throw new Error('No receive script')

  const request = {
    descriptor: analysis.descriptor,
    network: 'regtest' as const,
    path,
    inputs: [{ inputIndex: 0, chain: 'receive' as const, index: 0 }],
  }
  const updated = updatePsbt({ ...request, psbt: spendingPsbt(path, receive.scriptPubKey) })
  const privateKeys = signers.map((signer) => privateKeyOf(signer, 'receive', 0))

  return finalizePsbt({ ...request, psbt: signed(updated, privateKeys), preimages })
}

function expectWithinEstimate(path: SpendPath, virtualSize: number) {
  expect(virtualSize).toBeLessThanOrEqual(Math.ceil((transactionBaseWeight + path.inputWeight) / 4))
}

beforeAll(loadEngine)

describe('compileWallet', () => {
  it('puts the primary key on the key path and the timelocked key in a leaf', () => {
    const analysis = recoveryWallet()

    expect(analysis.outputType).toBe('p2tr')
    expect(analysis.walletPolicy.template).toBe('tr(@0/**,and_v(v:pk(@1/**),older(10)))')
    expect(analysis.walletPolicy.keys).toEqual([primary.expression, recovery.expression])
    expect(analysis.paths.map((path) => [path.branch.kind, path.older, path.sequence])).toEqual([
      ['key', null, 0xfffffffd],
      ['leaf', 10, 10],
    ])
  })

  // Existing wallets recompile from saved policy text on open, so large or() weights must keep
  // compiling to the same tr() and wsh() descriptors without changing addresses or trapping WASM.
  it('preserves existing tr() and wsh() compilation when or() weights reach 2^32', () => {
    const tr = compileWallet({
      text: 'or(1@pk(@0),4294967295@pk(@1))',
      keys: [primary.expression, recovery.expression],
      context: 'tr',
      network: 'regtest',
    })
    const wsh = compileWallet({
      text: 'or(1@pk(@0),4294967295@pk(@1))',
      keys: [primary.expression, recovery.expression],
      context: 'wsh',
      network: 'regtest',
    })

    expect(tr.walletPolicy.template).toBe('tr(@0/**,pk(@1/**))')
    expect(tr.walletPolicy.keys).toEqual([primary.expression, recovery.expression])
    expect(wsh.outputType).toBe('p2wsh')
    expect(wsh.walletPolicy.template).toBe('wsh(tv:or_b(n:pk(@0/**),a:pkh(@1/**)))')
    expect(wsh.walletPolicy.keys).toEqual([primary.expression, recovery.expression])
  })

  it("writes each key's receive and change steps as the TypeScript side spells them", () => {
    const analysis = recoveryWallet()
    const keys = analysis.walletPolicy.keys

    expect(analysis.walletPolicy.template).toContain(`@0${templateKeyEnding}`)
    expect(
      keys.every((key) => analysis.descriptor.includes(`${key}${receiveAndChangeEnding}`)),
    ).toBe(true)
  })

  it('holds the portal to the engine limits', () => {
    const keys = Array.from({ length: maximumWalletKeys + 1 }, (_, position) =>
      testKey(position + 1),
    )
    const compile = (text: string, count: number) =>
      compileWallet({
        text,
        keys: keys.slice(0, count).map((key) => key.expression),
        context: 'tr',
        network: 'regtest',
      })
    const leafKeys = keys
      .slice(1)
      .map((_, position) => `@${position + 1}/**`)
      .join(',')

    expect(() => compile(`tr(@0/**,multi_a(1,${leafKeys}))`, maximumWalletKeys + 1)).toThrow(
      `at most ${maximumWalletKeys} keys`,
    )
    expect(() => compile(`and(pk(@0),after(${absoluteTimeThreshold - 1}))`, 1)).not.toThrow()
    expect(() => compile(`and(pk(@0),after(${absoluteTimeThreshold}))`, 1)).not.toThrow()
    // Core's threshold is the one the engine reads: a height and a date can't be required together.
    expect(() =>
      compile(
        `and(pk(@0),and(after(${absoluteTimeThreshold - 1}),after(${absoluteTimeThreshold})))`,
        1,
      ),
    ).toThrow()
    expect(() =>
      compile(
        `and(pk(@0),and(after(${absoluteTimeThreshold - 2}),after(${absoluteTimeThreshold - 1})))`,
        1,
      ),
    ).not.toThrow()
    expect(() => compile('and(pk(@0),after(2147483648))', 1)).toThrow('2038')
    expect(() => compile(`and(pk(@0),older(${maximumRelativeBlocks}))`, 1)).not.toThrow()
    expect(() => compile(`and(pk(@0),older(${maximumRelativeBlocks + 1}))`, 1)).toThrow()
    expect(() => compile(`and(pk(@0),older(${relativeTimeFlag + 1}))`, 1)).not.toThrow()
    expect(() => compile(`and(pk(@0),older(${relativeTimeFlag}))`, 1)).toThrow('no delay')
  })

  it('throws the engine message as an Error', () => {
    const withoutOrigin = primary.expression.replace(/^\[.*\]/, '')

    expect(() =>
      compileWallet({
        text: 'or(pk(@0),pk(@1))',
        keys: [withoutOrigin, recovery.expression],
        context: 'wsh',
        network: 'regtest',
      }),
    ).toThrow(/has no origin/)
  })

  // bip32 readers refuse to derive from a master key that names a parent, so a wallet with one
  // could be added and then never give its addresses' keys, its backup or its lookup tags.
  it('refuses a master key that names a parent', () => {
    expect(() =>
      compileWallet({
        text: 'or(pk(@0),pk(@1))',
        keys: [
          "[deadbeef/87'/1'/0']tpubD81vT1ujGokaqMjvNWMcdd4b37AJHHA7empkfA4bTZw6JBXRTm3JV1yxW64Y1VNg24ZJYcKpV5EZqHaLsHXQfyxuJhPQh1y9quP1PA67i6T",
          recovery.expression,
        ],
        context: 'wsh',
        network: 'regtest',
      }),
    ).toThrow(/is a master key that names a parent/)
  })
})

describe('analyzeWallet', () => {
  it('reads back what compileWallet made', () => {
    const analysis = recoveryWallet()

    expect(analyzeWallet(analysis.descriptor, 'regtest')).toEqual(analysis)
  })

  it('refuses a regtest wallet on mainnet', () => {
    expect(() => analyzeWallet(recoveryWallet().descriptor, 'mainnet')).toThrow(
      /is for another network$/,
    )
  })

  it('needs lock starts only for a path that counts time since the coin confirmed', () => {
    const timed = compileWallet({
      text: `or(99@pk(@0),1@and(pk(@1),older(${relativeTimeFlag + 170})))`,
      keys: [primary.expression, recovery.expression],
      context: 'tr',
      network: 'regtest',
    })

    expect(needsLockStartTimes(recoveryWallet())).toBe(false)
    expect(needsLockStartTimes(timed)).toBe(true)
  })
})

describe('private keys', () => {
  // Bitcoin Core's listdescriptors true, or a wallet's private descriptor export.
  it('refuses an extended private key before the engine reads it, without repeating it', () => {
    const origin = primary.expression.slice(0, primary.expression.indexOf(']') + 1)
    const accountKey = (master: HDKey) =>
      `${origin}${master.derive("m/87'/1'/0'").privateExtendedKey}`
    const tprv = accountKey(primary.master)
    const xprv = accountKey(HDKey.fromMasterSeed(new Uint8Array(32).fill(1)))
    const refusal = (run: () => unknown) => {
      try {
        run()
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }

      throw new Error('Not refused')
    }

    for (const key of [tprv, xprv]) {
      const descriptor = `wsh(or_d(pk(${recovery.expression}${receiveAndChangeEnding}),pk(${key}${receiveAndChangeEnding})))`
      const compiled = (text: string, keys: string[]) =>
        refusal(() => compileWallet({ text, keys, context: 'wsh', network: 'regtest' }))
      const record = ['BSMS 1.0', '00', key, 'Signer', 'signature'].join('\n')

      expect([
        refusal(() => analyzeWallet(descriptor, 'regtest')),
        compiled('or(pk(@0),pk(@1))', [recovery.expression, key]),
        compiled(descriptor, []),
        refusal(() => readKeyRecord(record, 'regtest')),
      ]).toEqual(Array(4).fill(privateKeyMessage))
    }
  })
})

describe('deriveScripts', () => {
  it('derives distinct receive and change addresses', () => {
    const { descriptor } = recoveryWallet()
    const receive = deriveScripts({
      descriptor,
      network: 'regtest',
      chain: 'receive',
      indexes: [0, 1],
    })
    const change = deriveScripts({ descriptor, network: 'regtest', chain: 'change', indexes: [0] })
    const addresses = [...receive, ...change].map((script) => script.address)

    expect(receive.map((script) => script.index)).toEqual([0, 1])
    expect(addresses.every((address) => address.startsWith('bcrt1p'))).toBe(true)
    expect(new Set(addresses).size).toBe(3)
  })
})

describe('signing with btc-signer', () => {
  it('spends on the key path', () => {
    const analysis = recoveryWallet()
    const path = pathWhere(analysis, (candidate) => candidate.branch.kind === 'key')
    const finalized = spend(analysis, path, [primary])

    expect(Transaction.fromRaw(hex.decode(finalized.transactionHex)).id).toBe(finalized.txid)
    expectWithinEstimate(path, finalized.virtualSize)
  })

  it('spends the recovery leaf', () => {
    const analysis = recoveryWallet()
    const path = pathWhere(analysis, (candidate) => candidate.branch.kind === 'leaf')
    const finalized = spend(analysis, path, [recovery])
    const transaction = Transaction.fromRaw(hex.decode(finalized.transactionHex))

    expect(transaction.getInput(0).sequence).toBe(10)
    expectWithinEstimate(path, finalized.virtualSize)
  })

  it('refuses the recovery leaf signed by the primary key', () => {
    const analysis = recoveryWallet()
    const path = pathWhere(analysis, (candidate) => candidate.branch.kind === 'leaf')

    expect(() => spend(analysis, path, [primary])).toThrow()
  })

  it('spends a 2-of-3 wsh wallet with two signatures', () => {
    const analysis = compileWallet({
      text: 'thresh(2,pk(@0),pk(@1),pk(@2))',
      keys: [primary.expression, recovery.expression, third.expression],
      context: 'wsh',
      network: 'regtest',
    })
    const [path] = analysis.paths

    if (!path) throw new Error('No spend path')

    expect(path.signers).toEqual([{ threshold: 2, keys: [0, 1, 2] }])
    expect(() => spend(analysis, path, [third])).toThrow()
    expectWithinEstimate(path, spend(analysis, path, [primary, third]).virtualSize)
  })
})

describe('hash locks', () => {
  const secret = '07'.repeat(32)
  const digest = createHash('sha256').update(Buffer.from(secret, 'hex')).digest('hex')
  const hashWallet = () =>
    compileWallet({
      text: `tr(@0/**,and_v(v:pk(@1/**),sha256(${digest})))`,
      keys: [primary.expression, recovery.expression],
      context: 'tr',
      network: 'regtest',
    })
  const hashPath = (analysis: WalletAnalysis) =>
    pathWhere(analysis, (candidate) => candidate.hashes.length > 0)

  it('checks the secrets against the path before anyone signs', () => {
    const analysis = hashWallet()
    const path = hashPath(analysis)

    expect(analysis.signablePaths).toEqual([0, 1])
    expect(() => checkSecrets({ path, preimages: [secret] })).not.toThrow()
    expect(() => checkSecrets({ path, preimages: [] })).toThrow(
      `This spend needs the secret for sha256(${digest})`,
    )
    expect(() => checkSecrets({ path, preimages: [secret, '08'.repeat(32)] })).toThrow(
      "A secret doesn't match any hash lock on this path",
    )
    expect(() => checkSecrets({ path, preimages: ['07'] })).toThrow(
      'Each secret must be 32 bytes, written as 64 hex characters',
    )
  })

  it('spends the hash leaf with its secret and refuses it without', () => {
    const analysis = hashWallet()
    const path = hashPath(analysis)

    expectWithinEstimate(path, spend(analysis, path, [recovery], [secret]).virtualSize)
    expect(() => spend(analysis, path, [recovery])).toThrow(
      `This spend needs the secret for sha256(${digest})`,
    )
  })
})

describe('collectSignatures', () => {
  it('combines signatures made apart, as PSBTs and as raw signatures', () => {
    const analysis = compileWallet({
      text: 'thresh(2,pk(@0),pk(@1),pk(@2))',
      keys: [primary.expression, recovery.expression, third.expression],
      context: 'tr',
      network: 'regtest',
    })
    const [receive] = deriveScripts({
      descriptor: analysis.descriptor,
      network: 'regtest',
      chain: 'receive',
      indexes: [0],
    })

    if (!receive) throw new Error('No receive script')

    const position = (key: TestKey) =>
      analysis.keys.findIndex((walletKey) => walletKey.expression === key.expression)
    const path = pathWhere(analysis, (candidate) =>
      candidate.signers.some(
        (group) => group.keys.includes(position(primary)) && group.keys.includes(position(third)),
      ),
    )
    const request = {
      descriptor: analysis.descriptor,
      network: 'regtest' as const,
      path,
      inputs: [{ inputIndex: 0, chain: 'receive' as const, index: 0 }],
    }
    const base = updatePsbt({ ...request, psbt: spendingPsbt(path, receive.scriptPubKey) })
    const signedBy = (key: TestKey) => signed(base, [privateKeyOf(key, 'receive', 0)])
    const fromPrimary = collectSignatures({
      ...request,
      psbt: base,
      psbts: [signedBy(primary)],
      signatures: [],
    })

    expect(fromPrimary.signatures.map((signature) => signature.key)).toEqual([position(primary)])
    expect(fromPrimary.complete).toBe(false)

    const fromThird = collectSignatures({
      ...request,
      psbt: base,
      psbts: [signedBy(third)],
      signatures: [],
    })
    const both = collectSignatures({
      ...request,
      psbt: base,
      psbts: [],
      signatures: [...fromPrimary.signatures, ...fromThird.signatures],
    })

    expect(both.complete).toBe(true)
    expectWithinEstimate(
      path,
      finalizePsbt({ ...request, psbt: both.psbt, preimages: [] }).virtualSize,
    )

    const [thirdSignature] = fromThird.signatures

    if (!thirdSignature) throw new Error('No signature from the third key')

    expect(() =>
      collectSignatures({
        ...request,
        psbt: base,
        psbts: [],
        signatures: [{ ...thirdSignature, key: position(primary) }],
      }),
    ).toThrow(`Input 0's signature from key @${position(primary)} doesn't verify`)
  })
})

describe('spend path shape', () => {
  it('accepts every wallet key on one path but refuses an extra key in another group', () => {
    const keys = Array.from(
      { length: maximumWalletKeys },
      (_, index) => testKey(index + 1).expression,
    )
    const wallet = compileWallet({
      text: `multi_a(1,${keys.map((_, index) => `@${index}`).join(',')})`,
      keys,
      context: 'tr',
      network: 'regtest',
    })
    const path = pathWhere(wallet, (candidate) => candidate.branch.kind === 'leaf')

    expect(parseSpendPath(path)).toEqual(path)
    expect(
      parseSpendPath({ ...path, signers: [...path.signers, { threshold: 1, keys: [0] }] }),
    ).toBeNull()
  })

  it('refuses oversized spend path lists without reading their entries', () => {
    const [path] = recoveryWallet().paths
    const read = vi.fn()
    const unread = (length: number) => Object.defineProperty(new Array(length), 0, { get: read })
    const group = { threshold: 1, keys: unread(maximumWalletKeys + 1) }

    expect(parseSpendPath({ ...path, signers: unread(maximumWalletKeys + 1) })).toBeNull()
    expect(parseSpendPath({ ...path, signers: [group] })).toBeNull()
    expect(parseSpendPath({ ...path, hashes: unread(1_001) })).toBeNull()
    expect(read).not.toHaveBeenCalled()
  })

  it('reads back every path the engine lists, and nothing deeper', () => {
    const hashLock = compileWallet({
      text: `or(pk(@0),and(pk(@1),sha256(${'ab'.repeat(32)})))`,
      keys: [primary.expression, recovery.expression],
      context: 'wsh',
      network: 'regtest',
    })
    const paths = [...recoveryWallet().paths, ...hashLock.paths]
    const [path] = paths
    let nested: unknown = []

    for (const listed of paths) {
      expect(parseSpendPath(JSON.parse(JSON.stringify(listed)))).toEqual(listed)
    }

    for (let depth = 0; depth < 10_000; depth += 1) nested = [nested]

    expect(paths.some((listed) => listed.hashes.length > 0)).toBe(true)
    expect(paths.some((listed) => listed.branch.kind === 'leaf')).toBe(true)
    expect(parseSpendPath(nested)).toBeNull()
    expect(parseSpendPath({ ...path, signers: nested })).toBeNull()
    expect(parseSpendPath({ ...path, branch: { kind: 'leaf', leaf: nested, depth: 0 } })).toBeNull()
    expect(parseSpendPath({ ...path, sequence: 2 ** 32 })).toBeNull()
    expect(parseSpendPath({ ...path, inputWeight: 0 })).toBeNull()
    expect(
      parseSpendPath({ ...path, hashes: [{ kind: 'hash160', digest: 'ab'.repeat(32) }] }),
    ).toBeNull()
    expect(
      parseSpendPath({ ...path, hashes: [{ kind: 'toString', digest: 'ab'.repeat(20) }] }),
    ).toBeNull()
  })
})
