# Saffron roadmap

Each phase ships something usable and has its own exit criteria.
The design is in [architecture.md](architecture.md), and the dApp API is in [provider-api.md](provider-api.md).

## Phase 0: Foundations

- MIT `LICENSE`.
  All wallet code is written from scratch; other wallets are studied for ideas only.
- Pinned manifest key, so the extension ID is stable from the first build.
  Passkey unlock depends on it.
- Design system: saffron-orange palette, Instrument Sans, icon set and core components (buttons, inputs, sheets, address and amount displays) as Tailwind v4 theme tokens and Preact components.
  Both apps draw them as flat layers a tone apart ([engineering.md](engineering.md), Design), the extension in Mulberry (Porcelain in light mode) or Graphite, which its Settings can pick, and the portal in a warm palette of its own with a gold accent.
- pnpm monorepo containing `apps/extension` (WXT + Preact + Tailwind v4) and the packages `core` and `chain`.
  `vault` arrives with Phase 1 and `provider` with Phase 2, so no empty packages sit around.
- TypeScript strict mode; Biome configured for no semicolons and 2-space indentation; Vitest; Playwright; CI.
- `infra/regtest`: docker compose with bitcoind, electrs (Esplora API) and ord, plus seed scripts that mine blocks, fund addresses and inscribe test content.
- `core` primitives checked against the BIP32, BIP84, BIP86 and BIP341 test vectors.
- Mainnet servers: ord.net's public Esplora (`mempool.ord.net`) and ord (`node.ord.net`), which already run the inscription and sat indexes, so Saffron runs no nodes of its own.

**Done when:** CI is green, and running `pnpm dev` loads an empty extension that can reach the regtest stack.

## Phase 1: Core wallet (MVP)

- Vault: create a password, Argon2id key derivation, DEK in session storage, lock and unlock, auto-lock alarm.
- Biometric and passkey unlock: enroll Touch ID, Windows Hello or a passkey through WebAuthn PRF.
  Each enrollment wraps the same DEK.
  A vault can use a password, passkeys, or both.
  Passkey-only vaults require a PRF check at enrollment and a confirmed seed backup, and Saffron prompts for a second credential.
  Enrollments can be listed and removed in Settings, except the last unlock method.
- Multiple wallets: create or import a seed (with an optional BIP39 passphrase), import a private key (WIF or hex) as a single-address wallet.
  Switch, rename and remove wallets.
- Addresses: ordinals addresses on the Taproot account's receive chain, the first the wallet's primary until the user makes another the primary, and a rotating payment address.
  Gap-limit scanning of each chain, and at most 20 unused addresses handed out on a lane past its last used one.
  Receive's **Protected** tab adds a protected address, steps between them, makes one the primary and removes an added one nothing has paid; connected sites get the primary as their account, and Home's Inscriptions tab lists what it holds, or every address's with **All addresses** in Settings.
  Home’s header menu copies the protected address and the current Bitcoin address.
- Sync: the Esplora and ord clients, a classification pass, and screens that sync when they open and every 10 or 30 seconds while open, drawing the last snapshot first.
  No background refresh: nothing calls the servers while no one is looking.
  A sync that can't reach Esplora or ord, or gets data that doesn't make sense, fails and shows its error with a way to try again.
- UTXO protection: everything at the ordinals address is protected by default, and indexer-based defaults apply in single-address wallets.
  Also the `isSpendable` gate, the sat-flow simulator, and wrong-lane detection with one-tap Lock and Move actions.
- Coin control: a UTXO list, lock and unlock on any UTXO, and manual input selection in Send (picking a protected or pending UTXO needs confirmation).
- Send BTC (coin selection, RBF, fee picker).
  Send inscription.
  Receive screen for both lanes.
- Inscription gallery rendered in the sandbox page, inscription detail view, activity list.
- Settings: endpoints, auto-lock timeout, and whether the toolbar icon opens the popup or the side panel.
- Side panel mode: the same wallet UI in Chrome's side panel, kept open while browsing.

**Done when:** these regtest end-to-end tests pass:

- Receive → send BTC, with a fresh change address.
- Receive an inscription, then transfer it.
- Automatic coin selection never picks an ordinals-address UTXO, including plain SATS, or a UTXO the user locked.
- An inscription sent to a payment address shows up and can be locked in one tap.
- With ord stopped, Home, Send and Receive show the error, and recover once ord is back.
- Restoring an existing seed shows its inscriptions.
- The popup meets the performance budget.
- The heap-snapshot secret scan passes.

### Status

Working end to end on regtest (Playwright drives the built extension against bitcoind, Esplora and ord):

- Create a wallet of 12 or 24 words with a confirmed seed backup, or import a recovery phrase (with optional BIP39 passphrase) or a private key as a single-address wallet.
  Several wallets, switch, rename and remove.
  A seed's recovery phrase can be shown again after the password or a passkey.
- Password vault (Argon2id, calibrated), passkey or Touch ID unlock through WebAuthn PRF, passkey-only vaults, add or remove unlock methods (never the last), auto-lock, lock on screen lock, reset.
- Protected (ordinals) addresses, the first static and more added, listed, made the primary and removed on a page behind Receive, rotating payment addresses, gap-limit scanning of each, and a restore from the seed that finds funds and inscriptions, at an added protected address too.
  Home’s header copies the protected address and the current Bitcoin address.
  Receive's **Bitcoin** tab lists every payment address given out or used on a page behind it, with what each holds now.
- Sync from Esplora + ord into a session snapshot the popup paints first (about 15–45 ms to the balance).
- Protection: ordinals address protected, indexer-based defaults for single-address wallets, user locks, sat-flow check before signing, and pending spends recorded after each broadcast.
  Only confirmed coins ord has indexed are spent, unless the user picks a pending one by hand and confirms it, and coins without inscriptions go first.
- Fail fast: when Esplora or ord is down, ord lacks its inscription index, Esplora refuses an address's coin list, or the wallet outgrows session storage, the sync fails and Home, Send and Receive show why, with **Try again**.
  On mainnet, so does an Esplora whose tip is more than 6 hours behind the clock; regtest is exempt, so that is tested in the unit tests only.
  A coin carrying thousands of inscriptions keeps the wallet syncing and sending, with 20 inscriptions listed per coin.
- Send BTC (largest-first coin selection with dust-aware change, RBF, fee picker with regtest fallback), send inscription (postage kept, fees from payment coins), receive screen with QR codes for both lanes (**Bitcoin**, and **Protected** for the ordinals address).
- Inscription gallery (Home's Inscriptions tab, offered only while the wallet holds an inscription) and detail view rendered in the manifest sandbox page (images, text and code drawn from the bytes, an SVG drawn once and one that draws too long marked; PDFs, fonts and 3D models named by their content type; ord's preview, which runs the inscription's code, framed inside it for the rest in the detail view only), activity list, coin list with lock toggles, settings.

  Activity lists the newest 50 transactions and **Load more** reads the older ones, 50 at a time, back to the wallet's first.
  The coin list's **Protected** tab lists the primary protected address's coins, or every protected address's with **All addresses** in Settings.
- Coin control: compact coin rows with the inscriptions ord reports and the user's own labels; manual input selection in Send, its coins listed available first and protected apart in the Coins tab's four orders, where a protected or pending coin is picked only after a sheet says what it holds or may hold; the one-tap **Lock coin** and **Move to protected address** actions for an inscription on a payment address; plain BTC on the ordinals address marked **Plain bitcoin**, moved by picking it in Send; and the Coins tab listing payment coins first and the ordinals address's apart, sorted newest, oldest, largest or smallest.
- Side panel mode: Home's ⋯ menu opens the wallet in Chrome's side panel, and Settings can make the toolbar icon open the side panel instead of the popup.
- **Address book** in Settings keeps external contacts encrypted by network, and **Choose contact** fills the matching lane in Send.
- Send keeps the recipient, amount or inscription, and fee together, with a separate page for bitcoin coin selection.
  Editing the bitcoin amount clears **Max**, and Review shows the inputs and any change alongside the fee and total.
  Home shows the balance on a card, the total over a cell for each of its parts, its tabs in a switch under the card, and its lists on the page itself.
  Back shows Home as it was left: scrolled to the same place, with the lists it showed whole and the inscriptions it had drawn, and so does **Done** after a send, the inscriptions near what it shows framed again.
- Custom Esplora and ord endpoints in Settings, checked before they're saved, with Chrome asked for access to just those hosts.
- From the [research notes](research/rabby.md): local recipient checks in Review (lookalikes, own addresses by lane, past recipients) with a check tied to the reviewed send, Send drafts that survive the popup closing, plain-language broadcast refusals, a pause for sites that keep asking, refusing stored state from a newer version or with a bad shape, emphasized address ends, cached totals in the Wallets list, Cmd/Ctrl+L to lock, a grey toolbar icon while locked, approval windows at the top right, and a copied recovery phrase cleared from the clipboard.
- Security and outage checks, end to end: with ord cut off, Home, Send and Receive show the error and recover on **Try again**.
  A heap-snapshot scan finds no recovery phrase, private key or password in the popup or service worker after they've been used.
  An HTML inscription runs only once opened in the detail view, in an opaque origin, with storage, the frames around it and fetches to outside hosts blocked; WebRTC isn't, so it can reveal the user's IP address.
  Every test fails if the extension contacts a host outside the configured endpoints.

Still open in this phase:

- Checking whether the OS passkey prompt closes the popup on Windows.
  On macOS it doesn't: the owner checked passkey unlock there by hand.
  The tests use the virtual authenticator only.

## Phase 2: Miniscript wallets and collaborative signing

Any valid miniscript, with templates as shortcuts.
Miniscript wallets are subwallets of a seed in Saffron, and a portal lets cosigners set up a wallet and sign PSBTs together with the wallet of their choice: Saffron, a Ledger, or any other that supports miniscript.
Each milestone ships with its tests and docs in its own commit.

1. **Engine.** `packages/miniscript`: rust-miniscript compiled to WASM with cargo and the wasm-bindgen CLI (use `opt-level = "s"` rather than `"z"`, which miscompiles under WASM).
   Wallet checks, compiling for `tr` and `wsh`, BIP388 wallet policies, address derivation, spend paths and their weights, PSBT update and finalize.
2. **Spend conditions on the coin.** Coins and addresses carry how they are spent, a `spend` field holding the key, its script type and its derivation path, through core and the extension, with no change in behavior.
3. **Subwallets: import and receive.** The script member of `spend` (output type, wallet, chain and index), addresses derived in batches by the engine, import a descriptor, export the backup, receive, balances.
4. **Spending alone.** Fees from each input's weight rather than its script type, Send's **Spend with** picker, and a review that shows the path and its timelock.
5. **Relay and portal setup.** `apps/relay`, the portal's setup flow, templates (k-of-n, decaying multisig, timelocked recovery, inheritance) and custom policy, miniscript or descriptor text.
   The provider subset the portal needs: `getMiniscriptKey` and `addMiniscriptWallet`, each approved on its own in the approval window (connected sites wait for Phase 3).
6. **Portal transactions.** Proposals, Saffron's `signMiniscriptTransaction` with its own review, PSBT files in and out, combining only verified signatures, finalize and broadcast.
7. **Ledger.** Key export over WebHID, BIP388 registration and signing.
8. **The rest of "any miniscript".** Time-based locks, hash-preimage spends, Refresh (a send to self that restarts relative timelocks) and BSMS (BIP129) setup files.

**Done when:** on regtest:

- A 2-of-3 `wsh` wallet and a 2-of-3 `tr` wallet are set up in the portal from two browser profiles, and both profiles show the same address 0.
- Both are spent from the two profiles, one of them with signatures passed as a PSBT file.
- A `tr` wallet with a recovery leaf locked by `older(N)` is refused before N blocks are mined and spent along the recovery path after.
- An inscription held in a miniscript vault is transferred safely.
- Descriptors and addresses match Bitcoin Core's `getdescriptorinfo` and `deriveaddresses`.
- A Ledger (Speculos in tests) signs a miniscript spend.

### Status

- Milestone 1, the engine, is built: wallet checks, compiling, BIP388, derivation, spend paths priced for their dearest signers, PSBT update and finalize.
  `cargo test` finalizes a spend of each kind, Vitest signs engine PSBTs with `@scure/btc-signer`, and `pnpm test:core` agrees with Bitcoin Core 32 on regtest.
- Milestone 2 is built: every coin and address carries its `spend` (key, script type, derivation path), and signing derives keys from the coins themselves rather than a separate list of paths.
- Milestone 3 is built: a seed's **Add miniscript wallet** button offers its next BIP87 key, a pasted descriptor or backup file adds a subwallet under the seed from a review of its keys, paths and addresses, Receive shows no address until the backup is downloaded and confirmed saved, and coins sync with their script spend and protection.
  An end-to-end test checks the addresses against Bitcoin Core's `deriveaddresses` and receives to them.
- Milestone 4 is built, and miniscript wallets are in every build: Send's **Spend with** offers the paths the seed completes alone, coins wait for the path's timelocks in `isSpendable`, fees come from the path's weight, and the engine fills, then finalizes, what the seed signs.
  An end-to-end test on regtest spends a vault by its key path, sends an inscription out of it, and spends a leaf locked by `older(10)` only once the coin has 10 confirmations.
- Milestone 5 is built: the relay (a Worker with one Durable Object per wallet, sealed events, a claim token), the portal's setup with the four templates and custom text, keys from Saffron or pasted, and `window.saffron` with `getMiniscriptKey` and `addMiniscriptWallet` through the approval window.
  The shared UI tokens and components moved to `packages/ui`.
  An end-to-end test runs the relay and the portal locally: two Saffron profiles set up a 2-of-3 `tr` with a pasted third key, both portals show the same addresses, and both Saffrons show the same address 0.
- Milestone 6 is built: wallet events for proposals, signatures and cancels; each member reads the wallet and checks every proposal and signature itself (`planFromTransaction` in core, `collectSignatures` in the engine); proposing, replacing at a higher fee, signing with Saffron or with a PSBT file, and broadcasting from any member.
  Saffron's `signMiniscriptTransaction` rebuilds the transaction from its own reads and returns the approved signatures.
  End-to-end tests spend a 2-of-3 `tr` with two Saffrons, after the proposing member's Saffron refuses a proposal that spends the ordinals address, and a 2-of-3 `wsh` with Saffron and a PSBT signed elsewhere.
- After milestone 8: **Replace** also bumps the fee of a proposal already in the mempool.
  The portal and Saffron read the coins it spends from their funding transactions, since Esplora no longer lists them, and every replacement pays at least 1 sat/vB of its own size more, as nodes require.
  ord is asked only about confirmed coins.
  An end-to-end test on regtest bumps a broadcast 2-of-3 `tr` send that two Saffrons sign again.
- After milestone 8: **Open a backup file** sets a wallet up again when the relay no longer has it, the wallet's page says to keep its link, the portal keeps an idle wallet's connection open with a ping the relay answers, and a failed chain read names the server it asked.
- After milestone 8: setup is one text, a policy, miniscript or descriptor the engine tells apart, with a template dropdown that fills it and a live preview of the keys and a list of who can spend and when; one member can run a miniscript wallet alone and pass PSBT files; the extension's Send lists paths that need cosigners with a link to the wallet in the portal (now portal.saffron.money as the built-in default in release builds, or a self-hosted portal the wallet was shared at, below), and each miniscript wallet has a details screen with its script, keys, backup and that link, opened from Home and Wallets; a wallet that isn't at a portal yet opens there from Saffron, which sets it up from the backup Saffron hands over and gives its invite link back; the portal's wallet page has sections (now each on its own page, below), beside a sidebar of the account's wallets; backups carry key names; ord and Esplora reads go in bulk, so Esplora must be mempool's electrs; both apps have compact controls, inline Save, confirm sheets for removals and shorter copy; coin rows open in a sheet and show a square for what each coin holds, colors each mean one thing (violet for ordinals), and transaction IDs and coins link to mempool.space.
- Milestone 7 is built: Ledger keys, registration with the address 0 check, and signing in the portal over WebHID, with the change output marked in the PSBT so the device recognizes it.
  `pnpm test:ledger` drives Ledger's Bitcoin Test app 2.5.0 in Speculos through key export and a `wsh` and a `tr` 2-of-3, each registered, checked at address 0 and signed, with a software cosigner completing a transaction the engine finalizes; it passes (it needs Docker, and builds the app once).
  architecture.md lists the check on a device before a release.
- Milestone 8 is built, in four parts.
  Time-based locks are built: the engine takes `older` counting 512-second units and `after` with a date, Saffron and the portal read the tip's median time past and each coin's lock start (BIP68) and gate coins on them, and both word them in days or as a UTC date.
  A spend along a time lock is tested in the unit tests only: moving median time past on the shared regtest node would need mock time and blocks from the future, which would break mining for everyone.
  Hash-preimage spends are built: the engine decides which paths can be finalized and checks each secret against its lock, Saffron's Send asks for the secrets of a hash path, and in the portal the member who broadcasts types them, so they never reach the relay.
  Refresh is built: each coin of a wallet with a refresh path says when another path can move it, Home warns 30 days ahead, or a tenth of the lock when that is sooner, and offers a send of everything back to the wallet's next change address (or points to the portal when the seed can't do it alone), and the portal warns the same way and proposes the same send.
  BSMS is built: the portal downloads a wallet's BIP129 descriptor record and takes a key from a signed BIP129 key record.
  End-to-end tests on regtest fill a slot from a signed key record and check the downloaded record.
  Animated `ur:crypto-psbt` QR codes were built too, then removed: Saffron leaves air-gapped signers out.

- Built: portal accounts.
  **Sign out other sessions** on the sign-in page ends the same account's other sessions at the relay.
  Signing in with Saffron (a key it makes for the portal alone), a Ledger or any wallet's signed message; 30-day sessions at the relay; joining a wallet needs one, and each event carries its author's per-wallet name; the account's list of miniscript wallets, sealed and kept by the relay for a Saffron account, in the browser for an address account; Saffron's `signInToPortal` (which names the seed's miniscript wallets, listed on the start page with **Share in portal** for those not set up there yet), `setUpMiniscriptWallet` and `proveMiniscriptKey`; the start page with each wallet's balance and what waits on the account; members proven by a wallet key with Saffron or a Ledger (both Ledger signatures checked on Speculos), with proposals and signatures counted only from members and a cancel only from its proposal's author; key names: a key nobody named shows its letter (Key A), a member names keys after setup or renames any, Saffron takes them with the invite link and renames its own; proving a key from a wallet that signs only PSBTs with a proof PSBT that spends nothing.
- Built: wallet pages.
  Each miniscript wallet has its own address in the portal, `/wallets/<wallet ID>`, with Overview, Proposals, Receive and Vault (its keys, policy and backup) each on a page of its own; a new proposal and each proposal have pages too, and the secret leaves the address bar once an invite link opens.
- Built: wallets kept for good.
  The relay keeps every wallet with a message and deletes only one nobody posted in, after a day; the account's list keeps a copy of each wallet, and a wallet the relay no longer has is set up again under the same secret from that copy.
- Built: one Worker anyone can run.
  The relay's Worker serves the portal too, the portal talks to the relay at its own origin, and `pnpm --filter @saffron/relay deploy:worker` puts a portal of one's own on Cloudflare (`docs/self-hosting.md`).
  Planned: a portal's own Esplora and ord, rate limits for a portal open to the internet, and filing the backups already on chain in an index that started fresh.
- Built: Portal & miniscript UX overhaul: clear Extension ("your vault") vs Portal ("shared signing room") mental model; visual policy builder with template cards and interactive signer/threshold/timelock controls; 3-step guided setup (**Keys** → **Verify first addresses** for multi-key wallets, or **First addresses** for single-key wallets → **Save a backup** with prominent **Save to Saffron**); 4-tab portal navigation (**Overview**, **Proposals** with filters, **Receive**, **Vault**); 1-step bundled key share + membership proof in `getMiniscriptKey`; non-primary signers tucked under **Other signer** when Saffron is present; inline backup download & confirmation inside `addMiniscriptWallet` approval; first-class **Create or join vault / multisig** entry in Saffron's **Add wallet** (and seed-scoped **Add miniscript wallet** under each seed) opening the signing portal for creation or joining by invite link; a **Propose** dock action on Home for cosigned-only wallets; selectable cosigned paths in Send with privacy-preserving one-time draft handoff (**Continue in portal**); and portal-managed key names on portal-linked wallets.
  An end-to-end test on regtest (`e2e/portal-draft.spec.ts`) hands a payment from Send to a wallet that isn't at a portal yet, and Max to one that is, and finds the portal's proposal form filled each time with only the handoff in the address, and a coin locked in Saffron left out of what Max sends; a second test hands one to a wallet whose invite link leads to nothing at the relay, and finds the form filled once the wallet is shared again, empty when the wallet is opened again later, replaced by Saffron's reason when Saffron refuses the handoff, and by the wallet's overview when the payment's page is loaded again.
- Built: Saffron with any portal the user trusts.
  Signing in trusts a portal (any https site, and a local one in a development build), which then sees the miniscript wallets that are at that portal or at none yet; Settings → **Portals** lists them, picks the default that opens a wallet that isn't at a portal yet, and removes one; a wallet's details look its backup up at its own portal, and Find backups on chain at the default one.
- Built: back up on chain.
  The portal's **On chain** row inscribes the backup file's text, paid by Saffron and burned to BIP341's unspendable key, with a warning that one member's xpub reads it; the relay indexes it by a tag per key, and Saffron's **Find backups on chain** restores a seed's wallets from it.
  The file stays the backup step.
  A dedicated approval window for the commit, rather than Saffron's Send window, is planned.
- Built: the portal workspace in the **Warm Obsidian** / **Warm Paper** palette with burnished saffron gold, a desktop left wallet rail (`VaultRail`), `⌘K` quick switcher (`CommandPalette`), first-class wallet and signer keyword chips (`VaultMonogram`, `WalletKeyword`, `SignerKeyword`), and trimmed BTC amounts with exact block heights leading approximate times across both the portal and the extension.
  The open wallet's header lists the account's wallets, the ones it can act on first, with a field that finds one by name, and the start page groups them under **Needs attention**, **All wallets** and **Only in Saffron**.
  A wallet's page presents workspace tabs (**Overview**, **Proposals**, **Receive**, **Vault**) over a two-tier balance card, structured spend policy card, and inline-filterable proposals carrying live signer keyword tracks.
  A proposal opens in a right-hand inspector drawer on desktop with a visual flow strip, signer checklist, consensus-first facts card and pinned bottom action bar with the secondary actions behind **⋯**; a new wallet's template reads as sentences, one spend path to a box, with editable signer keyword chips and exact-block wait choices; and setup opens with a 3-step progress summary over **Keys**, **Verify first addresses** (or **First addresses** for single-key wallets) and **Save a backup**.

## Phase 3: Web provider

- The common methods on `window.saffron` (the names and arguments ordinals sites already call on browser wallets) and the bridge built in Phase 2, WBIP004 registration with a WBIP `request` interface, and the `@saffron/provider` package, built for npm (publishing it is the owner's call, outside this plan).
- Permissions per origin and wallet, a connect window, and a list of connected sites that you can revoke, building on the approval window from Phase 2.
- Approval windows: connect, sign message (ECDSA and BIP322-simple), sign PSBT (one or several), broadcast.
- Local PSBT review: which inputs are yours, which inscriptions move (the sat-flow check, run on dApp PSBTs too), sighash policy, fee, labeled outputs.
- A test dApp (`apps/extension/dev/test-dapp.html`) that exercises every method, and Playwright tests that run against it.
- Developer docs in the repository (`docs/developers.md`).
  Adding Saffron to wallet adapters is left to their maintainers: the common methods and the WBIP entry are what they need.

**Done when:** an ord.net-style listing, buy and offer flow works on regtest through `window.saffron`, and every documented method has a conformance test.

### Status

- Built.
  Connections per origin and wallet, for every wallet kind: a Ledger wallet signs a site's sends, PSBTs and legacy messages on the device in the window, and a miniscript wallet gives sites its addresses and sends along a path its seed completes alone, picked in the Send window with its secrets; the Connect window, **Settings → Connected sites**, the methods that read the wallet and its one network, signing messages (legacy `signmessage` and BIP322 simple) in the Sign message window, signing PSBTs (one or several) after the local review in the Sign PSBT window, broadcasting (the Broadcast window for a transaction Saffron didn't complete), `sendBitcoin` and `sendInscription` in the Send window, which shows Send's Review, events, and WBIP004 registration in `window.wbip_providers` and `window.btc_providers` with a WBIP `request(method, params)` on `window.saffron` that answers JSON-RPC and maps each WBIP method onto the common one, as WBIP callers call it.
  The test dApp (`pnpm --filter @saffron/extension dapp`, on `localhost:5175`) calls every built method, the common ones and WBIP's, and runs an ord.net-style marketplace (`dev/marketplace.ts`): `provider.spec.ts` drives the methods, and `marketplace.spec.ts` lists an inscription with `SIGHASH_SINGLE|ANYONECANPAY`, buys it with two 600-sat bump coins and completes an offer between two Saffron profiles on regtest.
  `@saffron/provider` builds for npm as one ESM file and one declaration file with no dependencies, and a test checks the packed package.
  `getWalletInfo()` tells a connected site the wallet's kind and, for a miniscript wallet, its BIP388 template. [developers.md](developers.md) is the guide for dApp developers.
  The marketplace methods (`getMarketAccount`, `signMarketMessages`, `getMarketFundingUtxos`, `getMarketDestinations`, `signMarketPackage`) prove a recovery-phrase wallet's two addresses and sign checked fixed-price listing and purchase packages, tested against the fake chain.
  `provider.spec.ts` drives the proof and finds confirmed funding on regtest, including with the shared stack’s inscription-only index.

## Phase 4: Ledger for standard wallets

- Ledger for standard wallets, as the `ledger` wallet kind (miniscript wallets get Ledger in Phase 2).

**Done when:** a Ledger (Speculos in tests) completes a spend from a standard wallet on regtest.

### Status

- Built.
  **Connect a Ledger** opens a tab where Chrome allows the device, reads its two account keys and adds a wallet that keeps no secret.
  Receive's **Show on Ledger** checks an address on the device.
  Review's **Sign on Ledger** hands the device the reviewed plan with key origins, in one pass per script type, and the service worker finalizes only signatures that verify against its own plan.
  The Ledger code shared with the portal moved to `packages/ledger`.
  `pnpm test:ledger` passes: on top of the portal's suite, it signs standard wallet sends in Speculos, and an end-to-end test connects the Ledger, shows both addresses and sends an inscription and bitcoin on regtest.
  architecture.md lists the check on a device before a release.

## Phase 5: Fee bumps and consolidation

The last feature work before launch.
Saffron's sends already signal RBF.
A bump's fee comes only from coins Send would spend (a child spends one unconfirmed coin besides, returned whole), it never moves an inscription's SATS, and only replaces transactions Saffron built itself: a site's PSBT, such as a purchase of a listing, isn't Saffron's to rebuild.

- **Speed up (RBF), built.** Replaces a pending send of the wallet's with one at a higher fee rate.
  It spends every input of the original, in the same order, and pays every output but the change the same; the extra fee comes from the change, then from plain payment coins added after the original inputs.
  Its change goes to the original's change address when the original paid change, so bumping such a send takes no further change address.
  It pays at least the original's fee plus the relay fee for its own size, as nodes require.
  A miniscript wallet's replacement spends along a path the user picks that is open for every coin.
- **Cancel (RBF), built.** A replacement that pays the wallet back: each coin that may carry inscriptions whole to the ordinals address, the rest to a fresh change address.
- **Speed up a stuck transaction (CPFP), built.** A child that spends the wallet's unconfirmed output of the stuck transaction, so the two pay the chosen rate together.
  Nobody knows an unconfirmed coin's assets yet, so it goes first, back whole, to fresh change when it came to a receive address, and plain coins pay the fee after it; it never merges with other bitcoin.
  The child spends that one unconfirmed coin only, and a parent with unconfirmed parents of its own, or a version 3 parent, is refused.
- **Consolidate, built.** Combines every plain payment coin Send can spend into one at the wallet's next change address, at a fee rate the user picks, as Refresh does for a miniscript wallet.
- **What every bump keeps.** Only confirmed plain bitcoin pays a fee or joins a consolidation: nothing on the ordinals address but CPFP's own output, no coin with inscriptions, nothing the user locked, nothing unconfirmed.
  Each coin that may carry assets keeps every sat where the original put it, or lands whole at the start of one output, never in the fee; Saffron checks this when it builds the plan and again before signing.
- **Activity, built.** A pending send Saffron built offers Speed up, and Cancel when it pays anyone outside the wallet; a pending transaction paying the wallet offers Speed up with a child while its coin is unspent.
  The sheet shows the rate it pays, a child's together with its waiting parent.
  A replaced send that Esplora still lists shows with no bump.
- **Ledger, built.** Ledger wallets sign each on the device, as Review does.

**Done when:** on regtest, a bitcoin send and an inscription send are sped up and cancelled, a stuck inscription transfer to the wallet is sped up by CPFP, and coins are consolidated, with every inscription where it was meant to be; the replacement and child pass the same protection tests as Send.
Built: `e2e/fee-bumps.spec.ts` runs each of these on regtest (an unmined transfer comes from `infra/regtest/scripts/transfer-inscription.sh`).

### Status

- Built.
  Speed up and Cancel for the sends Saffron built, Speed up with a child for pending transactions paying the wallet, and Combine coins, for every wallet kind; a Ledger signs each through Review (`ledger-wallets.test.ts` signs a Speed up with the software device).
  `e2e/fee-bumps.spec.ts` passes on regtest.
  The rest of what Activity could do with pending transactions moved to After launch.

## Phase 6: Collections and floor values

Home's Inscriptions tab groups a wallet's inscriptions by collection, values each group at its floor price and sorts by value.

- **Collections.** The curated list is [TheWizardsOfOrd/ordinals-collections](https://github.com/TheWizardsOfOrd/ordinals-collections), whose collections are each the children of a parent inscription or the items of a gallery inscription.
  ord lists an inscription's parents but can't say which galleries list it, so a collections API of Saffron's own (`apps/api`, a Cloudflare Worker) indexes the galleries and answers which collection an inscription belongs to.
- **Floor values.** The API reads each collection's floor from ord.net's partner API, with a key ord.net issues, and serves them with the list.
  A group is valued at its floor whenever its collection has one: the partner API serves no sales, so no rule asks for a recent one.
- **In the wallet.** On by default on mainnet, with a switch in Settings; off, Saffron asks the API nothing.
  The value is an estimate, shown apart from the balance.

**Done when:** on regtest, a wallet holding a child of a listed parent shows it under its collection with its value, with the switch off Saffron contacts no collections API, and with the API down Send still works and the tab says why collections are missing.

### Status

- Built: the ord client reads each inscription's parents; the protocol the wallet and the API speak, with its checks and client, is in `packages/chain/src/collections.ts`; and the API (`apps/api`) answers it, from the curated list, ord's galleries and ord.net's floors, with a local one for regtest ([architecture.md](architecture.md), **Collections and floor values** in section 7).
- Built too: the service worker asks the API about the active wallet's inscriptions when a page requests it, values each group, and keeps the answer with the snapshot, across syncs, locks and browser restarts.
- Built too: Home's Inscriptions tab shows a row for each collection with its value, the total as **Estimated floor value**, an order by value, name or count, and the inscriptions in no collection under them; a row opens the collection's screen; a read that failed shows a card over the plain grid; and Settings has the switch.
- Built too: `e2e/collections.spec.ts` passes on regtest against the local API and its fakes (a child comes from `infra/regtest/scripts/inscribe-child.sh`): the children of a listed parent show under their collection with their value, with the switch off Saffron asks no collections API, and with the API down a send goes out, the tab says why collections are missing, and **Try again** reads them.
- Planned: the hosted API that mainnet builds will ask.
  It waits for the Worker's first deploy, with its partner key as `MARKET_API_KEY`.
  Until a build names one, mainnet asks none and shows no switch.

## Before public launch

A checklist of what a build carries only until launch.

- **A release build trusts the hosted portal alone as Saffron's own.**
  Built: a release build opens portal.saffron.money and takes it alone as Saffron's own, and the local portal at `http://127.0.0.1:5174` or `http://localhost:5174` is the own portal of the dev server's build and the tests' builds only (`ownPortalUrl` / `isOwnPortal` in `apps/extension/src/config/portal.ts`).

## After launch

Not needed for launch; each gets its own plan when it starts.

- **Ordinals power features.** Inscribing via commit and reveal, including batches and parent/child inscriptions.
  Postage management and batch inscription transfers.
  BIP329 label import and export, with locks as `spendable: false`.
  Rare-sat awareness, using the sat index `node.ord.net` already has.
- **More on pending transactions.** A send and its replacements shown as one item, of which only one can confirm; a stuck alert when a send has waited several blocks below the next block's fee rate; and a sync as soon as a pending send confirms (ideas from the [research notes](research/rabby.md)).
- **Restores past the gap.** **Scan more addresses** lets recovery-phrase wallets scan higher indexes or recheck an earlier batch for a delayed payment, up to 20 addresses per path at a time.
  Planned: an automatic deeper restore option when importing a recovery phrase.
- **Recipients in Send.** Send's first step offering the addresses the wallet paid before, from the past recipients Review's check already reads, once it is settled how a lookalike among them is kept from being offered.
- **Silent payments.** Sending to `sp1…` addresses, computed locally, and receiving through a BlindBit-style tweak server, so the scan key stays on the client.
- **Reminders outside the app.** A calendar file or a notification before a miniscript wallet's coins open.
- **Mobile app.** An iOS and Android app built on the same `packages/*` (`core`, `chain`, `vault`, `miniscript`, `provider` contracts).
  This is why those packages never import browser APIs.
  Their crypto is the pure-JavaScript `@noble` and `@scure` libraries, WebCrypto, `hash-wasm` and the WASM engine, and they keep no storage of their own, so the app needs WebCrypto and WebAssembly on its platform.
  Same wallets and vault format as the extension; biometric unlock through the OS keystore.
  Choose the mobile stack when this starts.

## Ongoing work

- saffron.money: the homepage and the docs site (the guides in `docs/`, published by VitePress under `/docs`) are built in `apps/site` and deploy as one Worker (`pnpm --filter @saffron/site deploy:worker`).
  Planned: the Chrome Web Store link behind **Add to Chrome**, and the repository made public, which the homepage's **Source** link and the docs' links into the repository need.
- Saffron's own portal at portal.saffron.money: `pnpm --filter @saffron/relay deploy:saffron` deploys it, and a release build opens it.
- Release pipeline: reproducible builds.
  Chrome Web Store at launch.
  Firefox (MV3) comes after launch.
  WXT builds both, but passkey PRF support and side-panel behavior differ in Firefox and need their own testing.
- External security audit before mainnet-wide marketing, and again after Phase 2.

## Not planned

- Watch-only wallets.
- Runes.
  Saffron doesn't show, protect or recognise them, and spends a coin that carries them as plain bitcoin (architecture.md, section 8).
- Air-gapped signers: no QR codes or offline PSBT files in the extension, and no PSBT QR codes in the portal.
  The portal's PSBT files are for another wallet that signs PSBTs.
- Signet and testnet4.
  Saffron runs mainnet alone, and regtest stays for the tests' builds only (architecture.md, section 14).

## Unresolved questions

None open.

Settled for Phase 2: the portal lives at portal.saffron.money; only seeds parent miniscript subwallets; time-based locks and hash-preimage spends come in milestone 8; the portal and relay go on Cloudflare, built and tested locally, deployed by the owner; the end-to-end tests don't sign with Bitcoin Core; only the recovery guide's test does, in wallets of its own that it unloads but leaves on the shared regtest node.
