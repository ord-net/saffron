import { randomBytes } from 'node:crypto'
import type { Page } from '@playwright/test'
import {
  bip322MessageHash,
  networks,
  parsePrivateKey,
  verifyBip322Simple,
  verifyLegacyMessage,
} from '@saffron/core'
import {
  type MarketAccount,
  providerErrorCodes,
  type SaffronProvider,
  wbipErrorCodes,
  wbipMethods,
} from '@saffron/provider'
import { hex } from '@scure/base'
import { Address, OutScript, p2wpkh, Transaction } from '@scure/btc-signer'
import { scrollToEndMessage } from '../src/ui/hooks/review-end'
import { callDapp, dappEvents, openDapp, outcomeOf, startCall } from './dapp-flows'
import { expect, test } from './fixtures'
import {
  approveIn,
  openSettings,
  pickAddressOption,
  rejectIn,
  scrollRequest,
  showInscription,
} from './flows'
import { marketEsploraUrl, marketOrdUrl, testDappUrl } from './local-services'
import { approvalFor, moveWindow, startSaffron } from './portal-flows'
import {
  esploraUrl,
  fund,
  inscribeText,
  inscriptionAddress,
  mine,
  minerAddress,
  ordUrl,
  randomTaprootAddress,
} from './regtest'

test('a marketplace proves both wallet addresses in one approval', async ({
  context,
  extensionId,
}) => {
  await startSaffron(context, extensionId)
  const dapp = await openDapp(context)
  await connectDapp(dapp)
  const account = (await callDapp(dapp, 'getMarketAccount')).result as MarketAccount
  expect(account.version).toBe(1)
  expect(account.ordinals.address).not.toBe(account.payment.address)
  const challenge = (address: string) => ({
    address,
    message: [
      'ORD.NET wallet verification',
      `Domain: ${new URL(testDappUrl).host}`,
      `Address: ${address}`,
      `Nonce: ${randomBytes(16).toString('hex')}`,
      `Issued At: ${new Date().toISOString()}`,
      `Expiration Time: ${new Date(Date.now() + 600_000).toISOString()}`,
    ].join('\n'),
  })
  const pair = {
    ordinals: challenge(account.ordinals.address),
    payment: challenge(account.payment.address),
  }
  const signing = await approvalFor(dapp, () => startCall(dapp, 'signMarketMessages', [pair]))
  await expect(signing.getByTestId('approval-message')).toHaveText([
    pair.ordinals.message,
    pair.payment.message,
  ])
  await Promise.all([signing.waitForEvent('close'), approveIn(signing, 'Sign')])
  const signatures = (await outcomeOf(dapp, 'signMarketMessages')).result as Record<
    keyof typeof pair,
    string
  >
  for (const role of ['ordinals', 'payment'] as const)
    expect(
      verifyBip322Simple({ ...pair[role], signature: signatures[role], network: networks.regtest }),
    ).toBe(true)
})

test('market funding checks a confirmed coin against the configured ord indexes', async ({
  context,
  extensionId,
}) => {
  const popup = await startSaffron(context, extensionId)
  if (marketEsploraUrl !== esploraUrl || marketOrdUrl !== ordUrl) {
    await openSettings(popup)
    await popup.getByLabel('Esplora URL').fill(marketEsploraUrl)
    await popup.getByLabel('ord URL').fill(marketOrdUrl)
    await popup.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(popup.getByRole('button', { name: 'Use built-in servers' })).toBeVisible()
  }
  const dapp = await openDapp(context)
  await connectDapp(dapp)
  const account = (await callDapp(dapp, 'getMarketAccount')).result as MarketAccount
  const txid = fund(account.payment.address, '0.0001')
  await popup.reload()
  await expect
    .poll(() => callDapp(dapp, 'getMarketFundingUtxos', [{ cursor: 0, size: 100 }]), {
      timeout: 20_000,
    })
    .toMatchObject({
      result: {
        utxos: [{ txid, address: account.payment.address, satoshis: 10_000 }],
        nextCursor: null,
      },
    })
})

test('a site finds Saffron, connects once approved, reads the wallet and hears changes', async ({
  context,
  extensionId,
}) => {
  test.setTimeout(120_000)

  const popup = await startSaffron(context, extensionId)

  await popup.getByRole('button', { name: 'Receive', exact: true }).click()

  const paymentAddress = (await popup.getByTestId('receive-address').textContent()) ?? ''
  const dapp = await openDapp(context)

  // WBIP004 callers find Saffron's entry in either registry, and call request on window.saffron.
  const entry = {
    id: 'saffron',
    name: 'Saffron',
    icon: 'data:image/png;base64,',
    methods: [...wbipMethods],
  }

  expect(await callDapp(dapp, 'registries')).toEqual({
    result: { btc_providers: [entry], wbip_providers: [entry] },
  })
  expect(await callDapp(dapp, 'request.getInfo')).toEqual({
    result: {
      jsonrpc: '2.0',
      id: expect.any(String),
      result: { version: expect.stringMatching(/^\d+\./), methods: [...wbipMethods], supports: [] },
    },
  })
  expect(await callDapp(dapp, 'request.wallet_getAccount')).toMatchObject({
    result: { jsonrpc: '2.0', error: { code: wbipErrorCodes.accessDenied } },
  })

  expect(await callDapp(dapp, 'getAccounts')).toEqual({ result: [] })
  expect(await callDapp(dapp, 'getPublicKey')).toMatchObject({
    error: { code: providerErrorCodes.unauthorized },
  })
  expect(await callDapp(dapp, 'getWalletInfo')).toMatchObject({
    error: { code: providerErrorCodes.unauthorized },
  })
  expect(await callDapp(dapp, 'getNetwork')).toEqual({ result: 'regtest' })
  expect(await callDapp(dapp, 'getChain')).toEqual({
    result: { enum: 'BITCOIN_REGTEST', name: 'Bitcoin Regtest', network: 'regtest' },
  })
  expect(await callDapp(dapp, 'getVersion')).toEqual({ result: expect.stringMatching(/^\d+\./) })
  expect(await callDapp(dapp, 'bridge', ['getBalanceV3', {}])).toMatchObject({
    error: { code: providerErrorCodes.methodNotFound },
  })

  const connect = await approvalFor(dapp, () => startCall(dapp, 'requestAccounts'))

  await expect(connect.getByTestId('approval-origin')).toHaveText(testDappUrl)

  const ordinalsAddress = (await connect.getByTestId('approval-account').textContent()) ?? ''

  // After the ready window moves, a double-click leaves the site disconnected.
  // A new click at the same spot connects.
  const connectButton = connect.getByRole('button', { name: 'Connect', exact: true })
  const clickInPlace = async (clickCount: number) => {
    await connect.mouse.down({ clickCount })
    await connect.mouse.up({ clickCount })
  }

  await expect(connectButton).toBeEnabled()
  await connectButton.hover()
  const originalX = await connect.evaluate(() => window.screenX)
  await moveWindow(connect)
  await connect.waitForFunction((x) => window.screenX !== x, originalX)
  await clickInPlace(1)
  await clickInPlace(2)
  await expect(dapp.getByTestId('result-requestAccounts')).toBeEmpty()
  await expect(connectButton).toBeEnabled()
  await Promise.all([connect.waitForEvent('close'), clickInPlace(1)])
  expect(await outcomeOf(dapp, 'requestAccounts')).toEqual({ result: [ordinalsAddress] })
  expect(await callDapp(dapp, 'getWalletInfo')).toEqual({
    result: { kind: 'recovery-phrase', policy: null },
  })

  const inscriptionId = inscribeText('Seen by a site', ordinalsAddress)

  fund(paymentAddress, '0.001')
  await popup.reload()
  await showInscription(popup, inscriptionId)

  const publicKey = await callDapp(dapp, 'getPublicKey')

  expect(publicKey).toEqual({ result: expect.stringMatching(/^0[23][0-9a-f]{64}$/) })
  const addresses = await callDapp(dapp, 'getAddresses')

  // The payment address is the one Receive shows, past the one just funded.
  await popup.getByRole('button', { name: 'Receive', exact: true }).click()
  expect(addresses).toEqual({
    result: [
      { address: ordinalsAddress, publicKey: publicKey.result, purpose: 'ordinals' },
      {
        address: await popup.getByTestId('receive-address').textContent(),
        publicKey: expect.stringMatching(/^0[23][0-9a-f]{64}$/),
        purpose: 'payment',
      },
    ],
  })
  await popup.reload()
  expect(await callDapp(dapp, 'getBalance')).toEqual({
    result: { confirmed: 110_000, unconfirmed: 0, total: 110_000 },
  })
  expect(await callDapp(dapp, 'request.getAddresses')).toMatchObject({
    result: {
      result: {
        addresses: [
          { address: ordinalsAddress, purpose: 'ordinals', addressType: 'p2tr' },
          {
            address: (addresses.result as { address: string }[])[1]?.address,
            purpose: 'payment',
            addressType: 'p2wpkh',
          },
        ],
        network: { bitcoin: { name: 'Regtest' } },
      },
    },
  })
  expect(await callDapp(dapp, 'request.getBalance')).toMatchObject({
    result: { result: { confirmed: '110000', unconfirmed: '0', total: '110000' } },
  })
  expect(await callDapp(dapp, 'getBalanceV2')).toEqual({
    result: { available: 100_000, unavailable: 10_000, total: 110_000 },
  })
  expect(await callDapp(dapp, 'getInscriptions')).toEqual({
    result: {
      total: 1,
      list: [expect.objectContaining({ inscriptionId, address: ordinalsAddress })],
    },
  })
  expect(await callDapp(dapp, 'getBitcoinUtxos')).toEqual({
    result: [expect.objectContaining({ satoshis: 100_000, address: paymentAddress })],
  })
  expect(await callDapp(dapp, 'getInscriptions', [0, 101])).toMatchObject({
    error: { code: providerErrorCodes.invalidParams },
  })

  // Saffron runs one network: a switch to it needs no window, and any other is refused.
  expect(await callDapp(dapp, 'switchNetwork', ['regtest'])).toEqual({ result: 'regtest' })
  expect(await callDapp(dapp, 'switchChain')).toMatchObject({
    error: { code: providerErrorCodes.unsupportedNetwork },
  })

  await openSettings(popup)
  await expect(popup.getByRole('list', { name: 'Connected sites' })).toHaveText(
    new RegExp(testDappUrl.replaceAll('/', '\\/')),
  )
  await popup.getByRole('button', { name: `Disconnect ${testDappUrl}` }).click()
  await expect(
    popup.getByRole('region', { name: 'Connected sites' }).getByText('None'),
  ).toBeVisible()

  await expect
    .poll(() => dappEvents(dapp))
    .toEqual([
      { event: 'accountsChanged', values: [[]] },
      { event: 'wbip', values: [{ type: 'accountChange' }] },
      { event: 'disconnect', values: [] },
      { event: 'wbip', values: [{ type: 'disconnect' }] },
    ])
  expect(await callDapp(dapp, 'getAccounts')).toEqual({ result: [] })
})

test('a site that disconnects itself asks again before it reads', async ({
  context,
  extensionId,
}) => {
  await startSaffron(context, extensionId)

  const dapp = await openDapp(context)
  const connect = await approvalFor(dapp, () => startCall(dapp, 'requestAccounts'))

  await Promise.all([connect.waitForEvent('close'), approveIn(connect, 'Connect')])
  expect(await outcomeOf(dapp, 'requestAccounts')).toMatchObject({ result: [expect.any(String)] })

  expect(await callDapp(dapp, 'disconnect')).toEqual({ result: null })
  expect(await callDapp(dapp, 'getAccounts')).toEqual({ result: [] })
  expect(await callDapp(dapp, 'getBalance')).toMatchObject({
    error: { code: providerErrorCodes.unauthorized },
  })
})

async function connectDapp(dapp: Page): Promise<string> {
  const connect = await approvalFor(dapp, () => startCall(dapp, 'requestAccounts'))

  await Promise.all([connect.waitForEvent('close'), approveIn(connect, 'Connect')])

  const { result } = await outcomeOf(dapp, 'requestAccounts')

  return (result as string[])[0] ?? ''
}

test('a connected site signs messages with the ordinals key once approved', async ({
  context,
  extensionId,
}) => {
  await startSaffron(context, extensionId)

  const dapp = await openDapp(context)
  const address = await connectDapp(dapp)
  const publicKey = hex.decode((await callDapp(dapp, 'getPublicKey')).result as string)
  const single = await approvalFor(dapp, () => startCall(dapp, 'signMessage'))

  await expect(single.getByTestId('approval-address')).toHaveText(address)
  await expect(single.getByTestId('approval-message')).toHaveText('Hello from the test dApp')
  await Promise.all([single.waitForEvent('close'), approveIn(single, 'Sign')])

  const { result: signature } = await outcomeOf(dapp, 'signMessage')

  expect(verifyLegacyMessage('Hello from the test dApp', signature as string, publicKey)).toBe(true)

  const several = await approvalFor(dapp, () => startCall(dapp, 'multiSignMessage'))

  await expect(several.getByRole('heading', { name: 'Sign 2 messages' })).toBeVisible()
  await expect(several.getByTestId('approval-message')).toHaveText(['First', 'Second'])
  await Promise.all([several.waitForEvent('close'), approveIn(several, 'Sign')])

  const { result } = await outcomeOf(dapp, 'multiSignMessage')
  const [first, second] = result as string[]

  expect(verifyLegacyMessage('First', first ?? '', publicKey)).toBe(true)
  expect(
    verifyBip322Simple({
      message: 'Second',
      address,
      signature: second ?? '',
      network: networks.regtest,
    }),
  ).toBe(true)
  // Through request, the site names the address, and gets the protocol and the hash signed.
  const wbip = await approvalFor(dapp, () =>
    startCall(dapp, 'request.signMessage', [{ address, message: 'Signed through request' }]),
  )

  await Promise.all([wbip.waitForEvent('close'), approveIn(wbip, 'Sign')])

  const { result: response } = await outcomeOf(dapp, 'request.signMessage')
  const signed = (response as { result: { signature: string } }).result

  expect(signed).toEqual({
    signature: expect.any(String),
    messageHash: hex.encode(bip322MessageHash('Signed through request')),
    address,
    protocol: 'BIP322',
  })
  expect(
    verifyBip322Simple({
      message: 'Signed through request',
      address,
      signature: signed.signature,
      network: networks.regtest,
    }),
  ).toBe(true)

  expect(await callDapp(dapp, 'signMessage', ['Hi', 'schnorr'])).toMatchObject({
    error: { code: providerErrorCodes.invalidParams },
  })
})

test('a connected site follows the primary protected address', async ({ context, extensionId }) => {
  test.setTimeout(120_000)

  const popup = await startSaffron(context, extensionId)
  const dapp = await openDapp(context)
  const first = await connectDapp(dapp)
  const firstKey = (await callDapp(dapp, 'getPublicKey')).result
  const shownAddress = popup.getByTestId('receive-address')
  const place = popup.getByTestId('protected-address-place')
  const rows = popup.getByTestId('protected-address-row')
  const accountChange = (address: string) => [
    { event: 'accountsChanged', values: [[address]] },
    { event: 'wbip', values: [{ type: 'accountChange' }] },
  ]

  await popup.getByRole('button', { name: 'Receive', exact: true }).click()
  await popup.getByRole('tab', { name: 'Protected' }).click()
  await expect(shownAddress).toHaveText(first)
  await place.click()
  await popup.getByRole('button', { name: 'New address' }).click()
  await expect(place).toContainText('Address 2 of 2')

  const added = (await shownAddress.textContent()) ?? ''

  // Adding an address, and looking at it, changes nothing for the site.
  expect(added).not.toBe(first)
  expect(await callDapp(dapp, 'getAccounts')).toEqual({ result: [first] })
  expect(await dappEvents(dapp)).toEqual([])

  await place.click()
  await pickAddressOption(popup, 2, 'Make primary')
  await expect(rows.nth(1)).toContainText('Primary')
  await expect.poll(() => dappEvents(dapp)).toEqual(accountChange(added))
  expect(await callDapp(dapp, 'getAccounts')).toEqual({ result: [added] })
  expect((await callDapp(dapp, 'getPublicKey')).result).not.toBe(firstKey)
  expect(await callDapp(dapp, 'getAddresses')).toMatchObject({
    result: [{ address: added, purpose: 'ordinals' }, { purpose: 'payment' }],
  })
  expect(await callDapp(dapp, 'request.wallet_getAccount')).toMatchObject({
    result: { result: { id: added } },
  })

  const signing = await approvalFor(dapp, () =>
    startCall(dapp, 'request.signMessage', [{ address: added, message: 'From the added address' }]),
  )

  await expect(signing.getByTestId('approval-address')).toHaveText(added)
  await Promise.all([signing.waitForEvent('close'), approveIn(signing, 'Sign')])

  const { result: response } = await outcomeOf(dapp, 'request.signMessage')
  const { signature } = (response as { result: { signature: string } }).result

  expect(
    verifyBip322Simple({
      message: 'From the added address',
      address: added,
      signature,
      network: networks.regtest,
    }),
  ).toBe(true)

  // A window that showed one address signs nothing once another is the primary.
  const stale = await approvalFor(dapp, () => startCall(dapp, 'signMessage'))

  await expect(stale.getByTestId('approval-address')).toHaveText(added)
  await rows.nth(0).click()
  await expect(shownAddress).toHaveText(first)
  expect(await callDapp(dapp, 'getAccounts')).toEqual({ result: [added] })
  await place.click()
  await pickAddressOption(popup, 1, 'Make primary')
  await expect(rows.nth(0)).toContainText('Primary')
  await approveIn(stale, 'Sign')
  await expect(stale.getByRole('alert')).toContainText('protected address changed')
  await rejectIn(stale)
  expect(await outcomeOf(dapp, 'signMessage')).toMatchObject({
    error: { code: providerErrorCodes.userRejected },
  })
  await expect
    .poll(() => dappEvents(dapp))
    .toEqual([...accountChange(added), ...accountChange(first)])
  expect(await callDapp(dapp, 'getAccounts')).toEqual({ result: [first] })
  expect((await callDapp(dapp, 'getPublicKey')).result).toBe(firstKey)
})

const regtest = networks.regtest.addressFormat

function scriptOf(address: string): Uint8Array {
  return OutScript.encode(Address(regtest).decode(address))
}

// A transaction Saffron had no part in: a key of the test's own pays the miner.
async function foreignTransaction(): Promise<string> {
  const { privateKey, publicKey } = parsePrivateKey(randomBytes(32).toString('hex'))
  const owner = p2wpkh(publicKey, regtest)
  const txid = fund(owner.address ?? '', '0.0001')
  const funding = (await (await fetch(`${esploraUrl}/tx/${txid}`)).json()) as {
    vout: { scriptpubkey_address: string; value: number }[]
  }
  const index = funding.vout.findIndex((output) => output.scriptpubkey_address === owner.address)
  const transaction = new Transaction()

  transaction.addInput({ txid, index, witnessUtxo: { script: owner.script, amount: 10_000n } })
  transaction.addOutput({ script: scriptOf(minerAddress('bech32')), amount: 9_000n })
  transaction.sign(privateKey)
  transaction.finalize()

  return hex.encode(transaction.extract())
}

async function coinsOf(dapp: Page, count: number) {
  type Coin = { txid: string; vout: number; satoshis: number; address: string }

  await expect
    .poll(
      async () => ((await callDapp(dapp, 'getBitcoinUtxos', [0, 100])).result as Coin[]).length,
      { timeout: 45_000, intervals: [2_000] },
    )
    .toBe(count)

  return (await callDapp(dapp, 'getBitcoinUtxos', [0, 100])).result as Coin[]
}

async function approvedCall(dapp: Page, method: string, values: unknown[], button: string) {
  const approval = await approvalFor(dapp, () => startCall(dapp, method, values))

  await Promise.all([approval.waitForEvent('close'), approveIn(approval, button)])

  return outcomeOf(dapp, method)
}

test('a connected site sends, signs several PSBTs and broadcasts once approved', async ({
  context,
  extensionId,
}) => {
  test.setTimeout(180_000)

  const popup = await startSaffron(context, extensionId)

  await popup.getByRole('button', { name: 'Receive', exact: true }).click()

  const paymentAddress = (await popup.getByTestId('receive-address').textContent()) ?? ''
  const dapp = await openDapp(context)
  const ordinalsAddress = await connectDapp(dapp)
  const inscriptionId = inscribeText('Sent by a site', ordinalsAddress)

  fund(paymentAddress, '0.001')
  fund(paymentAddress, '0.001')
  await popup.reload()
  await coinsOf(dapp, 2)

  const recipient = minerAddress('bech32m')
  const sending = await approvalFor(dapp, () => startCall(dapp, 'sendBitcoin', [recipient, 10_000]))

  await expect(sending.getByRole('heading', { name: 'Send bitcoin' })).toBeVisible()
  await expect(sending.getByTestId('review-recipient')).toHaveText(recipient)
  await Promise.all([sending.waitForEvent('close'), approveIn(sending, 'Send')])
  expect(await outcomeOf(dapp, 'sendBitcoin')).toEqual({
    result: expect.stringMatching(/^[0-9a-f]{64}$/),
  })

  // Not the miner wallet's: an inscription there would ride along when it funds the next test.
  const holder = randomTaprootAddress()

  expect(
    await approvedCall(dapp, 'sendInscription', [holder, inscriptionId, { feeRate: 2 }], 'Send'),
  ).toEqual({ result: { txid: expect.stringMatching(/^[0-9a-f]{64}$/) } })
  mine()
  expect(await inscriptionAddress(inscriptionId)).toBe(holder)

  await popup.reload()

  const psbts = (await coinsOf(dapp, 2)).map((coin) => {
    const transaction = new Transaction()

    transaction.addInput({
      txid: coin.txid,
      index: coin.vout,
      witnessUtxo: { script: scriptOf(coin.address), amount: BigInt(coin.satoshis) },
    })
    transaction.addOutput({
      script: scriptOf(recipient),
      amount: BigInt(coin.satoshis) - 1_000n,
    })

    return hex.encode(transaction.toPSBT())
  })
  const signing = await approvalFor(dapp, () =>
    startCall(dapp, 'signPsbts', [psbts, [{ autoFinalized: true }, { autoFinalized: true }]]),
  )

  await expect(signing.getByRole('heading', { name: 'Sign 2 PSBTs' })).toBeVisible()
  // Two PSBTs and what they take in all are taller than the window, so Sign acts only while its
  // end is on screen. Scrolling back to the top disables it again.
  const sign = signing.getByRole('button', { name: 'Sign', exact: true })

  await expect(signing.getByText(scrollToEndMessage('approve'))).toBeVisible()
  await scrollRequest(signing, 'end')
  await expect(sign).toBeEnabled()
  await scrollRequest(signing, 'top')
  await expect(sign).toBeDisabled()
  await expect(signing.getByText(scrollToEndMessage('approve'))).toBeVisible()
  await sign.click({ force: true })
  await expect(signing.waitForEvent('close', { timeout: 2_000 })).rejects.toThrow()
  await Promise.all([signing.waitForEvent('close'), approveIn(signing, 'Sign')])

  const { result: signed } = await outcomeOf(dapp, 'signPsbts')

  expect(signed).toHaveLength(2)
  expect(await approvedCall(dapp, 'pushPsbt', [(signed as string[])[0]], 'Broadcast')).toEqual({
    result: expect.stringMatching(/^[0-9a-f]{64}$/),
  })

  const rawtx = await foreignTransaction()
  const broadcasting = await approvalFor(dapp, () => startCall(dapp, 'pushTx', [{ rawtx }]))

  await expect(broadcasting.getByRole('heading', { name: 'Broadcast' })).toBeVisible()
  await Promise.all([broadcasting.waitForEvent('close'), approveIn(broadcasting, 'Broadcast')])
  expect(await outcomeOf(dapp, 'pushTx')).toEqual({
    result: Transaction.fromRaw(hex.decode(rawtx)).id,
  })
})

// ord serves an inscription's own page from its origin, so a page there can be any inscription's.
test('a page on the ord server Saffron reads gets no answer and no window', async ({ context }) => {
  const ordPage = await context.newPage()

  await ordPage.goto(`${ordUrl}/status`)

  const windows = context.pages().length
  const heard = await ordPage.evaluate(() => {
    const { saffron } = window as unknown as { saffron: SaffronProvider }
    const codeOf = (call: Promise<unknown>) =>
      call.then(
        () => null,
        ({ code }: { code: number }) => code,
      )

    return Promise.all([codeOf(saffron.getVersion()), codeOf(saffron.requestAccounts())])
  })

  expect(heard).toEqual([providerErrorCodes.unauthorized, providerErrorCodes.unauthorized])
  expect(context.pages()).toHaveLength(windows)
})

// Chrome answers a content script's storage calls for whatever runs in its page's renderer, and
// Saffron's bridge runs in every page, so neither storage area answers it.
test("the script Saffron runs in a site's page reaches none of Saffron's storage", async ({
  context,
  extensionId,
}) => {
  const dapp = await openDapp(context)
  const session = await context.newCDPSession(dapp)
  const worlds: { id: number; origin: string }[] = []

  session.on('Runtime.executionContextCreated', ({ context: world }) => worlds.push(world))
  await session.send('Runtime.enable')

  const bridge = worlds.find(({ origin }) => origin === `chrome-extension://${extensionId}`)

  if (!bridge) throw new Error("The page has no world for Saffron's bridge")

  const inBridge = async (expression: string) => {
    const { result, exceptionDetails } = await session.send('Runtime.evaluate', {
      expression,
      contextId: bridge.id,
      awaitPromise: true,
      returnByValue: true,
    })

    return exceptionDetails
      ? { refused: exceptionDetails.exception?.description }
      : { answered: result.value }
  }
  const refused = { refused: expect.stringContaining('Access to storage is not allowed') }

  expect(await inBridge('chrome.runtime.id')).toEqual({ answered: extensionId })
  // The service worker closes the storage as it starts, which the page may load ahead of.
  await expect.poll(() => inBridge('chrome.storage.local.get(null)')).toEqual(refused)
  expect(await inBridge('chrome.storage.local.set({ settings: {} })')).toEqual(refused)
  expect(await inBridge('chrome.storage.local.clear()')).toEqual(refused)
  expect(await inBridge('chrome.storage.session.get(null)')).toEqual(refused)
})
