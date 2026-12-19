# `window.saffron` in full

Every rule of `window.saffron` for sites: each method's checks, what its window shows and what it refuses.
[provider-api.md](provider-api.md) is the short reference for dApp developers, and [developers.md](developers.md) their guide; both say less than this file and nothing it doesn't.

Saffron sets one name on the page, `window.saffron`, and no other, so it runs beside any other wallet.
A page calls it in one of two ways:

- **Methods.** `window.saffron.requestAccounts()`, `signPsbt(psbt, options)` and the rest take the names and arguments ordinals sites already call on browser wallets, so existing wallet code usually works with `window.saffron` passed to it.
  Each returns a promise that rejects with `{ code, message }`.
- **WBIP `request`.** `window.saffron.request(method, params)` takes WBIP's method names, and WBIP004 discovery finds it ([WBIP request interface](#wbip-request-interface)).

`@saffron/provider` (`packages/provider`) holds the types, error codes and argument names.
It builds to one ESM file and one declaration file with no dependencies (`pnpm --filter @saffron/provider build`), and isn't published on npm.

The methods a miniscript portal calls are in [portal-api.md](portal-api.md).

## Addresses

Saffron splits a wallet's addresses by purpose, where a site may expect one address for everything.

| Call | Resolves to |
|---|---|
| `getAccounts()` / `requestAccounts()` | `[ordinalsAddress]`: the wallet's primary protected address, Taproot for a recovery phrase or Ledger wallet. Use it for identity and for inscriptions. While confirmed history no longer reaches the chosen address, Saffron uses the first protected address. |
| `getPublicKey()` | That address's public key: 33 bytes, compressed, in hex. |
| `getAddresses()` | `[{ address, publicKey, purpose: 'ordinals' }, { address, publicKey, purpose: 'payment' }]`. The payment entry is the current fresh receive address. |
| `getBitcoinUtxos()` | `{ txid, vout, satoshis, scriptPk, address, pubkey }[]`: the plain bitcoin a send may spend, from every payment address. Coins at the ordinals address, coins the user locked, unconfirmed coins and coins carrying inscriptions never appear. Saffron doesn't recognise runes, so a coin carrying them is listed as plain bitcoin. |

A site can request an ordinary payment address only within the confirmed Bitcoin recovery window.
A new WBIP connection checks the requested addresses before saving the site’s grant.
An already connected site must still have its grant for the wallet that was synced.
When a connected site unlocks Saffron, Connect closes and the ordinary address read checks its grant and returns its result or error.
A WBIP request for ordinals alone can still return its protected address when the Bitcoin window is full.
`wallet_getAccount` also returns the current protected account in that case, with only the ordinals entry.

Send change to the `payment` address, not to `getAccounts()[0]`: Saffron protects the coins at the ordinals address and won't spend them as plain bitcoin.

- A private key wallet has one address, so every call above answers it, and `getBitcoinUtxos()` lists its spendable coins.
- A miniscript wallet's addresses pay scripts with more than one key, so its entries have `publicKey: ''`.
  A site gets its addresses, balances and inscriptions, and the sends Saffron builds (`sendBitcoin`, `sendInscription`).
  `getPublicKey`, `getBitcoinUtxos`, `signMessage`, `multiSignMessage`, `signPsbt` and `signPsbts` answer `4200`: before any window while Saffron is unlocked, and in the window once it unlocks.

## Connections

A site connects to one wallet.
`requestAccounts()` opens the Connect window, which names the wallet and the address the site gets, and only it connects.
WBIP compares its final account ID with the one shown in Connect before granting access, including for a payment-only request.
Saving a new grant completes approval for the address shown.
A later primary change follows the usual `accountsChanged` flow.
Saffron keeps a wallet's connected sites in that wallet's encrypted state, so switching wallets changes which sites are connected.
**Settings → Connected sites** lists the active wallet's sites, each with **Disconnect**.
Dismissing Connect after an approval attempt fails and leaves the window open for retry returns a user rejection (`4001`, WBIP `-32000`), including for a trusted portal.

- **Every kind of wallet connects**, with two exceptions the window explains: a Ledger or miniscript wallet whose keys are for another network than Saffron runs, and a miniscript wallet whose backup isn't saved yet.
  Closing that window answers `4001`, as a rejection does, so a site can't learn what kind of wallet the user has.
- **One network.** Saffron runs mainnet, and no window names it.
- **No window opens by itself.** Without a connection every method answers `4100`, except `getAccounts`, `getNetwork`, `getChain`, `getVersion`, `disconnect`, `switchNetwork` and `switchChain`.
- **While Saffron is locked**, `getAccounts()` answers `[]` and the other reads `-1004`.
  `requestAccounts()` and the methods that open a window unlock Saffron first, then check the connection.
  If the wallet locks while Connect is open, the user can unlock and approve.
  The address read must finish in that session.
  If Saffron locks during a wallet read, native `getAccounts()` answers `[]` and other pending reads answer `-1004`, even after Saffron unlocks.
  If the user disconnects the site or switches to a wallet without a grant for it during an account check, native `getAccounts()` answers `[]` and a pending `requestAccounts()` answers `4100` without opening Connect again.
  Locking Saffron, disconnecting the site, switching wallets or changing the primary during message signing stops the approval before the site receives a signature.
- **Ord servers.** A page on an ord server Saffron reads, built-in or custom, gets `4100` from every method and can't connect, since any inscription's code can run at that origin.
  This includes pending requests and a **Connect** window already open when the user chose that server.
  Even a page that connected before its server became the custom ord server receives no events while Saffron reads that server.
- **Approving does what the window showed.** If the active wallet changed while the window was open, approving is refused.
  A change of Esplora or ord server since a transaction review started also prevents approval.
  If either server changes during the final checks, Saffron stops before broadcasting.
  The approve button acts only while the end of the request is on screen, and a message to sign is drawn whole there, however long.
- **Reads** (`getAddresses`, the balances, inscriptions and coins) answer from Saffron's read of the chain when it is at most 30 seconds old.
  Older reads refresh, and an indexer failure answers `-1003`.
  If the chosen protected address is beyond the first 20, the next account read can restore it when a confirmed payment brings it back within the recovery window.
  Changing chain servers during the history check returns `-1003`.
  If the user disconnects the site during a successful read, the request answers `4100` before returning any wallet data.

## Methods

| Method | Window | Resolves to |
|---|---|---|
| `requestAccounts()` | Connect | `[ordinalsAddress]`; at once for a connected site while Saffron is unlocked |
| `getAccounts()` | — | `[ordinalsAddress]`, or `[]` when the site isn't connected or Saffron is locked |
| `disconnect()` | — | `null` |
| `getNetwork()` / `switchNetwork(network)` | — | `'livenet'` |
| `getChain()` / `switchChain(chain)` | — | `{ enum: 'BITCOIN_MAINNET', name, network }` |
| `getVersion()` | — | Saffron's version |
| `getWalletInfo()` | — | `{ kind, policy }` |
| `getPublicKey()` | — | The ordinals address's public key |
| `getAddresses()` | — | The ordinals and payment entries |
| `getBalance()` | — | `{ confirmed, unconfirmed, total }` in SATS |
| `getBalanceV2()` | — | `{ available, unavailable, total }` in SATS |
| `getInscriptions(cursor, size)` | — | `{ list, total }` |
| `getBitcoinUtxos(cursor, size)` | — | The coins a send may spend |
| `sendBitcoin(toAddress, satoshis, { feeRate })` | Send | The txid |
| `sendInscription(address, inscriptionId, { feeRate })` | Send | `{ txid }` |
| `signMessage(text, type)` | Sign message | The signature, base64 |
| `multiSignMessage([{ text, type }])` | Sign message | The signatures, in order |
| `signPsbt(psbt, { autoFinalized, toSignInputs })` | Sign PSBT | The PSBT, in the encoding it came in |
| `signPsbts(psbts, options[])` | Sign PSBT | The PSBTs |
| `pushTx({ rawtx })` / `pushPsbt(psbt)` | Broadcast | The txid |

A method that is neither here nor in [portal-api.md](portal-api.md), such as `inscribeTransfer` or `signData`, doesn't exist on `window.saffron`: calling it throws a `TypeError` in the page.

### Network and connection

- `switchNetwork('livenet')` and `switchChain('BITCOIN_MAINNET')` answer at once, with no window and no connection.
  Any other name answers `4901`, and a `network` that isn't text `-32602`.
- `disconnect()` removes the site from every wallet and sends `accountsChanged([])` and `disconnect` to its pages.
  A site that isn't connected gets `null` and hears no events, and while Saffron is locked the call answers `-1004`.
- `getWalletInfo()` says what the connected wallet is, so a site can offer what the wallet can do before asking.
  `kind` is `recovery-phrase`, `private-key`, `ledger` or `miniscript`.
  `policy` is a miniscript wallet's BIP388 template, its keys written `@0/**`, `@1/**` and so on and never the keys themselves (`tr(@0/**,and_v(v:pk(@1/**),older(52560)))`), and `null` for the others.

### Balances, inscriptions and coins

- `getBalance()` is Home's total.
- `getBalanceV2()`: `available` is what Send may spend.
  `unavailable` is the rest: protected coins (everything at the ordinals address, coins the user locked and, in single-address and miniscript wallets, inscribed ones), unconfirmed coins and dust.
- `getInscriptions()` lists every inscription on the wallet's coins, at any address, highest number first.
  An entry is `{ inscriptionId, inscriptionNumber, address, output, outputValue, contentType, content, preview }`.
  `inscriptionNumber` is `null` while ord hasn't given the inscription's details yet, and `contentType` is `null` both while those details are still loading and when a numbered inscription carries no MIME type.
  `content` and `preview` are on Saffron's built-in ord server, whatever server the wallet reads from, so they never carry a custom server's address.
  A coin lists at most 20 inscriptions, so `total` can undercount a heavily inscribed coin.
- `getInscriptions` and `getBitcoinUtxos` page from `cursor` (from 0, default 0) by `size` (1 to 100, default 20), else `-32602`.

### Sending

`sendBitcoin` has Saffron build the send as its own Send does: from the coins Send may spend, with fresh change, at `feeRate` sat/vB, or at the middle of Esplora's estimates without one.

- The window shows what Send's Review shows, and a recipient check that needs **I checked this address** needs it here too.
- `satoshis` is a whole number above 0.
  An invalid fee rate, or a `memo` or `memos` option (Saffron adds no OP_RETURN), answers `-32602` before the window opens.
- Too little to spend answers `-1001`.
- A miniscript wallet's send is built along each path its seed completes alone, from the same read.
  The window lists those paths with their fees, starts on one with no timelock or secret, and asks for the chosen path's secrets, which approving checks.
  If no path can make the send, the window shows why the plainest one can't.

`sendInscription` sends the inscription's coin whole, with its postage, as an inscription's own **Send** does.
The window refuses (`-32602`) an inscription Send wouldn't move, and one whose coin the user locked, which only the user's own **Send** moves.

**A broadcast that may have gone out.** When the server neither confirms a broadcast nor returns a node refusal and Esplora doesn't show the transaction, the window warns that it may have gone out.
This includes HTTP timeouts and rate limits.
Approving again sends the same transaction.
For a miniscript wallet, the window keeps the attempted spend path selected and disables the other paths after that warning.
Once that window closes or is rejected, the site hears `-1005`, never `4001`.

### Signing messages

`signMessage(text, type)` signs with the key of the ordinals address `getAccounts()` returns, or a private key wallet's own key.
The window checks the primary’s confirmed history when it opens and again on approval.
If the window cannot read that history when it opens, it shows the error and the site hears `-1003`.
If the user disconnects the site during that check, the site hears `4100`.
If another address becomes primary, including when a reorg puts the shown address outside the recovery window, the site must ask again.

- `ecdsa`, the default, is Bitcoin Core's `signmessage` form in base64, with the compressed key's P2PKH header for every address type (not BIP137's SegWit headers).
- `bip322-simple` is the witness alone in base64, for Taproot and native SegWit addresses; another address type is refused in the window (`-32602`).
- A Ledger wallet signs `ecdsa` on the device, and refuses `bip322-simple` in the window (`4200`).
  If Saffron locks while the device prompt is open, the user must approve on the Ledger again after unlocking.
- Text is at most 10,000 characters and holds no Unicode directional controls (such as U+202E), else `-32602`.
- Text that is a portal's sign-in text for another origin than the calling site's, or a miniscript wallet's member statement, answers `-32602` before the window opens.
  A portal takes either, signed, as the user's own word to it, and `signInToPortal` and `proveMiniscriptKey` sign them ([portal-api.md](portal-api.md)).
  A site's own sign-in text signs like any message.
- A six-line [marketplace challenge](#marketplace-identity-and-packages) for another host or port answers `-32602` before the window opens, including through WBIP.
- `multiSignMessage` takes 1 to 20 messages, shown and signed in one window, in order.

### Marketplace identity and packages

These native methods act on the connected recovery-phrase wallet.
When an unlocked private-key, Ledger or miniscript wallet is connected, both signing methods return `4200` before opening an approval. A locked wallet checks its kind after unlock.
The [provider API](provider-api.md#marketplace-packages) gives their wire types.
`getMarketAccount` returns the active protected address and BIP84 external index zero.
A change to the chosen protected address changes the account.
The first payment key serves as a stable identity across receives.
`signMarketMessages` requires both role addresses and two verification challenges, each with exactly six lines: `Wallet verification` (Ord.net uses `ORD.NET wallet verification`), `Domain: <host>`, `Address: <address>`, `Nonce: <32 lowercase hexadecimal characters>`, `Issued At: <UTC ISO timestamp>`, and `Expiration Time: <UTC ISO timestamp>`.
Timestamps include milliseconds.
Each must name the host and port of the caller and its own signer.
The window shows both messages and their addresses in full.
Both proofs are BIP322 simple witnesses.

`getMarketFundingUtxos({cursor,size})` examines up to 100 spendable native SegWit coins per call.
It returns `utxos` and `nextCursor`.
The cursor advances over every candidate examined, including outputs filtered out by ord.
The last page has a null cursor.
Each page checks the wallet's ord server is on its network and indexes inscriptions.
Each returned coin is confirmed, unlocked, indexed, unspent and free of inscriptions.
Funding discovery excludes known rune balances.
Without a rune index, balances can be unknown.
Receive and change coins each carry their own compressed public key.
Package signing checks independently again.

`getMarketDestinations` previews a run of up to 20 consecutive unused Bitcoin receive indexes after the issued and reserved addresses and payments within the ordinary recovery window.
An isolated paid index beyond that window moves the run only if it would fall among the requested destinations.
A site can split a payout quote across listings by signing them in order, starting with the first address in the quote.
An unused index zero can be a payment destination once; proving the stable identity does not use it for a payment.
Repeated reads can return the same addresses.
A preview answers from the account as the wallet's last sync saved it, so a site never waits on the chain for a quote.
A `signMarketPackage` approval reviews the package against a chain read at most 15 seconds old.
A purchase is reviewed against a sync, so when the wallet holds none under 15 seconds old, a preview of its change starts one without waiting for it, and the sync runs while the site builds its package.
When a listing opens and again on approval, Saffron reads its roots and checks whether a payment has reached any of its submitted payout addresses.
When that read shows a payment at a previewed address, Saffron refuses the package and the next preview skips the address.
A payment at a purchase's change address newer than the sync goes unseen until the next one.
A purchase can ask for exactly one change address; only a wallet past its last address index, 19,980, returns an empty array.
Listing payouts need the complete requested count.
Approval claims the actual destinations in order through one serialized account update, before giving the site any signatures.
Account, connection, primary address, spendability and destination changes can invalidate a review.
A signed listing or purchase keeps its addresses for good, whether or not it settles, and a new listing of the same inscription takes new ones.
These addresses may run past the recovery window, the 20 addresses after the last confirmed payment that a restore from the recovery phrase scans.
The current installation scans 20 addresses past the last one it issued or reserved. A fresh installation has no record of those reservations. It can miss a confirmed payout or purchase change if the earlier addresses remain unpaid.
On a purchase, `signMarketPackage` names each local wallet paid at a receive address beyond its own recovery window, including a wallet receiving a seller payout or royalty at checkout.
Direct listings through `signPsbt` and `signPsbts` use the current reservations to label wallet-owned payouts, including addresses quoted since the last sync.
Known low: a direct listing may pay any address and gets no freshness check, so one that pays a previewed address reuses it if a payment reached it since the wallet's last sync.
No Receive screen or signature has given out a previewed address, so such a payment needs a site that paid a quote it never had signed, or the same recovery phrase in another wallet.
After restoring a recovery phrase, the user can choose **Scan more addresses** to find payouts beyond the gap.
The extension’s **Receive** page can show the next Bitcoin address after these reservations even when it is beyond that window (see [Addresses](architecture.md#6-addresses)).

`signMarketPackage` checks version 1 listing or buy-now packages.
A listing contains one transfer per single listing or one transfer for a lot, the seller settlement, then the recovery.
The maximum is 20 inscription-bearing input coins and 22 PSBTs. A coin can carry several inscriptions.
A purchase contains one settlement and its unpublished parents as unsigned transactions.
It must include the positive integer `expectedSpendSats` from the purchase quote.
Saffron checks the quote against the buyer’s funding inputs minus change and shows that amount as **Wallet spend**.
When funding exceeds the quote, only the final output after the seller payouts can count as change, and its address must match the quoted change address.
When funding equals the quote, even a final royalty to that address counts as a payment.
Other payments to the buyer, including creator royalties, count toward the quoted spend.
Saffron preserves the seller’s Taproot script signature on each holding input when it signs the buyer’s funding inputs.
A supplied parent only supplies its transaction bytes.
The wallet verifies the parent ID, the value and script of each root, and its unspent status against Esplora.
Ord must index inscriptions, and each confirmed root must be indexed.
A listed inscription needs a confirmed, indexed carrier so the wallet can verify its identity and delivery.
For an unconfirmed anchor or buyer funding coin, the approval names the outpoint and warns that any inscriptions or runes could be transferred or burned.
If a root carries known runes, the approval names its outpoint and warns that the package could transfer or burn them.
If ord cannot determine rune balances on confirmed roots, the approval warns that runes could be transferred or burned.
At checkout Saffron verifies that the connected wallet owns every buyer funding outpoint before it requests the package roots from its servers.
Funding must be an unlocked coin the connected wallet can sign.
If the site supplies a coin from the protected address or a coin with inscriptions, the approval names the funding outpoint and identifies any known inscriptions at risk.
The wallet checks the whole inscription ranges, seller payout indexes, signing keys, allowed sighashes and recovery destinations.
A listing approval leads with **Listing price** (single item), **Lot price** (bundle) or **Total** (independent listings), confirms the connected wallet in the card's lower band (with the payout address directly for a single item or lot, or an expandable **Addresses** drawer for independent listings), and lists each inscription in one unified card with its preview, coin value in SATS, price and whole ID.
Marketplace anchors pay the listing transfer fees, so a listing approval omits the network fee row; a high estimated fee rate still triggers a warning below.
To return the inscriptions intact, the broadcaster keeps the protected inputs in order and appends fee inputs after them.
A purchase shows the wallet spend and the network fee before the inscriptions and outputs. The first ten outputs are visible, with **Show all** for the rest. An output without an address shows its script and identifies on-chain data.
A warning about an inscription bought from another local wallet appears before the lists.
A purchase reserves unused receive addresses it recognizes across local wallets, including the buyer’s change and royalties paid to the buyer, a Ledger wallet or a miniscript wallet.
Checkout still warns about a royalty to a previously paid address beyond the seed recovery window.
Saffron warns when a transfer or purchase settlement has a high estimated fee rate, when a listing pays no more than the inscription postage, or when a purchase pays a seller zero.
The approval identifies the transaction that uses a different version, omits the explicit fee replacement signal, or sets an absolute or relative lock.
The marketplace can collect signatures while a confirmed coinbase input is still immature and broadcast once it matures.
Outside inputs can spend native SegWit outputs, including P2WSH and Taproot, and can already hold partial signatures or a final witness.
Saffron preserves those signatures when signing its own inputs.
A changed review returns no signatures.
The site receives each partially signed PSBT in its original version and handles broadcasting.
Saffron preserves unknown and proprietary records in the global, input and output maps, as required by [BIP 174](https://bips.dev/174/#specification).
For PSBTv2, Saffron updates the transaction modification flags to reflect the signatures it adds, as required by [BIP 370](https://bips.dev/370/#signer).
A marketplace can broadcast the transfer before a sale. Saffron does not track the holding address or keep its Taproot policy or signed recovery. If the marketplace loses its records after the transfer, the seller's recovery phrase alone cannot recover the inscriptions.
The recovery uses `SIGHASH_ALL|ANYONECANPAY`. Its outputs are fixed, but anyone who obtains the signature, including after broadcast, can change the other inputs. The inscriptions can go to the miner as fees or acquire child inscriptions the seller did not approve.
Independent listings in one request share a recovery.
Once an item sells, its holding output has been spent.
Recovering the remaining items then requires supplying the value of the sold carriers as well as the fee.
A marketplace can request one listing at a time to give each item its own recovery.

### Signing PSBTs

For site PSBTs, including marketplace packages, dust, a zero fee or a transaction above the standard relay size limit are all compatible with signing.
The broadcaster’s node applies its relay policy when the transaction is submitted.

`signPsbt` takes hex or base64, at most 1,000,000 characters, and answers in the same encoding.

- `autoFinalized` (default `true`) puts Saffron's signatures in its inputs' final witness or script.
- Without `toSignInputs`, Saffron signs every input that is its coin.
  With it, each entry needs `index` and may add `address` or `publicKey`, which must be that input's (checked in the window, else `-32602`).
  An `address` that isn't one of Saffron's network, or a `publicKey` that isn't 32 or 33 bytes in hex, answers `-32602` before the window opens.
  So does a request with more than 2,500 transaction inputs (`maximumPsbtInputs`), more than 2,500 `toSignInputs` entries (`maximumToSignInputs`, counted cumulatively across `signPsbts`), or more than 16 `sighashTypes` in one entry.
- `sighashTypes` only lists what the site allows.
  Saffron signs with the input's own `sighashType` field, else `SIGHASH_DEFAULT` (Taproot) or `SIGHASH_ALL`, and refuses one the list leaves out.
- Saffron signs its coins on their key path only, so `disableTweakSigner`, `useTweakedSigner: false` and `tapLeafHashToSign` answer `-32602`.
- `signPsbts` takes 1 to 20 PSBTs and an optional options list of at most one entry per PSBT.
  It reviews each as `signPsbt` does, against the same read, in one window, and signs all or none.
  A later PSBT can spend a wallet output created by an earlier PSBT in the same request, before either transaction is broadcast.
  To derive a wallet coin, Saffron requires a parent signature covering every input and output, verifies the final txid, and traces the inscriptions in the payout.
  One selected `ALL` or Taproot `DEFAULT` signature provides that commitment even when another selected signature authorizes a partial listing.
  Saffron can reconstruct the final txid of a native or wrapped SegWit parent before collecting witness signatures.
  For a co-signer’s payout, the child can also supply the full funding transaction in `nonWitnessUtxo`.
  Its verified txid links it to the parent for the batch’s conflict checks.
  When every selected child input uses `ANYONECANPAY`, other inputs are optional, including a payout from a partial listing.
  This applies whether the site selects the inputs or Saffron selects them automatically.
  Transaction input details group linked outputs by parent PSBT and list their outpoints.
  When wallet and co-signer inscriptions share an output, the child’s departure warning prioritizes known wallet inscription IDs within the display limit.
  If another carrier splits across outputs, the window still names inscriptions known to have reached a proposed wallet input, including when Saffron signs only a separate fee input.
  A notice on that PSBT says Saffron couldn't trace every inscription into the input's coin, so some may not be shown.
  The expanded details explain that unconfirmed outputs may contain unindexed inscriptions or runes.
  If independent PSBTs commit to spending the same coin, each affected PSBT shows a warning.
  If a later signature requires a wallet payout, Saffron checks its inscription trace even if the payout was optional earlier in the batch.
  The batch is refused if confirming a child and its required parents would spend the same coin twice.
  The child’s outpoint fixes every input of the parent it names, including inputs the parent’s own `ANYONECANPAY` signatures leave optional.

The window reviews the PSBT under the rules below.
Risks appear before signing. An invalid transaction, a request outside the wallet’s signing authority, or a marketplace checkout whose spend differs from the quote is refused.

- **Which coins.** Saffron signs coins from a chain read at most 15 seconds old and excludes any spent since that read.
  A site can explicitly include a confirmed plain dust input.
  Signing warns when an input is unconfirmed, immature or unindexed, or Send would otherwise protect it.
  An unindexed coin at the protected address gets both warnings because ord cannot yet identify its inscriptions.
  Before signing, Saffron rechecks unindexed wallet inputs, including those signed earlier, and incomplete inscription data it fetched for other inputs.
  A changed review requires a fresh approval.
  User-locked inputs remain unavailable, and miniscript wallets use their own signing methods.
  Saffron checks locks on approval, before releasing signatures and again before broadcasting a transaction it just signed.
- **Its own fields.** Saffron writes its inputs' fields itself from its read (the coin, a Legacy coin's funding transaction, and the redeem script or Taproot internal key).
  It preserves the sequence, PSBTv2 lock times and opaque metadata, respects the requested sighash and refuses an input whose `witnessUtxo` claims another coin.
- **What the signature commits to.** A site can request `ALL`, `SINGLE` or `NONE`, with or without `ANYONECANPAY`, or `DEFAULT` for Taproot.
  A PSBT may mix those types. The approval explains which inputs or outputs can still change after signing.
  For a mixed request whose proposed outputs exceed its inputs, signing warns if each signature can still be used independently.
  A signature that fixes all inputs is refused when the outputs it individually commits to exceed those inputs.
  The approval identifies known wallet inscriptions even on inputs the site did not ask Saffron to sign.
  A previous signature may already authorize those inputs.
  When an `ALL|ANYONECANPAY` input alone exceeds the sum of the outputs, the approval shows the difference as the minimum fee for any transaction using that input’s signature, even if the final fee and rate are unknown.
  For a partial payment it shows where they would go with the inputs as proposed, or that the destination is unknown when an earlier input amount is missing.
  Taproot requires an output at the same index as each `SINGLE` input. For Legacy and SegWit v0, Bitcoin permits a missing output, but Saffron’s signing library requires the pair.
- Saffron reserves local receive addresses covered by any of its signatures. `ALL` covers every output, `SINGLE` covers the output at that input’s index, and `NONE` covers no outputs.
- **Coins spent meanwhile.** Before signing, Saffron checks whether it has since broadcast a spend of any input the requested signatures commit to, including a wallet coin signed earlier.
  A conflicting spend invalidates the approval.
- **Reads.** A read that fails, of the wallet, a funding transaction or ord, answers `-1003`.
  Its message is always "Saffron couldn't read the chain, or its server refused the request.": the reason can name the server the wallet reads, so only a window shows it, and a request with no window shows it nowhere.

**A whole signature** (`SIGHASH_DEFAULT` for Taproot, or `SIGHASH_ALL`) fixes the transaction, so Saffron checks all of it.

- It reads the coin of every input it doesn't sign from its funding transaction, which must hash to its txid, and that coin's inscriptions from ord.
- The review counts wallet-owned inputs the site left unsigned toward the spend and warns that the site could use a previous signature for them.
- An input whose coin is at an address of another of the user's wallets in Saffron (one that signs a site's PSBTs on this network, so not a miniscript wallet) gets a warning in the window, naming that wallet.
  The site hears nothing of it, so it can't learn which coins the user's other wallets hold.
- For an unpublished parent, a signing-only request can include its complete transaction as `nonWitnessUtxo`. Saffron verifies its txid and outputs, and warns that its inscriptions are unknown until it can be indexed.
  Missing funding data, contradictory prevouts, or fixed outputs that exceed fixed inputs return `-32602`.
- The window shows how many inputs Saffron signs and what they hold, every output labeled (your protected address, your payment address, your change, or your address in a single-address wallet; someone else) with the inscriptions that land there, the fee and its rate, and what leaves the wallet or what it gets.
  An output with no address, such as an `OP_RETURN`, shows its whole script in hex.
- The rate sizes each output from its script, and another's input that isn't a single-key type (a P2SH coin included) at the least an input takes, so it errs high, and an estimate above 5,000 sat/vB gets a warning.
- **Inscriptions.** The approval warns if an inscription carrier would split, go to fees, or pay a script without an address.
  For a wallet-owned carrier, the warning lists the first 20 affected inscriptions by number and full ID and reports how many more the input holds.
  When a wallet output receives inscriptions from two or more separate inputs, the approval warns that it combines them into one coin.
  BIP68 relative age locks and unreached `nLockTime` delays on committed inputs also produce warnings.
  High-severity risks (`SIGHASH_NONE` / `SIGHASH_NONE|ANYONECANPAY`, wallet inscription carriers at risk, listings paying someone else, paying less than the coin holds or paying an addressless script, and fee rates above 5,000 sat/vB) appear in danger tone.
  One gets a warning, with its inscriptions named by number and whole ID, when it lands outside the wallet, when it lands at one of the wallet's own payment addresses (a later payment can spend it there), and when it stays in the wallet beside an input Saffron doesn't sign (an inscription made in that input could name the wallet's as its parent).
  Carriers outside the active wallet that face those risks get one notice per outcome, and the coins ord hasn't indexed yet get one.

**A listing signature** (`SIGHASH_SINGLE|ANYONECANPAY`) pairs its input with the output at the same index.
When a PSBT also proposes a payment, the window shows the listed coin, its price and the payout recipient together, and explains that the sale can settle without the proposed payment.

- It shows the coin's amount and inscriptions, the payment and whom it pays (the wallet's own address or someone else), and that anyone can take the coin by paying that, until it moves.
- A payment to someone else, or of less than the coin holds (whoever completes the listing gets the rest), gets a warning.
  A payout script with no address is shown in full with a warning.
  If the payout uses `OP_RETURN`, the warning says the seller receives 0 SATS from that output.
- For a Taproot or Ledger signature with `ANYONECANPAY`, Saffron reads the funding transactions of other inputs that omit their coin.
  An earlier PSBT in the batch can supply an optional input’s amount and script when its transaction hashes to the referenced txid.
  An input that already supplies its coin needs no extra lookup for that signature.

**Several PSBTs.** If every PSBT signs an independent whole transaction and they spend distinct inputs, the window totals the outgoing payments.
Incoming payments do not reduce that total.
For any other batch, the window shows each payment by PSBT number with its amount, or **Spend unknown** when it cannot be calculated.
Amounts for partial signatures are marked as proposed.
For independent alternatives that commit to spending the same input, each warning names the other PSBTs that use it.
Input details show up to 20 inscription IDs per coin and the number omitted.
Then come every warning about the user's own coins, each naming its PSBT, each coin a PSBT lists with its price and who is paid, and each PSBT in full.

**Ledger wallets.** The window's **Sign on Ledger** hands the device each reviewed PSBT with key origins on the inputs Saffron signs alone, and takes every other key origin off, so the device signs only those inputs; each SegWit v0 coin carries its funding transaction.
The device signs one script type a pass, and shows every input it doesn't sign in that pass as external.
The window reminds the user to enable **Sighash types** in the Bitcoin app for nondefault signatures.
Saffron puts the device's signatures into the transaction it reviewed, never a PSBT the device sends back, and approves only with one for each input it signs, each by that coin's key, with the sighash it chose.
`sendBitcoin` and `sendInscription` sign the same way.

### Broadcasting

`pushTx({ rawtx })` and `pushPsbt(psbt)` broadcast and resolve to the txid.
`pushPsbt` needs every input finalized, else `-32602`.

- A paused site gets `4001`, and a site with a request waiting gets `-32002`.
- Saffron decodes the transaction before opening a window, including while the wallet is locked.
  An unreadable transaction or PSBT answers `-32602`.
- Each push opens the **Broadcast** window, including for a transaction the wallet just signed.
  It shows what the transaction pays, labels the wallet's own addresses and warns when it spends the wallet's coins.
  It shows the network fee and fee rate from the final transaction, or **Unknown** when an input amount is unavailable.
  A fee rate above 5,000 sat/vB displays a danger warning before the outputs.
  A wallet input amount that disagrees with its funding transaction stops the review with a chain-read error (`-1003`), as does an invalid funding transaction or a server failure.
  The review reads up to 100 distinct funding transactions.
  Inputs beyond that limit or with a missing parent (HTTP 404) have unknown amounts.
  If a carrier would split, go to fees or pay a script without an address, the warning shows the full IDs of up to 20 inscriptions, their numbers when known, and the total count.
  When an entire carrier goes to someone else, the warning shows the recipient address and the wallet’s inscriptions on that input.
  In a recovery-phrase or Ledger wallet, the window warns when an entire carrier goes to the wallet’s own receive or change address, where a later Bitcoin payment can spend its inscriptions.
  If an earlier input amount is unknown, the window identifies the known wallet inscriptions whose destination it cannot trace.
  It also warns about wallet inputs ord has yet to index.
  If the fee is unknown or a wallet input is unindexed, Saffron refreshes the Broadcast review on approval.
  A change to what the window showed requires a fresh approval.
  An output with no address shows its whole script in hex, as in the Sign PSBT window.
- A transaction spending a coin another transaction already spent is refused with `-32602`, so a site can't replace the user's own send; the same transaction pushed again isn't.
- A push whose outcome is still unknown after checking Esplora answers `-1005` once the Broadcast window closes or the user rejects it.
  Pushing the same transaction again is safe.

## WBIP request interface

Saffron adds one entry to `window.wbip_providers` (WBIP004) and to `window.btc_providers`, the older list some connector libraries read: `{ id: 'saffron', name: 'Saffron', icon, methods }`.
It creates either list if it's missing, and leaves a name alone that another script set to something other than a list.
`icon` is Saffron's 48 px icon as a data URI, `methods` lists the methods below, and `id` is where the provider is on `window`, so a caller reaches `window.saffron.request(method, params)`.

`request` never rejects.
It resolves to a JSON-RPC 2.0 response, `{ jsonrpc: '2.0', id, result }` or `{ jsonrpc: '2.0', id, error: { code, message } }`.
Each WBIP method answers from the method in the **As** column, with the same window and rules, and its code becomes WBIP's:

| Code | WBIP's |
|---|---|
| `4001` | `-32000` |
| `4100` | `-32002` (access denied) |
| `4200` | `-32001` |
| `-32002` (a request already waiting) | `-32603` |

The rest keep their code, `-1005` included, since WBIP has none that says a payment may have gone out.
A method Saffron lacks answers `-32601`.

An address entry is `{ address, publicKey, purpose, addressType, walletType }`: `purpose` is `ordinals` or `payment`, `addressType` the output type (`p2tr`, `p2wpkh` …), `walletType` `software` or `ledger`, and `publicKey` hex, x-only for a Taproot address and 33-byte compressed for others.
A network is `{ bitcoin: { name } }`, and the name is `Mainnet`.

| Method | As | Notes |
|---|---|---|
| `getInfo` | — | `{ version, methods, supports: [] }`, without a connection |
| `wallet_connect` | `requestAccounts` | `{ addresses?, network?, message? }` → `{ id, addresses, walletType, network }`. `addresses` lists purposes (default both). A `network` other than Saffron's answers `4901` before any window. `message` is ignored. `id` is the ordinals address `getAccounts()` returns, so it changes with it |
| `wallet_getAccount` | — | The same account, for a connected site |
| `wallet_disconnect`, `wallet_renouncePermissions` | `disconnect` | `null` |
| `wallet_getNetwork` | `getNetwork` | Without a connection |
| `wallet_changeNetwork` | `switchNetwork` | `{ name }` → `null`. A network Saffron doesn't run answers `4901` |
| `getAccounts` | `requestAccounts` | `{ purposes }` → address entries. Connects first if needed. Purposes Saffron has no address for, such as `stacks`, are left out |
| `getAddresses` | `requestAccounts` | `{ purposes }` → `{ addresses, network }`, as `getAccounts` |
| `getBalance` | `getBalance` | `{ confirmed, unconfirmed, total }`, SATS as text |
| `signMessage` | `signMessage` | `{ address, message, protocol? }` → `{ signature, messageHash, address, protocol }`. See below |
| `signMultipleMessages` | `multiSignMessage` | A list of `signMessage`'s params, 1 to 20, in one window. Each answer adds its `message` |
| `signPsbt` | `signPsbt` | `{ psbt, signInputs?, broadcast? }` → `{ psbt, txid? }`. See below |
| `sendTransfer` | `sendBitcoin` | `{ recipients: [{ address, amount }] }` with one recipient, `amount` in SATS, else `-32602`. `{ txid }` |
| `ord_sendInscriptions` | `sendInscription` | `{ transfers: [{ address, inscriptionId }] }` with one transfer, else `-32602`. `{ txid }` |

- **`signMessage`.** `address` must be an address of Saffron's network, else `-32602` before any window, and the ordinals address `getAccounts()` returns now, else the window refuses (`-32602`).
  `protocol` is `ECDSA` or `BIP322`.
  Without one, an address BIP322 signs for gets `BIP322` and any other `ECDSA`, so a Ledger wallet, which signs only `ECDSA`, needs `protocol: 'ECDSA'`.
  `messageHash` is hex: BIP322's tagged hash, or the legacy message's double SHA-256.
- **`signPsbt`.** `signInputs` maps an address to its input indexes, which become `toSignInputs`.
  Saffron accepts up to 2,500 addresses (including those with no indexes) and 2,500 total indexes, and answers `-32602` before a window opens if either limit is exceeded.
  Saffron finalizes its inputs only when `broadcast` is `true`.
  Then the window says **Sign and broadcast**. The wallet broadcasts a complete transaction with whole-transaction signatures, subject to its broadcast checks, and returns the `txid`.
  Partial or mixed signature requests can be submitted with `broadcast: false`.
  A broadcast that may have gone out answers `-1005`, as `pushPsbt`'s does.
- **`ord_getInscriptions`** isn't offered: its entries need fields Saffron doesn't read.
  `getInscriptions` lists a wallet's inscriptions.

`addListener(eventName, cb)` and `addListener({ eventName, cb })` both return a function that removes the listener.
`accountChange` (`{ type }`, with no addresses: ask `wallet_getAccount`) follows `accountsChanged`, and `disconnect` (`{ type }`) follows `disconnect`, to the same pages.
`networkChange` takes a listener and never calls it, since Saffron runs one network.
Another name throws.

## Events

`on(event, listener)` adds a listener, `removeListener(event, listener)` takes it off, and both return the provider.

- `accountsChanged(string[])`: the site's account changed.
  Switching wallets sends `[address]` to the new wallet's sites and `[]` to sites only the old one had.
  When the new address needs a history check, Saffron first sends `[]` to clear the previous address, then announces the verified account.
  A page that reloads and subscribes again during the check receives the verified account in its new document.
  If verification fails, a successful sync during or after the check can complete the notification.
  A change of primary protected address, whether selected in Receive or caused by a sync changing the recovery window, sends `[address]` to the wallet's sites.
- `disconnect`: the site was disconnected, from the site or from Settings, after `accountsChanged([])`.
- `networkChanged` and `chainChanged` take a listener, as sites expect, and never fire: Saffron runs one network.

Each event goes only to the origins connected to the wallet concerned.
A page hears events once it has called a method or added a listener.
Saffron remembers the tab's document, not a connection, so its service worker can stop meanwhile; an event goes to that document only while it is still on the same site.

## Errors

Saffron uses EIP-1193 style errors: `{ code, message }`.
When Saffron refuses a recipient because of a local address book entry, its window shows the reason and offers **Reject**, with the option to pause the site.
Dismissing the window returns the standard `4001` rejection even to a trusted portal.

| Code | Meaning |
|---|---|
| 4001 | The user rejected or closed the approval window, or the site is paused: an approval window's **Reject** menu can pause a site for a minute, and until then every method that opens a window answers `4001` at once. A site that isn't a trusted portal also gets it when the Connect window or a portal method's window refuses, or the method fails once approved ([portal-api.md](portal-api.md)) |
| 4100 | Unauthorized: the site isn't connected, or the page is on an ord server Saffron reads; to a trusted portal, also that the wallet can't connect yet |
| 4200 | Unsupported: Saffron can't do this with the connected wallet |
| 4901 | Unsupported network: the request names another network than mainnet |
| -32002 | This site already has a request waiting for the user, or Saffron is still reading for its last one (a window closed while its view loaded). The view of the Connect window, or of a portal method's, reads what Saffron holds, so a site that isn't a trusted portal never hears the second for one: asking again opens its window |
| -32601 | Method not found |
| -32602 | Invalid parameters |
| -32603 | Internal error |
| -1001 | Too little spendable bitcoin for a send |
| -1002 | Asset at risk: an inscription on one of the wallet's coins would be burned as fee or split across outputs |
| -1003 | Saffron couldn't read the chain, or indexer data a send, a PSBT review or a broadcast needs is stale or unavailable, or the node refused a broadcast in words Saffron doesn't know. The message is always the same and gives no reason |
| -1004 | Saffron is locked. Reads answer it rather than opening a window, and so does a send, PSBT or broadcast when Saffron locked while it read the chain |
| -1005 | A broadcast may have gone out and Esplora doesn't show the transaction yet. A send, a push or a `signPsbt` with `broadcast` answers it, never `4001`. Pushing the same transaction again is safe; building the payment again may pay twice, so check first ([developers.md](developers.md#handle-errors)) |
