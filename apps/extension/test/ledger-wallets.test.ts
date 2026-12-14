import { networks, ordinalsAddress, paymentAddress as standardPaymentAddress } from '@saffron/core'
import { base64 } from '@scure/base'
import { Transaction } from '@scure/btc-signer'
import { beforeEach, describe, expect, it } from 'vitest'
import { signOnLedgerFirstMessage } from '../src/background/services/ledger-signing'
import {
  confirmSend,
  prepareInscriptionSend,
  prepareLedgerSigning,
  prepareSpeedUp,
} from '../src/background/services/send'
import { walletAddresses } from '../src/background/services/wallet-addresses'
import {
  activeLedgerKeys,
  addLedgerWallet,
  addMnemonicWallet,
  requireActiveWallet,
} from '../src/background/services/wallets'
import { otherNetworkMessage } from '../src/background/state/wallet-state'
import { externalAddress, type FakeChain, fakeInscriptionId } from './fake-chain'
import { paymentAddress, send, startWallet } from './service-setup'
import { type Ledger, ledgerMnemonic, ledgerOf, signLikeLedger } from './software-ledger'

const phraseMnemonic =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

let chain: FakeChain

beforeEach(async () => {
  chain = await startWallet()
})

describe('adding a Ledger', () => {
  it('keeps its two account keys and derives the addresses its seed would', async () => {
    const { keys, account } = await ledgerOf()
    const summary = await addLedgerWallet({ name: 'Nano', network: 'regtest', keys })
    const addresses = await walletAddresses(await requireActiveWallet(), networks.regtest)

    expect(summary).toMatchObject({
      name: 'Nano',
      kind: 'ledger',
      layout: 'lanes',
      fingerprint: keys.fingerprint,
    })
    expect(addresses.ordinals(0).address).toBe(ordinalsAddress(account, 0).address)
    expect(addresses.ordinals(2).address).toBe(ordinalsAddress(account, 2).address)
    expect(addresses.payment('receive', 2).address).toBe(
      standardPaymentAddress(account, 'receive', 2).address,
    )
    expect(await activeLedgerKeys()).toEqual({ network: 'regtest', keys })
  })

  it('refuses the same Ledger twice, a seed added as a phrase, and another network', async () => {
    const { keys } = await ledgerOf()
    const phrase = await ledgerOf(phraseMnemonic)

    await addLedgerWallet({ name: 'Nano', network: 'regtest', keys })

    await expect(addLedgerWallet({ name: '', network: 'regtest', keys })).rejects.toThrow(
      'already in Saffron as Nano, and Saffron can reach it again',
    )
    await expect(
      addLedgerWallet({ name: '', network: 'regtest', keys: phrase.keys }),
    ).rejects.toThrow('already added as')
    await expect(addLedgerWallet({ name: '', network: 'mainnet', keys })).rejects.toThrow(
      otherNetworkMessage,
    )
    await expect(
      addMnemonicWallet({ name: '', mnemonic: ledgerMnemonic, passphrase: '' }),
    ).rejects.toThrow('already added as Nano')
  })
})

describe('signing on a Ledger', () => {
  let ledger: Ledger

  beforeEach(async () => {
    ledger = await ledgerOf()
    await addLedgerWallet({ name: 'Nano', network: 'regtest', keys: ledger.keys })
  })

  it('marks the inputs and change for the device, and broadcasts only signatures that verify', async () => {
    chain.fund(await paymentAddress('receive', 0), 100_000n)

    const preview = await send('10000')
    const request = await prepareLedgerSigning(preview.planId, false)
    const psbt = Transaction.fromPSBT(base64.decode(request.psbtBase64))
    const changeIndex = preview.outputs.findIndex((output) => output.kind === 'change')
    const signatures = signLikeLedger(ledger, request.psbtBase64)
    const fingerprint = Number.parseInt(ledger.keys.fingerprint, 16)
    const [first] = signatures

    if (!first) throw new Error('No signature')

    expect(request.lanes).toEqual(['payment'])
    expect(request.keys).toEqual(ledger.keys)
    expect(psbt.getInput(0).nonWitnessUtxo).toBeDefined()
    expect(psbt.getInput(0).bip32Derivation?.[0]?.[1].fingerprint).toBe(fingerprint)
    expect(psbt.getOutput(changeIndex).bip32Derivation?.[0]?.[1].fingerprint).toBe(fingerprint)
    await expect(confirmSend(preview.planId)).rejects.toThrow(signOnLedgerFirstMessage)
    await expect(
      confirmSend(preview.planId, false, [
        { ...first, signature: first.signature.replace(/..$/, '02') },
      ]),
    ).rejects.toThrow("doesn't verify")
    expect(chain.requests.filter((url) => url.endsWith('/tx'))).toHaveLength(0)

    const { txid } = await confirmSend(preview.planId, false, signatures)

    expect(chain.requests.filter((url) => url.endsWith('/tx'))).toHaveLength(1)
    expect(txid).toMatch(/^[0-9a-f]{64}$/)
  })

  it('asks for an inscription send in two passes, the inscription coin first', async () => {
    const ordinals = (
      await walletAddresses(await requireActiveWallet(), networks.regtest)
    ).ordinals(0)
    const inscriptionId = fakeInscriptionId('ledger')

    chain.inscribe(chain.fund(ordinals.address, 10_000n), inscriptionId)
    chain.fund(await paymentAddress('receive', 0), 50_000n)

    const preview = await prepareInscriptionSend({
      inscriptionId,
      recipient: externalAddress,
      feeRate: 2,
      pathIndex: null,
      preimages: [],
    })
    const request = await prepareLedgerSigning(preview.planId, false)
    const psbt = Transaction.fromPSBT(base64.decode(request.psbtBase64))

    expect(request.lanes).toEqual(['ordinals', 'payment'])
    expect(psbt.getInput(0).tapBip32Derivation).toHaveLength(1)
    expect(psbt.getInput(0).bip32Derivation).toBeUndefined()
    expect(psbt.getInput(1).bip32Derivation).toHaveLength(1)
    await expect(
      confirmSend(preview.planId, false, signLikeLedger(ledger, request.psbtBase64)),
    ).resolves.toMatchObject({ txid: expect.stringMatching(/^[0-9a-f]{64}$/) })
  })

  it("signs a speed up, the replaced send's change address marked for the device", async () => {
    chain.fund(await paymentAddress('receive', 0), 100_000n)

    const preview = await send('10000')
    const request = await prepareLedgerSigning(preview.planId, false)
    const { txid } = await confirmSend(
      preview.planId,
      false,
      signLikeLedger(ledger, request.psbtBase64),
    )

    chain.applyBroadcast(txid)

    const speedUp = await prepareSpeedUp({ txid, feeRate: 5, pathIndex: null, preimages: [] })
    const bumpRequest = await prepareLedgerSigning(speedUp.planId, false)
    const psbt = Transaction.fromPSBT(base64.decode(bumpRequest.psbtBase64))
    const fingerprint = Number.parseInt(ledger.keys.fingerprint, 16)

    const origin = psbt.getOutput(1).bip32Derivation?.[0]?.[1]

    expect(origin?.fingerprint).toBe(fingerprint)
    expect(origin?.path.slice(-2)).toEqual([1, 0])
    await expect(
      confirmSend(speedUp.planId, false, signLikeLedger(ledger, bumpRequest.psbtBase64)),
    ).resolves.toMatchObject({ txid: expect.not.stringMatching(txid) })
  })
})
