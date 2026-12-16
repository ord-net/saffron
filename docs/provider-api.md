# Provider API

Every method, event and error of `window.saffron`.
New here?
Start with [Building a dApp](developers.md).

- Every request method returns a promise and rejects with `{ code, message }` ([Errors](#errors)), except WBIP `request`, which resolves with an `error` property on the JSON-RPC response ([WBIP](#wbip)).
  Event listener methods (`on`, `removeListener`, `addListener`) return synchronously.
- Only `requestAccounts` connects a site.
  A method answers `4100` without a connection, unless its section says it needs none.
- While Saffron is locked, a read answers `-1004`, and a method that opens a window unlocks Saffron first.
- Saffron runs mainnet only.

## Connection

### requestAccounts

```ts
requestAccounts(): Promise<string[]>
```

Connects the site and resolves to `[ordinalsAddress]`.

- Opens the Connect window, which names the wallet and the address the site gets.
- Resolves at once for a site that is already connected.
- Rejects with `4001` when the user says no.

### getAccounts

```ts
getAccounts(): Promise<string[]>
```

Resolves to `[ordinalsAddress]`, or to `[]` when the site isn't connected or Saffron is locked.
Needs no connection.

### disconnect

```ts
disconnect(): Promise<null>
```

Removes the site from every wallet.

- The site's pages hear `accountsChanged([])`, then `disconnect`.
- Needs no connection, and answers `-1004` while Saffron is locked.

### getWalletInfo

```ts
getWalletInfo(): Promise<{ kind: WalletKind; policy: string | null }>
```

Says what the connected wallet is, so a site can offer only what it can do.

- `kind` is `'recovery-phrase'`, `'private-key'`, `'ledger'` or `'miniscript'`.
- `policy` is a miniscript wallet's BIP388 template, such as `tr(@0/**,and_v(v:pk(@1/**),older(52560)))`, and `null` for the others.

### getVersion

```ts
getVersion(): Promise<string>
```

Resolves to Saffron's version.
Needs no connection.

## Network

### getNetwork

```ts
getNetwork(): Promise<'livenet'>
```

Resolves to `'livenet'`.
Needs no connection.

### switchNetwork

```ts
switchNetwork(network: string): Promise<'livenet'>
```

Resolves to `'livenet'` when asked for it, and rejects with `4901` for any other network.
Needs no connection.

### getChain

```ts
getChain(): Promise<{
  enum: 'BITCOIN_MAINNET'
  name: string
  network: 'livenet'
}>
```

Resolves to the chain Saffron runs.
Needs no connection.

### switchChain

```ts
switchChain(chain: string): Promise<{
  enum: 'BITCOIN_MAINNET'
  name: string
  network: 'livenet'
}>
```

Resolves to the same chain for `'BITCOIN_MAINNET'`, and rejects with `4901` for any other.
Needs no connection.

## Addresses

Saffron keeps inscriptions and payments at different addresses.

- **The ordinals address** is the site's account: use it for identity and for inscriptions.
- **The payment address** is a fresh receive address: use it for bitcoin and for change.
- Saffron won't spend coins at the ordinals address as plain bitcoin, so never send change there.

### getAddresses

```ts
getAddresses(): Promise<{
  address: string
  publicKey: string
  purpose: 'ordinals' | 'payment'
}[]>
```

Resolves to two entries, the ordinals address and then the payment address.

- The payment address changes once it is used.
- When the next payment address is outside the discovery gap, this call rejects.
  `getAccounts()` still returns the protected address.
- A private key wallet has one address, so both entries name it.
- A miniscript wallet's entries have `publicKey: ''`.

### getPublicKey

```ts
getPublicKey(): Promise<string>
```

Resolves to the ordinals address's public key: 33 bytes, compressed, in hex.
A miniscript wallet answers `4200`.

## Reading

Reads answer from Saffron's latest read of the chain, at most 30 seconds old.
A read that fails answers `-1003`.

### getBalance

```ts
getBalance(): Promise<{ confirmed: number; unconfirmed: number; total: number }>
```

Resolves to the wallet's balance in SATS.

### getBalanceV2

```ts
getBalanceV2(): Promise<{ available: number; unavailable: number; total: number }>
```

Resolves to the balance in SATS, split by what a send may spend.

- `available` is what a send may spend.
- `unavailable` is the rest: protected coins, unconfirmed coins and dust.

### getInscriptions

```ts
getInscriptions(
  cursor?: number,
  size?: number,
): Promise<{ list: Inscription[]; total: number }>
```

Lists the wallet's inscriptions, highest number first.

- `cursor` starts at 0, and `size` is 1 to 100 (default 20).
- An `Inscription` is `{ inscriptionId, inscriptionNumber, address, output, outputValue, contentType, content, preview }`.
  `inscriptionNumber` is `null` while ord hasn't given the inscription's details yet.
  `contentType` is `null` both while those details are still loading and when a numbered inscription carries no MIME type.
- `output` is the `txid:vout` of the coin that carries it, and `outputValue` that coin's amount in SATS.
- `content` and `preview` are URLs on Saffron's ord server.

### getBitcoinUtxos

```ts
getBitcoinUtxos(cursor?: number, size?: number): Promise<Utxo[]>
```

Lists the plain bitcoin a send may spend.
Build PSBTs from it.

- A `Utxo` is `{ txid, vout, satoshis, scriptPk, address, pubkey }`.
- It leaves out coins at the ordinals address, and coins that are locked, unconfirmed or carrying inscriptions.
- Saffron doesn't support runes, so a coin carrying them is listed as plain bitcoin.
- `cursor` and `size` page as `getInscriptions` does.
- A miniscript wallet answers `4200`.

## Sending

Saffron picks the coins, adds change and shows its own review in the Send window.
Both methods work with every kind of wallet.

### sendBitcoin

```ts
sendBitcoin(
  toAddress: string,
  satoshis: number,
  options?: { feeRate?: number },
): Promise<string>
```

Sends bitcoin and resolves to the txid.

- `satoshis` is a whole number above 0.
- `feeRate` is in sat/vB.
  Without one, Saffron pays its middle estimate.
- `-1001`: too little to spend.
- `-1005`: the broadcast may have gone out.
  Check before sending again, since a second send would pay twice.

### sendInscription

```ts
sendInscription(
  address: string,
  inscriptionId: string,
  options?: { feeRate?: number },
): Promise<{ txid: string }>
```

Sends an inscription's coin whole and resolves to `{ txid }`.

- `feeRate` and `-1005` are as in `sendBitcoin`.
- `-32602`: the inscription can't be sent, or the user locked its coin.

## Signing messages

### signMessage

```ts
signMessage(text: string, type?: 'ecdsa' | 'bip322-simple'): Promise<string>
```

Signs `text` with the ordinals address's key and resolves to the signature in base64.

- `'ecdsa'`, the default, is Bitcoin Core's `signmessage` form.
- `'bip322-simple'` is the BIP322 witness, for Taproot and native SegWit addresses.
- `text` is at most 10,000 characters.
- `text` that is the Saffron portal's sign-in text for another site, or a miniscript wallet's member statement, is refused with `-32602`.
- A [marketplace challenge](#marketplace-packages) naming another host or port is refused with `-32602`.
- A Ledger wallet signs `'ecdsa'` only, and a miniscript wallet answers `4200`.

### multiSignMessage

```ts
multiSignMessage(
  messages: { text: string; type?: 'ecdsa' | 'bip322-simple' }[],
): Promise<string[]>
```

Signs 1 to 20 messages in one window and resolves to the signatures in order.
Each message follows `signMessage`'s rules.

## Signing PSBTs

### signPsbt

```ts
signPsbt(
  psbt: string,
  options?: { autoFinalized?: boolean; toSignInputs?: SignInput[] },
): Promise<string>
```

Signs the wallet's inputs in the Sign PSBT window and resolves to the PSBT.

- `psbt` is hex or base64, and the answer comes back in the same encoding.
- `autoFinalized` defaults to `true`.
  Pass `false` when other signers complete the PSBT.
- A `SignInput` is `{ index, address?, publicKey?, sighashTypes? }`.
  `toSignInputs` takes at most 2,500 of them, and `sighashTypes` at most 16 types.
  Without `toSignInputs`, Saffron signs every input that is the wallet's coin.

Saffron signs verified inputs it controls after approval and rechecks user locks before returning signatures.
It supports `ALL`, `SINGLE` and `NONE`, each with or without `ANYONECANPAY`, and `DEFAULT` on the Taproot key path.
The approval explains what can change after signing, including for mixed sighashes.
It warns about risks such as unusually high fees, unconfirmed coins and inscription loss.
Malformed PSBTs and conflicting input or signing details return `-32602`.
Miniscript wallets use their own signing methods (`4200` here).

### signPsbts

```ts
signPsbts(psbts: string[], options?: SignPsbtOptions[]): Promise<string[]>
```

Signs 1 to 20 PSBTs in one window, all or none.
Each follows `signPsbt`'s rules, with the options at the same index.
To spend a wallet payout before broadcast, pass its parent first and the child second.
Saffron checks the parent’s final txid, the payout and any inscriptions it carries.
The window shows each payment separately for a linked batch.
It totals outgoing payments when every PSBT signs an independent whole transaction and they spend distinct inputs.
Other batches show payments by PSBT number.
Independent alternatives that spend the same input receive a warning.
Saffron refuses a child if confirming it and its required parents would spend the same coin twice.

## Marketplace packages

A connected recovery-phrase wallet exposes these methods on `window.saffron`.
Feature-detect all five.
Other wallet kinds cannot use them.

| Method | Answer |
|---|---|
| `getMarketAccount()` | `{ version: 1, ordinals: { address, publicKey }, payment: { address, publicKey } }`. The first is the current protected address. The stable payment identity is the first BIP84 receive address. Both keys are compressed hex. |
| `signMarketMessages({ ordinals, payment })` | Each entry is `{ address, message }` for its role. Both must use the six-line challenge for the calling host and matching address. The title is `Wallet verification` or `ORD.NET wallet verification`. See the [proof format](provider-spec.md#marketplace-identity-and-packages). One approval returns `{ ordinals, payment }`, each a base64 BIP322 witness. |
| `getMarketDestinations({ purpose, count })` | For `'payout'`, 1–20 fresh Bitcoin receive addresses in order. For `'change'`, ask for one. Change answers `[]` once the wallet has no address index left, for a purchase spending its exact inputs. A payout request that does not fit rejects. |
| `getMarketFundingUtxos({ cursor, size })` | `{ utxos, nextCursor }` with confirmed, unlocked and indexed P2WPKH receive and change outputs free of inscriptions and known rune balances. Each UTXO carries `txid`, `vout`, `satoshis`, `address`, `pubkey` and `scriptPk`. Start at zero, use a size from 1 to 100 and follow `nextCursor` even on an empty or short page. A null cursor means the scan is complete. |
| `signMarketPackage({ version: 1, kind, psbts, parents })` | The partially signed base64 PSBTs in input order. A `'listing'` supplies its transfer PSBTs, combined settlement and recovery, and an empty `parents` array. A `'purchase'` supplies one settlement PSBT, the unsigned transfer transactions in hex, and a positive integer `expectedSpendSats` that must equal the total wallet payment after change. Saffron reviews the package in one window. |

Use the stable payment identity to verify the account.
Use `getMarketFundingUtxos` for market purchases, keeping the address and key of each input.
Use fresh destinations for each listing payout or purchase change.
To sign separate listings from one payout quote, use its addresses in order, starting with the first.
A quote holds no addresses in reserve.
Once a signature commits to an address, Saffron reserves it before returning the signatures.
A quote answers without waiting on the chain, so it can name an address paid since the wallet's last sync.
It also starts the wallet read the approval needs, so ask for it before building the package and the approval window loads sooner.
`signMarketPackage` reviews against a chain read at most 15 seconds old.
If another request took the same address, or that read shows a payment at it, Saffron refuses the package: ask for a fresh quote.
`signPsbt` and `signPsbts` make no such check, so use quoted destinations with `signMarketPackage`.
A reserved address is never quoted again, so list the same inscription again with a new destination.
A restore from the recovery phrase stops after 20 consecutive unused Bitcoin addresses. If 20 listings remain unpaid and only the next one sells, the original installation finds the payout using its saved reservations. A fresh installation can show a lower balance even after that payout confirms. The same limit applies to purchase change.
The user can choose **Scan more addresses** from the wallet menu to find these payments.

For packages Saffron verifies each root with Esplora and reads confirmed assets from ord.
Its ord server must index inscriptions.
Without a rune index the wallet can discover funding and sign packages, and approval warns when rune balances are unknown.
Roots must be unspent, and inscription carriers must be confirmed and indexed.
Saffron warns when ord cannot identify the assets in an unconfirmed anchor or buyer funding coin.
The approval identifies rune-bearing roots and warns that the package could transfer or burn their runes.

The marketplace holds the signed return from the listing's holding address. If it broadcasts the transfer and loses the recovery, the seller's recovery phrase alone cannot bring the inscription back. To keep separately priced items independently recoverable after a partial sale, request one listing per item. A lot sells and recovers as one.

## Broadcasting

### pushPsbt

```ts
pushPsbt(psbt: string): Promise<string>
```

Broadcasts a PSBT whose inputs are all finalized, and resolves to the txid.

- Each push asks for approval in the **Broadcast** window, including for a PSBT Saffron just signed.
- A site with a request waiting gets `-32002`, and a paused site gets `4001`.
- `-1005`: the push may have gone out.
  Pushing the same transaction again is safe.

### pushTx

```ts
pushTx(options: { rawtx: string }): Promise<string>
```

Broadcasts a raw transaction in hex, and resolves to the txid.
It follows `pushPsbt`'s rules.

## WBIP

```ts
request(method: string, params?: object): Promise<{
  jsonrpc: '2.0'
  id: string
  result?: unknown
  error?: { code: number; message: string }
}>
```

Takes WBIP's method names and resolves to a JSON-RPC 2.0 response.

- It never rejects: read `error` in the response.
- Wallet pickers find Saffron in `window.wbip_providers` and `window.btc_providers`, under `id: 'saffron'`.
- Each method follows the rules of the method it works as.
- Four codes change: `4001` becomes `-32000`, `4100` becomes `-32002`, `4200` becomes `-32001` and `-32002` becomes `-32603`.
- An address entry is `{ address, publicKey, purpose, addressType, walletType }`.

### getInfo

```ts
request('getInfo'): { version: string; methods: string[]; supports: string[] }
```

Says which methods Saffron has.
Needs no connection.

### wallet_connect

```ts
request('wallet_connect', {
  addresses?: string[]
  network?: string
}): { id; addresses; walletType; network }
```

Connects the site, as `requestAccounts` does.

- `addresses` lists the purposes to answer, `'ordinals'` and `'payment'` by default.
- `id` is the ordinals address.
- A `network` other than mainnet answers `4901`.

### wallet_getAccount

```ts
request('wallet_getAccount'): { id; addresses; walletType; network }
```

Resolves to the connected account, as `wallet_connect` answers it.
If the Bitcoin recovery window is full, it returns the current protected address and omits the payment entry.

### wallet_disconnect

```ts
request('wallet_disconnect'): null
```

Disconnects the site, as `disconnect` does.
`wallet_renouncePermissions` does the same.
Needs no connection, and answers `-1004` while Saffron is locked.

### wallet_getNetwork

```ts
request('wallet_getNetwork'): { bitcoin: { name: 'Mainnet' } }
```

Resolves to the network Saffron runs.
Needs no connection.

### wallet_changeNetwork

```ts
request('wallet_changeNetwork', { name: string }): null
```

Resolves for `'Mainnet'`, and answers `4901` for any other network.
Needs no connection.

### getAccounts

```ts
request('getAccounts', { purposes: string[] }): AddressEntry[]
```

Resolves to the address entries for `purposes`, and connects the site first if needed.

### getAddresses

```ts
request('getAddresses', {
  purposes: string[]
}): { addresses: AddressEntry[]; network }
```

Works as WBIP's `getAccounts`, with the network beside the entries.

### getBalance

```ts
request('getBalance'): { confirmed: string; unconfirmed: string; total: string }
```

Resolves to the wallet's balance in SATS, as text.

### signMessage

```ts
request('signMessage', {
  address: string
  message: string
  protocol?: 'ECDSA' | 'BIP322'
}): { signature; messageHash; address; protocol }
```

Signs a message, as `signMessage` does.

- `address` must be the ordinals address.
- Without a `protocol`, a Taproot or native SegWit address signs `BIP322` and any other `ECDSA`.
- A Ledger wallet needs `protocol: 'ECDSA'`.

### signMultipleMessages

```ts
request('signMultipleMessages', Message[]): SignedMessage[]
```

Signs 1 to 20 of `signMessage`'s params in one window.
Each answer adds its `message`.

### signPsbt

```ts
request('signPsbt', {
  psbt: string
  signInputs?: Record<string, number[]>
  broadcast?: boolean
}): { psbt: string; txid?: string }
```

Signs a PSBT, as `signPsbt` does.

- `signInputs` maps up to 2,500 addresses to their input indexes, with at most 2,500 indexes in all.
- Saffron finalizes its inputs only with `broadcast: true`, and then broadcasts and answers the `txid`.
- With `broadcast`, the requested signatures must cover the whole transaction, every other input must be final, and the transaction must pass the wallet’s broadcast checks.

### sendTransfer

```ts
request('sendTransfer', {
  recipients: [{ address: string; amount: number }]
}): { txid: string }
```

Sends bitcoin to one recipient, as `sendBitcoin` does.
`amount` is in SATS.

### ord_sendInscriptions

```ts
request('ord_sendInscriptions', {
  transfers: [{ address: string; inscriptionId: string }]
}): { txid: string }
```

Sends one inscription, as `sendInscription` does.

### addListener

```ts
addListener<Name extends WbipEventName>(
  eventName: Name,
  cb: WbipListener<Name>,
): () => void
addListener<Name extends WbipEventName>(listener: {
  eventName: Name
  cb: WbipListener<Name>
}): () => void
```

Adds a WBIP listener for `'accountChange'`, `'disconnect'` or `'networkChange'` and returns a function that removes it.
The event name selects the callback payload (`{ type: 'accountChange' }`, `{ type: 'disconnect' }` or `{ type: 'networkChange'; bitcoin: { name } }`).
The events carry no addresses: ask `wallet_getAccount` after `accountChange`, and `networkChange` never fires.

## Events

### on

```ts
on<Name extends ProviderEventName>(
  event: Name,
  listener: ProviderEvents[Name],
): SaffronProvider
```

Adds a listener and returns the provider.

- `accountsChanged` (`(accounts: string[]) => void`) fires when the active wallet or its primary protected address changes.
  An empty list means the site has no address to use because it lost its connection or Saffron is checking the new address.
- `disconnect` (`() => void`) fires when the site is disconnected, from the site or from **Settings → Connected sites**.
- `networkChanged` (`(network: CommonNetwork) => void`) and `chainChanged` (`(chain: ProviderChain) => void`) take a listener and never fire.

### removeListener

```ts
removeListener<Name extends ProviderEventName>(
  event: Name,
  listener: ProviderEvents[Name],
): SaffronProvider
```

Takes a listener off and returns the provider.

## Errors

| Code | Meaning |
|---|---|
| `4001` | The user rejected the request or closed the window |
| `4100` | The site isn't connected, or the page is on an ord server Saffron reads |
| `4200` | The connected wallet can't do this |
| `4901` | The request names another network than mainnet |
| `-32002` | A request from this site is already waiting |
| `-32601` | No such method |
| `-32602` | Invalid parameters, and the message names the problem |
| `-32603` | Internal error |
| `-1001` | Too little to spend |
| `-1002` | An inscription would be burned or split |
| `-1003` | Saffron couldn't read the chain |
| `-1004` | Saffron is locked |
| `-1005` | A broadcast may have gone out |
