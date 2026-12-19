import { Script } from '@scure/btc-signer'
import { describe, expect, it } from 'vitest'
import {
  estimateVirtualSize,
  feeForVirtualSize,
  highFeeMultiplier,
  highFeeWarning,
  inputFee,
  type KeySpend,
  leastVirtualSize,
  lowFeeShare,
  maximumFeeRate,
  minimumFeeRate,
  minimumHighFeeRate,
  relativeFeeWarning,
  type ScriptSpend,
  type ScriptType,
} from '../src'

function key(scriptType: ScriptType): KeySpend {
  return { kind: 'key', scriptType, publicKey: '', path: null }
}

function script(inputWeight: number): ScriptSpend {
  return {
    kind: 'script',
    outputType: 'p2wsh',
    walletId: '',
    chain: 'receive',
    index: 1,
    path: { sequence: 0xfffffffd, lockTime: 0, older: null, after: null, inputWeight },
  }
}

describe('estimateVirtualSize', () => {
  it('adds segwit overhead when any input has a witness', () => {
    expect(estimateVirtualSize({ inputs: [key('p2wpkh')], outputTypes: ['p2wpkh'] })).toBe(110)
    expect(estimateVirtualSize({ inputs: [key('p2tr')], outputTypes: ['p2tr'] })).toBe(111)
  })

  it('uses 10 vbytes of overhead for legacy-only transactions', () => {
    expect(estimateVirtualSize({ inputs: [key('p2pkh')], outputTypes: ['p2pkh', 'p2sh'] })).toBe(
      224,
    )
  })

  it('sums every input and output type', () => {
    const virtualSize = estimateVirtualSize({
      inputs: [key('p2tr'), key('p2wpkh'), key('p2sh-p2wpkh'), key('p2pkh')],
      outputTypes: ['p2tr', 'p2wpkh', 'p2wsh', 'p2sh', 'p2pkh'],
    })

    expect(virtualSize).toBe(Math.ceil(10.5 + 57.5 + 68 + 91 + 148.25 + 43 + 31 + 43 + 32 + 34))
  })

  it('takes the weight of a script input from its spend', () => {
    expect(estimateVirtualSize({ inputs: [script(434)], outputTypes: ['p2wsh'] })).toBe(
      Math.ceil(10.5 + 108.5 + 43),
    )
    expect(inputFee(script(434), 1)).toBe(109n)
  })
})

describe('leastVirtualSize', () => {
  it('sizes each output from its script, as the output types do', () => {
    const taproot = new Uint8Array(34)
    const opReturn = Script.encode(['RETURN', new Uint8Array(80)])

    expect(leastVirtualSize({ inputs: [key('p2wpkh')], outputScripts: [taproot] })).toBe(
      estimateVirtualSize({ inputs: [key('p2wpkh')], outputTypes: ['p2tr'] }),
    )
    expect(leastVirtualSize({ inputs: [key('p2wpkh')], outputScripts: [opReturn] })).toBe(
      Math.ceil(10.5 + 68 + (8 + 1 + 83)),
    )
  })

  it('sizes an input it can’t tell as a bare one, with an empty witness beside a witness', () => {
    expect(leastVirtualSize({ inputs: [null], outputScripts: [new Uint8Array(22)] })).toBe(
      10 + 41 + 31,
    )
    expect(
      leastVirtualSize({ inputs: [key('p2tr'), null], outputScripts: [new Uint8Array(22)] }),
    ).toBe(Math.ceil(10.5 + 57.5 + 41.25 + 31))
  })
})

describe('fees', () => {
  it('rounds fees up to whole SATS', () => {
    expect(inputFee(key('p2tr'), 1)).toBe(58n)
    expect(inputFee(key('p2tr'), 2)).toBe(115n)
    expect(inputFee(key('p2sh-p2wpkh'), 1.5)).toBe(137n)
    expect(feeForVirtualSize(141, 2.5)).toBe(353n)
  })

  it('does not pick up floating point error from fractional rates', () => {
    expect(feeForVirtualSize(100, 1.1)).toBe(110n)
    expect(feeForVirtualSize(1000, 0.1)).toBe(100n)
  })

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 0.0001, 5_001])(
    'rejects fee rate %s',
    (rate) => {
      expect(() => inputFee(key('p2wpkh'), rate)).toThrow(RangeError)
    },
  )

  it('accepts the lowest and highest fee rates', () => {
    expect(inputFee(key('p2wpkh'), minimumFeeRate)).toBe(1n)
    expect(inputFee(key('p2wpkh'), maximumFeeRate)).toBe(340_000n)
  })
})

describe('fee warnings', () => {
  it('formats highFeeWarning for estimated PSBT rates and finalized raw transaction rates', () => {
    expect(highFeeWarning(maximumFeeRate)).toBeNull()
    expect(highFeeWarning(maximumFeeRate, { estimated: false })).toBeNull()
    expect(highFeeWarning(maximumFeeRate + 0.1)).toBe(
      'Estimated fee rate up to 5,001 sat/vB, above Saffron’s limit of 5,000 sat/vB for sending.',
    )
    expect(highFeeWarning(9_000.5, { estimated: false })).toBe(
      'Fee rate of 9,001 sat/vB is above Saffron’s limit of 5,000 sat/vB for sending.',
    )
  })

  it('compares fee rates against live estimates and stays quiet without them', () => {
    const live = { slow: 4, fast: 10, estimated: true }

    expect(relativeFeeWarning(500, { ...live, estimated: false })).toBeNull()
    expect(relativeFeeWarning(Number.NaN, live)).toBeNull()
    expect(relativeFeeWarning(10, live)).toBeNull()
    // Below minimumHighFeeRate even though > 10x a tiny fast estimate.
    expect(
      relativeFeeWarning(minimumHighFeeRate - 1, { slow: 1, fast: 1, estimated: true }),
    ).toBeNull()
    // Above maximumFeeRate is handled by highFeeWarning instead.
    expect(relativeFeeWarning(maximumFeeRate + 1, live)).toBeNull()
    expect(relativeFeeWarning(live.fast * highFeeMultiplier, live)).toBeNull()
    expect(relativeFeeWarning(live.fast * highFeeMultiplier + 1, live)).toEqual({
      tone: 'danger',
      message: 'Fee rate is more than 10× the fast estimate (10 sat/vB).',
    })
    expect(relativeFeeWarning(live.slow * lowFeeShare, live)).toBeNull()
    expect(relativeFeeWarning(live.slow * lowFeeShare - 0.1, live)).toEqual({
      tone: 'warning',
      message:
        'Fee rate is well below the slow estimate (4 sat/vB) and may confirm slowly or fail to relay.',
    })
  })
})
