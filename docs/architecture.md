# Saffron architecture

Saffron is a browser-extension Bitcoin wallet (saffron.money) with first-class ordinals support.
It differs from typical ordinals wallets in five ways:

| | Typical ordinals wallet | Saffron |
|---|---|---|
| Ordinals address | One address, or a static Taproot address | Taproot addresses apart from payments, the first one static and more added on request, which Receive calls Protected: never spent by default, for inscriptions and rare sats |
| Payment address | Static and reused, with change sent back to the same address | A fresh address every time, including for change, with gap-limit scanning |
| Wallets | One seed, several accounts | Several independent wallets (seeds, single-address private keys and Ledgers; miniscript subwallets of a seed) |
| Multisig | None, or a fixed template such as `wsh(sortedmulti(2,…))` | Any valid miniscript, a choice of spend path, and a portal where cosigners set up wallets and sign PSBTs together with Saffron, a Ledger or any other miniscript wallet |
| Chain data | The vendor's own API | Standard ord + Esplora APIs; Settings can point Saffron at your own nodes |

Silent payments (planned after launch, [roadmap.md](roadmap.md)) and BRC-20 balances are out of scope for launch.
BRC-20 inscriptions follow the same protection rules as every other UTXO (section 8).
Runes aren't supported: Saffron doesn't show, protect or recognise them (section 8).

Saffron is MIT licensed.

## 1. Guiding principles

How we build to these principles, where each piece of knowledge lives, and the lessons behind them are in [engineering.md](engineering.md).

1. **Speed first.** The popup draws the snapshot the last sync left in session storage—reading it directly from `chrome.storage.session` once `app.state` answers unlocked—before any chain request, and updates it when the sync after it ends.
   It waits on the chain only when it has nothing to show: a wallet's first sync.
   Heavy code loads only when a flow needs it: the miniscript engine loads in the service worker the first time a miniscript wallet is used, and inscribing will do the same.
   The QR encoder ships with the popup.
2. **Protect the ordinals address.** Every UTXO at the ordinals address is kept out of automatic coin selection, whatever it holds.
   Payment UTXOs are spendable unless the user locks them.
3. **Miniscript wallets are descriptors (Phase 2).** A miniscript wallet is stored as its descriptor and handled by the WASM engine (section 9), which also writes it as a BIP388 wallet policy.
   Seed and private-key wallets keep deriving their addresses directly in TypeScript.
4. **No vendor lock-in.** Saffron uses only standard APIs (ord JSON, Esplora).
   The one exception is its own collections API (section 7), which only labels and values inscriptions: Saffron works the same without it.
   The defaults are ord.net's public servers, and Settings takes your own (section 7).
5. **Small, audited dependencies.** The `@scure` / `@noble` libraries are pure JavaScript, need no Buffer polyfills, and are audited.
6. **Fail fast.** Saffron doesn't try to handle every obscure scenario.
   When Esplora or ord is down, slow, missing its inscription index or answers data that doesn't make sense, or Esplora has stopped following the chain (section 7), the sync fails and the popup shows the error with a **Try again** button.
   Home, Send and Receive show that error instead of stale or partial data, and a send can't be built until a sync succeeds.
   Safety rules that protect funds and inscriptions stay; fallbacks for unusual server behavior don't.
   The one fallback left is in the builds the tests run (section 14): regtest's Esplora answers without fee estimates, so Send offers fixed rates of 1, 2 and 3 sat/vB there and says that estimates are unavailable.
   On mainnet, missing or malformed estimates are an error.

## 2. Stack

| Concern | Choice | Why |
|---|---|---|
| Extension framework | **WXT** (Vite, Chrome MV3, with Firefox MV3 later) | Fast hot reload, typed entrypoints, MAIN-world content scripts |
| UI | **Preact + @preact/signals + Tailwind v4** | Runtime of about 5 KB gzipped; signals update only the parts of the page that change, without re-rendering the whole tree |
| Typeface | Instrument Sans (SIL OFL), bundled from `@fontsource-variable/instrument-sans`; system monospace for addresses and transaction IDs | A variable weight axis in about 30 KB, served from the extension itself, so no font request leaves the browser |
| Bitcoin primitives | `@scure/btc-signer`, `@scure/bip32`, `@scure/bip39`, `@noble/curves`, `@noble/hashes` | Audited, tree-shakable, Taproot and PSBT support |
| Miniscript | **rust-miniscript 13.2.0 compiled to WASM** in our own crate, `packages/miniscript`: 2.1 MB, 530 KB gzipped | The reference implementation: Taproot policy compiler, a `plan` API that selects spend paths, PSBT satisfaction, CC0 license |
| Password key derivation | Argon2id via `hash-wasm`, tuned to take about 400 ms | Memory-hard and small; `@noble/hashes` Argon2 is too slow at 64 MiB |
| Encryption | WebCrypto AES-256-GCM | Native, so it's the fastest option |
| QR codes | `qr` (zero dependencies) | Small; draws the Receive screen's codes as SVG |
| Tests | Vitest, Playwright against a regtest stack | Unit tests, and end-to-end tests of the real extension |
| Lint and format | Biome | Fast; configured for no semicolons and 2-space indentation |
| Monorepo | pnpm workspaces | |
| Ledger | `@ledgerhq/ledger-bitcoin`, Ledger's client for its Bitcoin app, over `@ledgerhq/hw-transport-webhid`, in `packages/ledger`; Speculos in tests | The app's own protocol client. It brings bitcoinjs-lib and needs a Buffer polyfill, so the extension and the portal load it only when someone uses a Ledger |

Why not bitcoinjs-lib or `@bitcoinerlab` elsewhere: they would bundle a second Bitcoin library.

## 3. Repository layout

```
saffron/
  apps/
    extension/                 WXT app, all UI and browser glue
      src/entrypoints/
        background.ts          service worker: operation router, auto-lock and clipboard alarms, screen-lock listener
        popup/                 main wallet UI, onboarding included
        sidepanel/             the same wallet UI in Chrome's side panel
        design/                design-system gallery, left out of a release build (section 12)
        approve/               window where the user reviews a site's request
        ledger/                the wallet UI in a tab, where a Ledger connects (Chrome asks which device a page may use only in a tab) and a new wallet is made (the toolbar popup closes when the user switches apps)
        inscription.sandbox/   manifest sandbox page (opaque origin, its own CSP) where inscriptions render
        offscreen/             page that blanks the clipboard after a copied recovery phrase
        provider.content.ts    MAIN world, installs window.saffron
        bridge.content.ts      ISOLATED world, carries each page call to the service worker on a port
      src/background/
        router.ts              checks the sender and the operation, then dispatches it
        handlers.ts            maps each operation to a service
        handlers/              chain health handler
        provider/              site requests: origin check, connections, one approval per site, approval window, events to sites
        services/              session (vault), wallets, sync, address scan and history, receive, send, coin control, snapshot (balances, coins, activity)
        state/                 wallet records, address indexes, locks and kept snapshots, encrypted under the DEK
        storage/               extension storage helpers and bigint JSON codec
      src/messaging/           typed operation registry and client
      src/shared/              what the service worker and the pages share: storage keys, sync age, wallet types
      src/config/              networks, CSP, the pages the provider runs in, the portal
      src/provider/            page side of the provider: window.saffron and the bridge
      src/sandbox/             what the popup hands the inscription sandbox page, and how the page draws it
      src/ui/                  pages, components, signal stores (view only, no business logic)
      dev/                     test dApp on localhost:5175 that calls every common and WBIP method and runs a marketplace (pnpm --filter @saffron/extension dapp)
    portal/                    static web app where cosigners set up miniscript wallets and spend from them together
      src/engine/              the miniscript engine in a Web Worker, with a time limit
      src/account/             sign-in, the session, the account's list of miniscript wallets
      src/events/              wallet keys, encrypted events and their fold, relay connection
      src/setup/               setup text, templates, key slots, building the wallet
      src/signers/             what the portal asks of a cosigner's wallet: Saffron, a Ledger, or files
      src/spend/               reading the wallet, proposals and their status, broadcasting
      src/ledger/              a Ledger in the portal: key export, registration, address 0, signing
      src/onchain/             backing a wallet up on chain, and finishing one paid for while the page was closed
      src/format/              status and timing wording
      src/ui/                  pages and components
    relay/                     Cloudflare Worker, one Durable Object per wallet's sealed events, one per portal account and one per backup lookup tag
    api/                       Cloudflare Worker that answers the curated collections with their floors and sales, and the collection an inscription belongs to, from one Durable Object per network
    site/                      saffron.money as one Worker of files: the homepage in home/ with its script in src/, and the VitePress config that publishes the guides in docs/ under /docs
  packages/
    core/                      pure TS domain, no browser APIs
      keys/                    seeds, BIP32 paths, private keys (WIF or hex)
      accounts/                standard wallets: ordinals and payment addresses from account xpubs
      addresses/               address encoding and parsing, the four single-address types
      scan/                    gap-limit scanner
      utxos/                   protection rules, spend gate
      transactions/            coin selection, builders, sat-flow simulator, PSBTs, signing
      messages/                signed messages: legacy (Core's signmessage, P2PKH header) and BIP322 simple (Taproot key path, P2WPKH), signing and verification
      inscriptions/            ord envelopes, and a backup inscribed and burned: its commit, its reveal, reading one back
    chain/                     Esplora and ord clients, the protocols and clients of the backup index and the collections API, endpoint health check, built-in endpoints per network
    vault/                     record formats, KDF, encryption, passkey envelopes
    miniscript/                rust-miniscript as WASM (rust/) and its TS facade: analyze, compile, derive, PSBT update and finalize, BIP138 backup file
    ledger/                    Ledger's Bitcoin app over WebHID, for the extension and the portal: opening the device, the app check, a standard wallet's keys, addresses and signing, errors in plain words
    provider/                  public types and error codes of window.saffron, WBIP's included, built for npm with tsdown (not published)
    tsconfig.provider-build.json  build tsconfig for @saffron/provider declaration bundling
    ui/                        design tokens (Tailwind theme), base components, wording shared by the extension and the portal
  scripts/
    create-manifest-key.ts     one-time generator for the pinned extension manifest key (.keys/, never committed)
  infra/
    regtest/                   docker compose: bitcoind, electrs (Esplora), ord
    node/                      production stack for one network: bitcoind, electrs, ord
    ledger/                    builds Ledger's Bitcoin Test app and runs it in Speculos for the Ledger tests
```

The domain logic (keys, addresses, gap-limit scanning, protection rules, coin selection, transaction building, signing) lives in `packages/*` and never imports browser APIs, which keeps it portable to a future mobile app.
The rest lives in `apps/extension`'s background services: sync, balances, activity and send orchestration.

## 4. Process model and messaging

```
web page ──window.postMessage──▶ bridge.content (ISOLATED) ──Port──▶ service worker
popup / side panel / approval ──runtime.sendMessage──────────────────▶ service worker
service worker ──chrome.storage.session (snapshot, lock)──▶ UI, which applies the new value
service worker ──tabs.sendMessage (tab, document)──▶ bridge.content ──window.postMessage──▶ web page
```

- **Typed operations.** Every message is `{ version, operation, payload, shownWalletId? }`.
  An operation map types each operation's request and response.
  The router accepts only messages from the extension's own pages with its own build's version and a known operation, and a service that needs the wallet unlocked answers with a `locked` error.
  While Saffron is locked, or has no vault yet, the router runs only what a locked screen sends (`lockedOperations` in `apps/extension/src/messaging/operations.ts`): reading the app state, unlocking, **Reset**, making the vault, onboarding's new phrase, its check of an imported one and the clearing of a copied one, the report of a click or key press, a lock, and a No to a site's request from a window that hasn't heard of the lock.
  It answers every other operation with a `locked` error before the operation's service runs, so one that asks for no session, such as a change to Settings, does nothing then either (`recordOperationActivity` in `background/services/session.ts`).
  The version is a hash of the sources and build mode the build came from (`apps/extension/scripts/build-id.ts`), so the same sources and build mode always give the same version.
  An extension rebuilt in place keeps its old service worker until it is reloaded, so a page from the new build gets no answer and shows that the builds differ, rather than misreading the old worker's data.
- **The wallet a page shows.** An operation on the active wallet (sends, coin locks and labels, the marks of SVGs that drew too long, receive addresses, sync, a read of the collections API: `activeWalletOperations`) carries the wallet the page shows.
  If another Saffron window switched wallets meanwhile, the router refuses it with `wallet-changed`, and the page reads the app state again and goes back to Home, so nothing a page shows for one wallet is done to another.
  A page that stays open, such as the side panel or the Ledger tab, also reads the app state again when it's back in focus, so a wallet another page added or switched to shows there (`watchFocus`); after an unlock elsewhere it goes to its start screen, as after one there.
- **Trusted origin.** The service worker takes the caller's origin, tab and frame from `chrome.runtime` sender data.
  It never trusts a value the page supplies.
- **One pending approval per origin.** When a request needs approval, the service worker opens a dedicated window bound to that request ID.
  A second request from the same site while one waits is refused (section 11).
- **Events to sites.** The service worker keeps no port open to a page.
  It records each calling page's tab, document and origin in session storage (`site-documents.ts`, kept through a lock), one document per tab, since the provider runs only in top frames: a tab's new document replaces the one before, and closing the tab drops it (`tabs.onRemoved`, which needs no permission).
  It sends an event to that one document with `tabs.sendMessage`, dropping documents Chrome no longer has.
  The bridge passes an event to its page only when it comes from Saffron itself and names the page's current origin.
  Known low: a page that Back brings back from Chrome's cache, after another page in its tab called Saffron, hears no events until it calls again.
- **Popup or side panel.** The wallet UI also runs in Chrome's side panel (`sidepanel.html`, with the `sidePanel` permission), where it stays open while the user browses.
  **Open in side panel**, in the ⋯ menu of Home's header, opens it for the current window and closes the popup.
  If Chrome can't open it, Home says why.
  Settings' **Toolbar opens** picks what the toolbar icon opens.
  The service worker applies that choice with `action.setPopup` and `sidePanel.setPanelBehavior` on install, on browser startup and whenever the setting changes (`applyToolbarSurface` in `background/services/surface.ts`).
  Chrome keeps it apart from the settings, and a reset leaves the settings saying the popup, so a reset of a Saffron whose toolbar opens the side panel sets it back to the popup first, before it erases anything: one Chrome refuses that erases nothing (`resetVault`).
  A reset while the toolbar opens the popup asks Chrome nothing, so it works in a browser that has no side panel.
- **Home's tabs.** Activity, Coins, and Inscriptions only while the wallet holds an inscription (`offeredHomeTabs`), so a wallet without any shows no inscription UI and no empty tab, before its first sync too.
  Once opened, **Inscriptions** stays on the page, hidden, while **Activity** or **Coins** is selected, so returning shows the tiles it already drew (`KeptInscriptions` in `ui/pages/popup/home/home-screen.tsx`).
  The hidden tab follows the same frame rules as Home behind another screen (section 12, **Rendering inscriptions**) and goes when Home does or the wallet loses its last inscription.
  **Activity** has an amber dot after its name while a transaction of the wallet's is pending (`homeTabWaits`), so that shows from the other tabs too; a screen reader hears "Activity has a pending transaction".
  Home opens on Activity the first time, then on the tab it showed last, kept in the extension pages' `localStorage` like the appearance; when the wallet's snapshot doesn't offer that tab, say Inscriptions after the last inscription left or while a move of the only one waits to confirm, Home shows Activity (`shownHomeTab`) and keeps it as the tab it showed, so an inscription arriving later doesn't pull Home back; a wallet with no snapshot yet changes nothing.
  A snapshot that comes while Home is kept behind another screen (**Screens** below) changes nothing either: Home falls back only once it is in front, by the snapshot it has then, so a sync that found no inscriptions, followed by one that found them, leaves the tab as it was.
- **Activity.** Each row says what the transaction did to the wallet's balance (**Received**, **Sent**, or **Moved** when it stayed the same), when (**Pending**, its block's age, or its confirmations until Esplora gives the block's time) and the amount to the sat, signed.
  Tapping a row opens its sheet: the row's circle and the amount with what the transaction did under it, then one fact per row — **Block**, **Confirmations** and **Time** for a confirmed transaction (each shown once Esplora gives it), or **Status** (**Pending**) for a pending one, followed by **Transaction** with the short ID (a link to mempool.space, see **Explorer links**), a copy icon and an explorer icon.
  For a pending transaction Saffron can bump, the sheet adds its **Fee rate** row, a short note, **Speed up**, and **Cancel send** where it can (section 8, **Speed up and Cancel**).
  The list holds the wallet's newest 50 transactions, and **Load more** under it adds 50 older ones a click, back to the wallet's first (section 7, **Sync**).
- **Appearance.** Saffron is dark unless Settings' **Appearance** picks Light, or System to follow the operating system.
  It draws in **Mulberry** unless Settings' **Palette** picks **Graphite**, greys with no hue of their own, in either mode.
  Both choices live in the extension pages' `localStorage`, not with the other settings: a page reads them before its first paint, so it never flashes the wrong theme or palette while the service worker wakes, and an open popup and side panel switch together.
  The popup, the side panel, the approval window and the Ledger page show them from their first script, before their app's scripts load (`startPage` in `ui/page-start.ts`).
  The root's `color-scheme` selects the extension palette before paint (see **Design** in [engineering.md](engineering.md)).
  The portal defaults to dark (**Warm Obsidian**) and offers a header theme toggle (`ThemeToggle`) to switch to light (**Warm Paper**), stored in its browser `localStorage` (`apps/portal/src/ui/theme.ts`).
- **Screens.** The popup moves between screens on a stack (`ui/stores/navigation.ts`), and each one takes the whole popup, under its title and a back arrow (`Screen` in `ui/components/screen.tsx`).
  Receive, Send, an inscription's send, Refresh, a fee bump's screen, Combine coins, Review and the sent screen are screens like Settings or an inscription's page: none rises over the page it was opened from.
  So nothing of that page stays drawn while a send is in front, and an inscription's preview is gone before the user types a recipient (**Rendering inscriptions**, section 12).
  Home alone stays on the page behind the screens opened from it, hidden (`KeptHome` in `ui/pages/popup/popup-app.tsx`), so Back shows it as it was left: scrolled to the same place, with the lists that **Show all N** had shown whole, and with the inscriptions it had drawn.
  **Done**, once a send is out, shows it so too, the inscriptions near what it shows framed again.
  It is kept in the page's own memory, for as long as it is on the stack and the wallet is the same: none of it goes to popup memory or to storage, a lock takes every screen off the page and Home with them, another wallet's Home starts over, and so does Home in a popup that opens again.
  Home is put on the page the first time it is in front, so a popup that opens again on a send draws no Home behind it.
  Behind another screen Home asks for nothing, neither a sync nor collections nor fee rates, nor the addresses of a copy menu the keyboard left open, and asks again as it comes back in front.
  Behind a send, or whatever a send opens, it holds no sandbox frame (`homePlace` in `ui/stores/navigation.ts`, which a component reads through `useScreenPlace`; **Rendering inscriptions**, section 12).
  A sheet of Home's closes before a row of it opens another screen, so none is left open over that screen.
  Back goes to the screen before.
  A page within a screen has its own Back (`onBack` on `Screen`).
  Receive's **Protected addresses** returns to Receive, and **Choose coins** returns to Send with the previously applied selection.
  Review's cancels the send as **Cancel** does, once, and is gone while the send goes out, as **Cancel** is off then.
  The sent screen has no Back, only **Done**, which goes to Home.
  Home, Receive, Send and the forms like it sync while they are in front, Receive, Send and those forms more often than Home, and Review not at all; Home syncs as the user comes back to it.
  The sent screen syncs once, as it opens (`SentScreen`), so Home most often opens on the send.
  Right after a broadcast one of several servers behind Esplora's name may not list the send yet (**Pending spends** in section 7), and a sync begun before the send may not either, so a sync still under way at **Done** is followed by another (`syncWallet` answers a call with the sync under way), and Home's own sync follows one that has ended.
  Known low: a sync the sent screen made that failed shows its error on Home until the sync Home starts succeeds.
  A screen that asked for a send's Review, or for an inscription's send with its recipient preset, opens it only if it is still the screen in front once that is ready (`navigateFrom`), so a screen left meanwhile stays left.
  A lock or an SVG mark that failed is said above whichever screen is in front.
  What belongs to one row, or asks one question, still rises over the page in a sheet (`Sheet`): a coin's details, an activity row's, and a confirmation.
- **Popup memory.** The popup closes as soon as the user clicks a page, say to copy an address, and whenever Chrome shows a permission prompt.
  While a send is under way (Send, inscription send, Refresh, a fee bump's screen, Combine coins or Review on the stack), it keeps its screen stack and the Send forms' fields (recipient, amount, Max, fee choice, spend path and the coins picked by hand, never a hash lock's secret) in `chrome.storage.session`, and opens on them again for the same wallet and network; a fee bump's screen and Combine coins open again with the fee choice and spend path reset.
  Closing the popup in **Choose coins** reopens the picker with its edits, kept separately from the selection already applied to Send.
  It does the same for Settings while its Servers fields differ from the servers in use.
  Otherwise it opens on Home.
  A draft lasts while its screen is on the stack, so leaving Send or Settings, sending or saving drops it, on every page (`watchDrafts`).
  The service worker drops the memory itself when a send goes out, since the popup may have closed meanwhile and must not reopen on a review that was already broadcast.
  A stack with an onboarding screen isn't kept, since those hold a new recovery phrase in memory only.
  Chrome closes the toolbar popup as soon as it loses focus, so a phrase made there would be gone the moment the user switched apps to save it, and **Create a new wallet** on reopening would make another with no word of it.
  So from the toolbar popup **Create a new wallet** opens `ledger.html#create` in a tab, which stays open, and the phrase, its check and the password are all done there (`closesOnBlur` in `ui/stores/surface.ts`, `openTab` in `ui/stores/tab-page.ts`); the side panel, and the popup's page opened in a tab, make it in place.
  The tab takes that from its address once, as it loads, and is the wallet's own page from then on (`takeTabTask`, which leaves `ledger.html#wallet`): a reload, or Chrome opening the tab again, would otherwise put a second phrase in place of one already saved.
  It starts on the new phrase that once (`startOnNewWallet` in `ui/stores/start-screen.ts`); a lock since leaves it at Home, and loading while Saffron is locked starts nothing.
  The check of the phrase says when a word typed can no longer become this phrase's, so a copy of another phrase isn't left with **Continue** off and no reason.
  A lock clears it all.
- **MV3 service-worker lifecycle.** Listeners are registered synchronously at startup.
  While Saffron is unlocked, a `chrome.alarms` sweep checks once a minute whether the wallet should lock, and also locks if the device was asleep.
  The sweep can come up to a minute after the deadline, or later when the device wakes, so the router checks the deadline before every operation too (`recordOperationActivity` in `background/services/session.ts`, its `beforeOperation`), as the provider's port does before a page's request (`lockIfIdle`, in `run` in `provider-port.ts`), and locks first for one that comes past it (section 5, Unlocked state).
  Unlocking starts the alarm and locking clears it, so a locked Saffron doesn't wake its service worker every minute; Chrome drops session storage, and with it the unlock, whenever it may drop alarms.

## 5. Keys, vault and multiple wallets

### Data model

```
Vault (password and/or passkeys)
 ├─ Wallet secrets   one per wallet: mnemonic (+ optional BIP39 passphrase), or private key; none
 │                   for a Ledger wallet
 └─ Wallet state     records (name and kind, plus master key fingerprint and account xpubs for a
                     seed, the public key and address type for a private key, or the device's
                     fingerprint, network and two account xpubs for a Ledger), and each network's
                     address indexes, locks, coin labels, connected sites, the sends Saffron
                     built and the SVGs that drew too long
```

Saffron refuses a recovery phrase it already has, and a private key it already has at the same address type, naming the wallet it is (`addMnemonicWallet` and `addPrivateKeyWallet` in `background/services/wallets.ts`); what it refuses of a Ledger is under Ledger wallets, below.
Known low: two imports of the same one under way together, as from two windows, a Ledger's included, can both pass that check, and it is added twice, as two wallets that show the same coins.

Miniscript wallets (Phase 2): a miniscript wallet is a subwallet of a seed wallet.
Its record holds the parent wallet, the network, the descriptor as the engine writes it (with its checksum), each key's name when a setup, backup or the portal gave them (Cold, Alice; empty for a key nobody named), which key positions belong to the seed, the wallet's invite link when a portal handed it over, the block height it was created at (0 for one added from its descriptor, which doesn't say), and when its backup file was last offered and when the user confirmed saving it.
Wallets added before key names and invite links lack those fields and read as unnamed keys at no portal.
An invite link only another build would keep, such as one at the local portal in a release build, reads as none too, and the next write saves the wallet without it (`withBuildInviteLink` in `background/state/stored-state.ts`, by `isInviteLink`).
So a wallet that a release build set up at the local portal, before it opened the hosted one, is at no portal: its details offer **Share in portal**, which hands it to the default portal, and a portal the user signs in to sees it (section 9, Details; section 11, Portals).
What the wallet had at that portal stays there, its proposals, signatures and member proofs: Saffron keeps no link to them, and the portal that sets the wallet up next does so at a link of its own.
A name an older backup or record kept for a key nobody named, `Key @N`, reads as no name (`keptKeyName`).
Only seeds can be parents: a private-key wallet is one fixed key, and a BIP388 key must be an extended key ending in `/<0;1>/*`.
It adds no secrets: its local keys come from the parent seed at BIP87 `m/87'/c'/n'`, with a per-seed account counter that only grows.
A seed that backs subwallets can't be removed until they are.

### Wallet kinds

| Kind | Ordinals | Payment |
|---|---|---|
| `mnemonic` (seed of 12 or 24 words) | `tr(K/86'/c'/0'/0/*)`, of which Receive shows the first until the user adds or chooses another | `wpkh(K/84'/c'/0'/<0;1>/*)`, rotating |
| `private-key` (WIF or hex, a single-address wallet) | One address for everything | The same address; change returns to it |
| `miniscript` (Phase 2) | Receive index 0, its only one | Rotating from receive index 1; change from change index 0 |
| `ledger` (Phase 4) | Same as `mnemonic`, from the device's account keys, on one network | Same as `mnemonic`; every send is signed on the device |

- The coin type `c` is `0'` on mainnet and `1'` on regtest.
- `m/86'/0'/0'/0/0` is the address ordinals wallets commonly use for ordinals, so importing a seed from one shows the inscriptions it already holds.
  Some wallets use the addresses after it on that chain as further Taproot accounts, and a sync finds what they hold too, as far as its scan reaches (section 6).
  Saffron doesn't scan the other payment layouts such wallets use (`m/49'`, `m/44'` variants): bitcoin a seed holds only there doesn't show.
- New seeds are 12 words unless the user picks 24 while the phrase is still hidden.
  Import takes any valid BIP39 phrase.
- A `private-key` wallet is one key and one address.
  At import, Saffron checks the key's P2TR, P2WPKH, P2SH-P2WPKH and P2PKH addresses for history and preselects the one in use (P2TR if none has history).
  The user can change that choice.
  The address keeps its single type afterwards, and inscriptions and BTC share it.

### Ledger wallets (Phase 4)

A Ledger wallet is a standard wallet whose keys stay on the device.
Its record holds the device's master fingerprint, the network of the Bitcoin app the keys came from, and the two account keys a seed wallet keeps, and no secret.
It can't parent miniscript subwallets: in the extension only seeds do, and the portal uses a Ledger directly.

- **Connecting.** **Connect a Ledger**, on Welcome and Add wallet, opens `ledger.html` in a tab: Chrome shows its device picker only to a tab, not to the toolbar popup.
  The tab runs the popup's screens but neither restores nor writes popup memory, and it shares the one pending send with the popup.
  The same page makes a new wallet for the toolbar popup (section 4).
  A tab opened to connect one opens on Connect a Ledger, and a lock, an unlock or a reset brings it back there (`resetToStart`); Add wallet's **Connect a Ledger** in the tab goes there too rather than opening another tab.
  Closing the picker without a pick says no Ledger was picked, and a device Chrome can't open, because Ledger Live or another page holds it, says to close them (on Linux, also to install Ledger's udev rules).
  The device is chosen while the large Ledger libraries load, since Chrome shows its picker only soon after a click.
  After the picker, `standardAccountKeys` in `packages/ledger` reads the fingerprint and the keys at `m/86'/c'/0'` and `m/84'/c'/0'`, which the app exports without a prompt, and the first wallet then sets the vault's password.
  Each action checks the device runs the network's app (**Bitcoin** on mainnet, **Bitcoin Test** on regtest) at 2.5.0 or later, the first that shows the total of the inputs it doesn't sign.
  The device writes test-network keys as tpub; `addLedgerWallet` keeps them in xpub form, as seed wallets do, and the service worker hands them back in the device's form (`ledger-keys.ts`), so the popup bundles no key library.
  It refuses the same Ledger twice, a seed already added as a phrase, and keys from another network than the build's, and `addMnemonicWallet` refuses a phrase whose seed is already a Ledger wallet.
  Chrome then lets every Saffron page open that device: the popup and the side panel reach it without a picker (`withLedger` with `'allowed'`), and load the device code only then, and say to connect it again from Add wallet when Chrome no longer lists it.
  Connecting the same Ledger again allows it again and says it's already in Saffron.
- **Another network.** The Bitcoin app runs one network, and so does a build (section 14): a Ledger wallet whose keys are for another network than the build's shows no addresses and says its keys are for another network (`otherNetworkMessage`), as a miniscript wallet does.
- **Receive.** **Show on Ledger** asks the device for the address at the same index, a protected address's on its own chain, from the app's default policy for the lane (`tr(@0/**)` for the ordinals address, `wpkh(@0/**)` for payment addresses) with the account key Saffron holds; the device checks that key is its own.
  The address it returns must pay the script of Saffron's address, else Saffron says not to use it: `showsSameScript` compares the two witness programs and each address's prefix (the app writes regtest addresses with testnet's `tb`).
- **Signing.** A send is planned and reviewed as for a seed wallet.
  **Sign on Ledger** asks the service worker for the reviewed plan's PSBT with key origins (`withKeyOrigins` in core: each input's fingerprint and path, and the change output's after checking it pays the change key, so the device finds its inputs and doesn't show the change; under its Taproot policy the app doesn't know the payment key, so the ordinals pass, and a send of ordinals coins picked by hand to the wallet's own payment address, list the wallet's payment outputs as a stranger's, which Review says) and the lanes it spends, the ordinals address's first.
  The app signs one policy a pass, so an inscription send takes two passes, and each warns about external inputs: the other lane's coins, which Review says.
  The page returns signatures only.
  The service worker puts them into the plan it reviewed, never into a PSBT from the page (`finalizeWithSignatures` in core): one per input, by the input's own key (on a Taproot key path, the tweaked output key), and each must verify against the plan's own sighash, SIGHASH_ALL for ECDSA and SIGHASH_DEFAULT for Schnorr.
  A send expires 10 minutes after review, which covers both passes.
- **Sites** (Phase 3).
  The Send, Sign PSBT and Sign message windows of a Ledger wallet's site get what the device signs with the view (`ledger-signing.ts`): a send's plan as Review's, each reviewed PSBT from `sitePsbtForDevice` in core (key origins on the inputs Saffron signs, every other key origin off, inputs' and outputs' alike, so the device signs only those inputs and shows every output; it refuses an input without its coin, and the service worker adds each SegWit v0 coin's funding transaction, which the device checks the amount with), or the ordinals address's path for legacy messages.
  **Sign on Ledger** in the window signs on the device (`signPsbtsOnLedger`, `signMessagesOnLedger`, putting off auto-lock each pass) and approving hands over the signatures.
  The service worker checks them against what it showed: `signSitePsbtWithSignatures` puts each into the transaction it prepared, needing one for each input it signs and none for any other, each by the coin's key with the sighash Saffron chose (`addCheckedSignature`), and each message signature must verify with the ordinals key, with a compressed key's header (`hasCompressedKeyHeader`).
  BIP322 messages answer `4200` in the window: the Bitcoin app signs only legacy messages.
  A listing (`SIGHASH_SINGLE|ANYONECANPAY`) needs **Sighash types** turned on in the app's settings, else the app answers `0x6982`, so the window says so, once however many listings it holds.
- **Tests.** Unit tests put a software device's signatures through the service worker and refuse a send without signatures or with one that doesn't verify; core's tests refuse signatures over another transaction, from another key, or with another sighash.
  `pnpm test:ledger` runs Ledger's Bitcoin Test app in Speculos: the keys match those the seed derives, both addresses show, a payment signs in one pass and an inscription send in two, a site's PSBT signs only the inputs Saffron marked, and a legacy message verifies.
  `provider-ledger.test.ts` drives a Ledger wallet's site requests with a software device: connecting, the refused network switch and BIP322, messages, PSBTs, a listing and a send.
  An end-to-end test (`ledger.spec.ts`) gives Chrome a WebHID device that hands each APDU to Speculos, connects the Ledger in a tab, shows both addresses, and on regtest sends an inscription and then bitcoin with change.
- **Checking on a device.** Before a release: on a Ledger with a test seed, open **Bitcoin Test** and load the tests' regtest build (`build:e2e`, section 14); connect the Ledger, **Show on Ledger** for both addresses; fund the payment address and send with change, checking the device shows the recipient and fee but not the change; then send an inscription and check both passes.
- **Known lows.** One account per device (account 0).
  A pass that takes longer on the device than the auto-lock time locks Saffron; the send is dropped and nothing is broadcast.
  A Ledger tab left in view beside the popup syncs on its own timer too.
  A page that comes back into focus just as another window switches wallets goes to Home, so a Ledger connect under way there stops without a message; just as another window unlocks, it goes to its start screen, and a first Ledger connect under way in the tab finishes without the name typed.
  A Ledger record is a new kind in the same state version, as miniscript records were, so a build from before Phase 4 calls such a vault damaged rather than newer; it still rewrites nothing.
  Saffron doesn't check the depth or parent of the keys the device sent; the app does, for its default policies, each time it shows an address or signs, so keys that aren't its own fail there.
  A Ledger with a passphrase is another seed and adds as another wallet.
  A device that runs another app or is locked while signing shows its error and the send stays on Review.
  Putting the device's signatures into the plan hashes the whole transaction again for each input, as a seed wallet's own signing does, so a send of hundreds of coins takes a few seconds more after the device.

### Encryption

1. The password goes through Argon2id (64 MiB, tuned to take about 400 ms, parameters stored and bounds-checked) to produce a key-encryption key (KEK).
2. The KEK wraps a random vault data-encryption key (DEK) with AES-GCM.
   The additional authenticated data binds the vault ID and format version.
3. Each wallet secret, and the wallet state, is encrypted separately under the DEK.

All of this is stored in `chrome.storage.local`.
Opening the wallet state checks its shape and refuses one a newer Saffron saved (a higher `version`), so an older build never rewrites data it doesn't understand.
Version 3 adds an encrypted address book for each network.
Versions 1 and 2 open with an empty book, and version 1's `portalLink` becomes `inviteLink` on the next write (`parseWalletState` in `background/state/stored-state.ts`).
It also reads an invite link only another build would keep as none (Data model, above).
A damaged state or wallet secret is refused with an error too.
Account states saved before a field existed still read, with that field empty.
When opening an older wallet, Saffron carries forward the receive addresses reserved for listing payouts and drops the old listing and cosigning records on its next wallet-state write.

### Biometric and passkey unlock (from Phase 1)

- The user can enroll one or more WebAuthn credentials alongside the password:
  - a platform authenticator, which is biometric unlock (Touch ID, Windows Hello),
  - a passkey (synced, or on a security key).
- Each credential has its own envelope:
  1. The WebAuthn PRF extension (user verification required) returns a secret.
  2. HKDF-SHA256 turns that secret into a key that wraps the **same** DEK.
  3. The additional authenticated data binds the vault ID and credential ID.
     The PRF salt is bound through the HKDF salt, and the extension origin implicitly, because PRF output is scoped to the relying party.
- PRF output only unlocks the vault.
  It never derives signing keys.
- **Showing a seed's phrase again.** Being unlocked isn't enough to see a seed wallet's words: the screen asks for the password or a passkey again, and asks for a passkey by itself as the unlock screen does.
  The service worker opens the vault's envelope with what was given and checks the unlock methods again before reading the sealed secret (`withConfirmedIdentity` in `background/services/session.ts`, called by `recoveryPhrase`).
  The key that envelope opens must be the one the session holds, else it is refused (`otherKeyMessage`): whoever can write the stored record could add an envelope that opens with a password or passkey of their own, around a key of their own, and Saffron would stay unlocked beside it.
  It returns the words and whether the wallet has a BIP39 passphrase, never the passphrase; the screen says restoring needs it.
  The words stay in that screen's memory only, which popup memory doesn't keep.
  A private-key, Ledger or miniscript wallet has no phrase to show.
- Unlocking this way skips Argon2id, so it is faster than the password.
- A page that opens locked (the popup, the side panel or an approval window) asks for a passkey by itself, once, when the vault has one and the page has focus.
  `UnlockScreen` asks as it mounts if the page already has focus.
  Chrome can give the toolbar popup focus after it mounts, so the screen waits for the first focus event in that case and stops waiting if it closes.
  Dismissing it leaves the buttons and the password field as they were, with no error.
  A lock while a page stays open, such as the side panel's **Lock now** or the auto-lock, waits for a click instead.

### Choosing unlock methods

- When creating a vault, the user picks a password or a passkey.
  Settings can set or change a password, add passkeys, and remove any method but the last.
  Each change asks for the password or a passkey again, and the service worker checks it against the record it changes (`changeUnlockMethods` in `background/services/session.ts`).
  The check guards what Saffron's own screens can ask for, not the data key: session storage holds that key for every Saffron page while it is unlocked, so someone who can run code in one, with its developer tools say, needs no proof.
  Otherwise someone at an unlocked Saffron could set a password or add a passkey of their own, which shows the phrase and unlocks Saffron from then on.
  A removal takes a method that stays, a passkey to remove the password and the password or another passkey to remove a passkey, so what is left is known to work.
  Adding a passkey checks the password or passkey before the authenticator makes the new one (`vault.confirmIdentity`), so a wrong password leaves no passkey behind.
  Setting or changing a password wraps the same data key under a fresh Argon2id envelope (`setPassword` in `packages/vault`), wiping the session key copy afterwards and refusing to write if Saffron locked while Argon2id ran.
  An unlock, a change of unlock methods or a request to see a recovery phrase fails if another change to the unlock methods landed while Saffron was checking or wrapping the key.
  The worker does that work outside the session queue so a lock can interrupt it, then checks the vault record in the same turn as it starts the session, writes the change or reads the phrase (`inCurrentVault`).
  Each change wipes its copy of the session key whether it succeeds or fails.
  Known low: every other read that needs the session decodes a copy too, which nothing wipes (`requireSession`), so those wipes clear a change's own copies and not the service worker's memory of the key, which session storage holds anyway while Saffron is unlocked.
  Each passkey is named from what WebAuthn reports about the authenticator (**Touch ID**, **Windows Hello**, **This device**, **Security key**, **Phone or tablet**, or **Passkey**; `enrolledPasskeyLabel` in `ui/passkeys/labels.ts`) and listed under **Unlock methods** with its kind and enrollment date (`describePasskey`), while older placeholder labels (`Saffron wallet` and dated `Passkey` names) display as the OS's passkey wording instead.
  When only one method is set, Settings marks it **Active** instead of offering **Remove**, and when no passkey is enrolled yet, lists the passkey option as **Not set**.
- **Passkey-only vaults** have no password envelope.
  To keep them from being lost, Saffron enforces these rules:
  1. **PRF is checked before anything is saved.** At enrollment, Saffron creates the credential, then runs one assertion with PRF and confirms a secret actually comes back.
     An authenticator without PRF can't be the only unlock method.
  2. **The seed backup comes first.** Saffron won't finish creating a passkey-only vault until the user has confirmed the seed backup.
  3. **Miniscript wallets need an export.** A miniscript wallet can't be rebuilt from a seed alone, so every miniscript wallet shows no address until its backup file (the descriptor with the cosigners' xpubs, encrypted) is downloaded and confirmed saved, whatever the unlock methods.
  4. **A second credential is strongly suggested.** A platform authenticator (Touch ID, Windows Hello) stays on one device and browser profile.
     While one passkey is the only unlock method, Settings warns and asks the user to add another, such as a synced passkey or a security key.
- If every credential is lost, the vault can't be decrypted.
  The user resets Saffron and restores from the seed and the backup file.
- The relying party is the `chrome-extension://<id>` origin, so the extension ID must never change.
  The manifest key is pinned from the first build.
- The OS prompt can take focus and close the popup.
  If it does, the ceremony is to run in a small dedicated unlock window instead (planned; not built yet, and it needs checking on Windows; on macOS the prompt doesn't close the popup).

### Unlocked state

- While the wallet is unlocked, the DEK is the only secret in `chrome.storage.session`, besides the hash-lock secrets of a send under review (section 9), and no content script reads either storage area (section 12, **Page boundary**).
  It also holds the last reads of the most recently checked wallet's addresses (section 7, **Address history**).
  That history cache stays in memory and session storage.
  Locking removes everything there except the kept snapshots (section 13), the Wallets list's totals and the site documents (section 4): the popup's memory, paused sites and the addresses' last reads go with it.
  Starting a lock stops new reads of the key, and the lock listeners run even if Chrome refuses to clear session storage.
  If removal fails, Saffron reports the error and tries to overwrite the key with `null` so a restarted worker stays locked.
  If both writes fail, the running worker still refuses the key until a fresh unlock, but a restarted worker can find the old key.
  A send under review whose plan was still being stored when Saffron locked is removed again, secrets and all, and fails as locked, as a read of the wallet state or of a wallet's key that a lock crosses does (`watchForLock`).
  Wallet imports check for a lock before writing a secret or adding a record, so an import started before a reset never adds a wallet to a new vault.
  A secret write already under way finishes before the lock (`saveWalletSecret` in `background/state/state-store.ts`).
  A change to the unlock methods under way when Saffron locks either finishes before the lock or fails as locked, so a reset never gets the vault written back behind it.
  Known low: a signature made with a key read before a lock can still be returned after it.
  Known low: a wallet's key and its record are two writes, so one that fails leaves a sealed key with no wallet beside it, after an import or a removal.
- Each signing operation decrypts one key, signs, and wipes it from memory.
  No seed stays in the service worker's memory between calls.
  Key bytes read for anything else are wiped once used, whether that worked or failed: the master key a public key or a key expression is derived through (`extendedPublicKeyAt` and `keyExpressionAt` in `packages/core/src/keys`), a private key being imported (`addPrivateKeyWallet` in `background/services/wallets.ts`), and a passkey's PRF answer, both in the popup after WebAuthn returns it (`ui/passkeys/webauthn.ts`) and in the worker after it uses its decoded copy (`withPrfBytes` in `background/services/session.ts`).
  The text a page sent them in is a string, which nothing can wipe.
- Auto-lock: the idle timeout is configurable and resets with user activity: wallet actions, clicks or key presses in the popup (sent at most every 30 seconds, those inside an interval when it ends, so the deadline never comes sooner after the last of them than it is set to; `reportActivity`), and the start of each Ledger signing pass (sent at once).
  Background reads such as syncs, fee estimates, health checks, Send working out what **Max** sends, Send and Send inscription reading ahead of Review, Receive re-reading its address after each sync and a wallet's details read again when their screen is back in sight don't count (`passiveOperations` in `apps/extension/src/messaging/operations.ts`), nor does a page saving the mark of an SVG that drew too long (section 12), but asking for a new address does.
  Activity only puts off a deadline still ahead: an operation that comes after it, a background read or a page's request included, finds Saffron locked, so it fails as locked or answers as a locked Saffron does, and the popup shows its unlock screen as it does after the sweep.
  A session is never without the time of its last activity, which unlocking keeps before the key (serialized with locking through a single session queue); a session that is ever found without that timestamp is still treated as past its deadline, and no operation records activity while Saffron is locked (`sessionClock`).
  Known low: the deadline goes by the computer's clock, as a review's ten minutes, a tip's age and a handoff's five minutes do, so a clock set back puts each off by as much; the screen locking still locks Saffron.
  Settings' **Auto-lock** offers 1, 5, 15, 30 and 60 minutes, 4 hours, and **Never** (`autoLockChoices` in `shared/auto-lock.ts`), 15 minutes until one is picked.
  **Never** sets no deadline, so Saffron stays unlocked until **Lock now**, a locked screen or Chrome closing; a session that lost the time of its last activity still locks.
  A stored time that is neither a number nor **Never** is past its deadline, so it locks too (`sessionClock`).
  The wallet also locks when `chrome.idle` reports the screen is locked.
  When it locks, an open popup drops any half-entered wallet import and returns to the unlock screen.
  Cmd+L or Ctrl+L locks from any screen of the popup or side panel.
  Home's **Lock**, Settings' **Lock now** and that shortcut close the toolbar's popup once Saffron locked (`lockNow` in `ui/session/lock.ts`); the side panel, and the popup's page in a tab, stay open at the unlock screen.
  If locking fails, the popup says why above the screen and keeps what was entered.
  If Chrome clears the key but refuses to remove session data, the popup stays on **Unlock** and shows the cleanup error.
  A new recovery phrase or an imported secret also goes from memory once Back leaves the onboarding screens (`watchWalletDraft`).
- While Saffron is locked, its toolbar icon is grey and faded and its title says so.
  The icon ships with the extension, drawn from the normal one ahead of time (`public/icon-locked`, by `apps/extension/scripts/render-icons.ts`), and the service worker switches to it when a session starts or locks, and when the service worker starts (`showLockState`).
  Session storage keeps the state last shown (`shownLockState`), and Chrome forgets the icon it was given only when it forgets session storage, so a service worker that starts again finds the state shown and loads no icon ahead of answering the page that woke it.
  It doesn't watch storage for it, since Chrome would hand every write, sealed snapshots included, to that listener.

### Switching wallets

There is one active wallet.
A page showing one wallet can't act on another (section 4).
A site connects to one wallet (section 11), so switching wallets emits `accountsChanged` only to the sites connected where Saffron is now, and `accountsChanged([])` to those it left.
A switch is announced once it is made, before the popup's new state is read, so a read that fails leaves no site untold (`wallet.select` in `background/handlers.ts`).
Making another protected address the primary (section 6) emits it to the wallet's sites, with the address.

**Wallets** groups wallets under **Recovery phrases**, **Private keys** and **Ledger**, showing only sections that have wallets.
Each recovery phrase and Ledger wallet shows its 8-character lowercase master key fingerprint (`masterFingerprint` in core, matching the `[fingerprint/87'/0'/n']` prefix on miniscript keys; records saved before it was stored fill it in once unlocked via `ensureSeedFingerprints` in `background/services/wallets.ts`).
Each recovery phrase lists its miniscript wallets and its own **Add miniscript wallet** action.
A private-key wallet shows its address shortened (`shortenAddress` in `ui/format/address.ts`), with the full address on hover.

Each wallet's row shows the total from its last sync, which for a wallet not yet read in this browser session is the kept snapshot's, from an earlier one (section 13).
The active row updates whenever a new wallet snapshot arrives, including when a manual address scan finishes while **Wallets** is open.
Sync writes it to a small record in session storage, since the snapshots are kept only while they fit together (section 13); removing a wallet drops its total, and a lock keeps them, as it keeps the snapshots.
After a browser restart, unlocking fills them from the sealed snapshots.
A wallet with neither shows none.
A row's ⋯ opens a menu beside it: a miniscript wallet's **Details** (section 9, Details), **Rename** edits the name in the row (Enter or leaving the field saves, Escape keeps the old one), a seed's **Show recovery phrase** opens its words (see **Showing a seed's phrase again** above), and **Remove wallet** asks first; a seed's stays unavailable until its miniscript wallets are removed.
A miniscript wallet whose backup isn't saved yet shows **Back up** in its row, which opens its details.

## 6. Addresses

- **Ordinals lane.** P2TR addresses, of which the wallet uses one, its primary: the first, until the user makes another the primary.
  A seed's or a Ledger's ordinals lane is its Taproot account's receive chain, `m/86'/c'/0'/0/*`: every address on it is an ordinals address (`ordinalsAddress` in core), and a sync reads each used one (**Scanning** below), so a coin at a later one shows as protected and a restore from the seed finds it.
  Such a wallet lists the first address, every one a sync found used and those the user added (`ordinalsIndexes` in `background/services/ordinals-addresses.ts`, which holds every rule of this list).
  Receive's **Protected** tab shows one of them, the primary until another is picked, and only hands it over: what manages the list is a page behind it.
  Its place among them, under the address, says which one shows (**Address 2 of 3**), with the mark **Primary** when the list holds more than one and that one is the primary, and opens **Protected addresses** (`ProtectedAddressesScreen`).
  That page is Receive's own, not a screen on the stack, so its Back returns to Receive.
  A failed sync closes it, since Receive shows the error in its place.
  It says once what the primary is for (**The primary is shared with connected sites.**, `primaryNote`), then lists every address as a row: its place, the address shortened (`shortenAddress`), the mark **Primary** on the primary, and what it holds, from the snapshot's coins (`describeAddressHoldings` in `ui/format/address-holdings.ts`): how many inscriptions, how many coins when they hold none, or **Empty**.
  The row of the address Receive shows is raised, and the page opens with the keyboard's focus on it, which scrolls a long list to it.
  A press on a row shows that address on Receive, and only shows it: the pick is the popup's own, asks the service worker nothing and changes nothing a site sees, and Receive opens on the primary again.
  The mark before a row's ⋯ copies that row's address without leaving the page (`CopyIconButton`, named by the row's place, as **Copy address 2**), and asks the service worker nothing either.
  What changes the wallet is in a row's ⋯ menu, **Make primary** (`wallet.chooseOrdinalsAddress`) and **Remove**, and in the page's footer, **New address**.
  An option that can't be picked says why under its name: **Already the primary**, **The first address stays**, or **Already used**.
  **New address** adds the lowest index the list lacks and shows it on Receive; the primary stays as it was.
  Like Bitcoin receive addresses, new protected addresses stay within the 20-address window a seed restore can reach from confirmed history.
  Previously listed addresses outside that window remain visible for their history. While the user's chosen primary is outside the window, Saffron uses the first protected address.
  The page makes one change at a time: a press while an add, a **Make primary** or a **Remove** is on its way does nothing, and **New address** is marked `aria-disabled` until it has answered.
  The primary is the wallet's (`chosenOrdinalsAddress`): Receive opens on it, Home's header copies it, **Move to protected address** fills it in, Cancel returns coins to it (section 8), Home's Inscriptions tab lists what it holds (**Home's inscriptions** below), and sites get it as their account and hear when it changes (section 11).
  **Show on Ledger** has the device show the address on screen, the primary or not, at its own index.
  **Remove** takes an address the user added off the list while nothing has paid it, and removing the primary makes the one listed before it the primary.
  It asks nothing first, since **New address** brings the address back and a sync reads it either way, so a payment to a removed address lists it again.
  **Remove** takes its row and that row's menu with it, so focus moves to the row before; had Receive shown the removed address, it shows the one listed before it.
  **Make primary** leaves focus on the row's ⋯.
  A row and **New address** leave the page, so focus moves to the address Receive shows, and Back returns it to what opened the page.
  The first address, and any a sync found used, can't be removed.
  The list and the primary are kept per wallet and network in the encrypted wallet state (`addedOrdinalsIndexes`, and `chosenOrdinalsIndex` for the primary); a restore from the seed starts with the first address as the primary, with every used one listed.
  Every address on the lane is protected alike, whichever is the primary, and other wallets that know one static address show only what the first holds.
  A miniscript wallet has one ordinals address, since the receive index after it is its first payment address (section 9), and a single-address wallet has its one address (`ordinalsChain` in `WalletAddresses`); neither has that opener or the page behind it.
  Receive offers the lane as **Protected**, beside **Bitcoin**, and says in one line what it is for: inscriptions and rare sats.
  Every coin there is protected (section 8), so none is spent by default, which the tab's name says.
  A miniscript wallet's says instead that Saffron never spends it by default but other wallets might, since a cosigner's or the user's own other software doesn't keep it apart.
  The popup and its windows call it the protected address; a single-address wallet, which has none, calls its one address its own (**Your address** in a PSBT window, this wallet's address on Review and Cancel), and a cosigned input's refusal, which the portal shares, says the protected (ordinals) address; sites, the portal and these docs call it the ordinals address.
  The change of an inscription send goes to payment change (section 8).
- **Home's inscriptions.** Home's Inscriptions tab lists the inscriptions on the primary ordinals address, and those on payment addresses, which wait to be moved (**Wrong-lane detection** below).
  It leaves out the ones on the wallet's other ordinals addresses and says under the list how many those are (**2 more on your other protected addresses. Settings can list them too.**, `elsewhereMessage`); when that leaves the list empty, it says **Nothing on your primary protected address.** above that line.
  Settings → **Inscriptions** → **Show from** picks **Primary address**, the default, or **All addresses**, which lists every one (`Settings.inscriptionAddresses`, set by `settings.setInscriptionAddresses`; one choice for every wallet).
  The rule is `listInscriptions` in `ui/format/listed-inscriptions.ts`: it drops the inscriptions of each coin whose role is `ordinals` and whose address isn't the primary's (`coinsElsewhere` in `ui/format/coins-elsewhere.ts`), and counts what it dropped from those coins' own counts, so a coin holding more than it lists is counted whole.
  The popup gets the primary's address with the app state (`AppState.primaryOrdinalsAddress`, from `primaryOfSeveral`), not from Receive's answer, so the tab draws from the first snapshot.
  It is null for a wallet with one ordinals address, which lists everything, and for one whose keys are another network's (`chainAddresses`), which shows no addresses at all (section 5).
  A collection's row and screen, and the estimated value, count the inscriptions the tab lists (section 7, **Collections and floor values**).
  The Coins tab follows the same choice: **Protected** lists the coins on the primary ordinals address, counts those alone, and says under the list how many coins the other ordinals addresses hold, in the same words, with **Nothing on your primary protected address.** above them when the primary holds none.
  **All addresses** lists every ordinals address's coins there too, and a wallet with one ordinals address lists all of its coins either way.
  Both lists are only views: Home still offers the Inscriptions tab while the wallet holds an inscription anywhere, every ordinals address stays protected, the **Protected** balance and Send's coin list count every coin, and a site's `getInscriptions` covers the whole wallet (section 11).
- **Payment lane, receive side.**
  - Receive keeps the current issued address while it is fresh and past all payout reservations.
    New addresses follow the used receive addresses a regular seed restore can reach and respect addresses the wallet has already issued or reserved.
    Finding isolated history in a manual scan keeps that history visible and leaves fresh receive addresses within the recovery window.
    Before broadcasting a transaction or returning signatures, Saffron reserves the unused local Bitcoin receive addresses the transaction or signatures pay.
    A marketplace listing reserves its payout even if the buyer broadcasts later.
    An unanswered broadcast leaves its reservations in place.
    Send, Broadcast and site signing reviews recognize wallet addresses from the current account reservations, including addresses added since the last chain sync.
    A marketplace package's payouts and change may be reserved past the window a seed restore scans (`marketReceiveWindow` in `background/provider/market-account.ts`), so a wallet lists more than 20 inscriptions at once.
    An isolated payment found in recovery leaves lower unused addresses available for a marketplace quote.
    If payouts reserve addresses through **Address 35**, Receive opens on **Address 36** with its QR code and **Copy address**.
    The installed wallet tracks payments at those addresses.
    A seed restore can miss them until confirmed payments extend its scan to them, or the user scans further manually with **Scan more addresses** (**Scanning** below).
    An automatic deeper restore is planned.
    It reads the used indexes earlier syncs found, kept in the encrypted wallet state, and asks the chain nothing, so the address shows at once.
    Only a wallet that has never finished a sync shows that it is syncing instead, since its first addresses may already be used.
    A payment since the last sync can leave the shown address used; the sync Receive starts when it opens finds that, and Receive moves on to the next address.
    After a failed sync it shows the error instead of an address.
  - Receive asks for its address again after each successful sync, which may have found the shown one used.
  - Receive and the header menu read the current addresses each time they open.
    A new payout reservation or a change in the payment index or the protected address window tells open pages to refresh through `sessionKeys.shownPaymentAddress`.
  - **New address**, beside **Copy address** in Receive's footer on the **Bitcoin** tab, issues the next one, so different payers can get different addresses.
    The first 20 receive indexes are available for issuance, and a payout reservation opens the next 20 after its own index.
    Each payment within that window extends it to 20 indexes past the payment.
    A pending payment keeps its address used even if it drops.
    At the issuance ceiling (`lastIssuableIndex`), the last address can still receive until it is used or reserved.
    When there is no next issuable address, the **Bitcoin** tab shows the address list directly.
  - Its place among them, under the address on the **Bitcoin** tab, says which one shows (**Address 5 of 5**), with the mark **Used** on one a sync has found paid, and opens **Bitcoin addresses** (`PaymentAddressesScreen` in `ui/pages/popup/payment-addresses-screen.tsx`).
    Like **Protected addresses** it is Receive's own page, so its Back returns to Receive, and a failed sync closes it.
    It lists issued, reserved and paid addresses in index order.
    Receive normally omits unused addresses skipped by a payout reservation and shows them if they later receive a payment or are reserved themselves.
    If a prior reservation puts ordinary site payments beyond the confirmed recovery window and no unused address in the list can extend it, the list offers a skipped address within that window.
    A confirmed payment there extends the window for site requests.
    Receive keeps that address in the list once it offers it, so a payment to another address leaves the selected QR code available.
    If the confirmed recovery window shrinks past it, the row shows **History only** until the window reaches it again.
    Older wallets saved the last issued receive index but could not tell whether an earlier address was issued before a payment or skipped after it.
    On upgrade, Receive keeps those uncertain addresses visible so users can inspect an address they may already have shared.
    Copy and QR follow the current confirmed recovery window for these rows, which show **History only** outside it.
    Addresses the saved state shows were issued remain available even if a later payout was reserved at a higher index.
    A row marked **Reserved for payout** can be inspected and has no copy button or QR code.
    Older accounts recorded only the highest reserved index, so Receive marks the other rows through that index **Previously reserved range** and also withholds copy and QR.
    Paid addresses beyond the issuance ceiling or across a gap that a regular restore cannot bridge stay visible for their history with QR and copy disabled.
    Receive labels them **History only** and directs payers to addresses with a copy button in **Bitcoin addresses**.
    If every address is unavailable, the list says **No Bitcoin address is available.**
    Only the address available for the next payment can be **Fresh**.
    A single-address wallet has one address, so it has no opener and no page.
    When opened from an address, the list says that a used address still receives and a fresh one keeps payments apart (`usedAddressesNote`) if a row is available to copy.
    Each row says the address's place, which is its index on the lane counted from 1, the address shortened (`shortenAddress`), and what it holds now, from the snapshot's coins (`describePaymentAddress` in `ui/format/address-holdings.ts`): how many coins, beside their sum, or **Used** or **Unused** for one with none.
    A dot before that is in the colour of which of the three it is (`PaymentAddressState`): bitcoin's gold for coins on the address, amber for **Used**, and a faint one for **Unused**.
    **Used** takes the amber itself too, as Receive's caution under a used address does, so it doesn't read as **Unused**.
    The row of the address Receive shows is raised, and the page opens with the keyboard's focus on it.
    A press on a row shows that address on Receive, where **Copy address** copies it and a Ledger shows it at its own index, and only shows it: the pick is the popup's own, asks the service worker nothing and gives out nothing.
    The mark at a row's end copies that row's address without leaving the page (`CopyIconButton`, named by the address's place, as **Copy address 3**): it ticks for a moment, or **Couldn't copy** stands in its place.
    It asks the service worker nothing either, since every address listed has been given out.
    A picked address stays through later syncs, and Receive opens on the newest one again.
    One picked while unused stays only until a sync finds it paid: Receive then shows the newest one, as it moves on from a paid newest one, and shows no used address the user didn't pick as one.
    A press on the newest one's row picks none, so Receive still moves on once that address is paid, and **New address** shows the one it gives out in a picked one's place.
    The user can copy a used address from its row or select it to see it on Receive, where an amber note says a new payment to it can be linked to the earlier ones (`usedAddressNote`).
    Known low: every answer to Receive carries the whole list, about 100 bytes an address, however many the wallet has given out.
  - Home's header copy menu offers **Protected** and the current **Bitcoin** address, or **Address** for a single-address wallet.
    Opening it previews the addresses without issuing one.
    The menu opens under a mouse that comes over the button, as well as on a press of it (`opensOnHover` of `MenuShell` in `ui/components/menu.tsx`).
    A click on the button leaves an open menu open, and it closes once the mouse has been off both the button and the menu for 150 ms (`hoverCloseMilliseconds`), which is the time it has to cross from one to the other.
    A touch opens nothing by coming over the button: it presses it.
    A click on a row copies its address and ticks the row, and the menu closes half a second later (`closeMilliseconds`).
    Copying the Bitcoin row checks that its address is still current before issuing it.
    A refusal leaves the menu open while its rows reload.
    The rows are one wallet's on one network, so the menu starts over, closed, once its page shows another: a switch made in another window leaves no row of the wallet before it to copy while the new wallet's are read.
    Home offers the menu where Receive would show an address: after a first sync, while the last sync didn't fail, and for a miniscript wallet once its backup is saved.
- **Payment lane, change side.** Change goes to the first free index on the internal chain (`/1/*`) past the wallet's reservations and the last used index a regular seed restore can reach.
  A manual scan can find older change beyond a gap and track its coins without moving new change past that gap.
  If reservations fill that window, the send is refused (`changeWindowFullMessage`, `freeChangeIndex` in core) until a sync finds one of them used.
  Known low: a send that would pay no change, such as **Max**, is refused then too, since a plan takes its change address before it knows whether it pays change (`changeTarget`).
  A speed up of a send that pays change takes no index: its change goes where that send paid its own (section 8, **Speed up and Cancel**), so bumping one send again and again leaves the window where it was.
  Known low: a sync keeps a change index used after the mempool drops the one transaction that paid it, so the window counts from it; 20 indexes in a row left that way, each seen by a sync, as by sends that expired or children whose parent its payer replaced, put the next change where a restore's scan of the chain doesn't reach.
  The index is reserved only after a successful broadcast, so cancelled, expired or rejected sends don't use indexes up.
  If a sync or another send takes the change index shown in the review, the user must review the send again.
  A child of a coin on a receive address takes two, the coin's then the next free one for its change, confirming checks both, and the last it pays is reserved (CPFP, section 8).
- **Scanning.**
  - Each sync checks the first 20 addresses on each chain and the next 20 after each used address for transactions, mempool included.
    A deeply recovered address stays in the wallet's coin and history reads, and its next 20 addresses are checked without probing the entire unused gap that precedes it.
    If a transaction read during sync also pays or spends an address in that gap, the wallet recognizes it locally and includes its history and coins.
    Routine sync derives addresses in a skipped range only when a transaction contains an unfamiliar address of the kind used on that path.
    Both routine sync and manual scans yield between groups of derivations during a long search so the service worker can answer other requests.
    When Chrome restarts the worker, it reuses completed checks from the cached transaction histories for the same address ranges.
    It can also reuse public addresses it already derived (section 13), with every window still checked against Esplora.
    The chains are the payment lane's receive and change chains and, for a seed or a Ledger, the ordinals lane's (`discoverUsedIndexes`).
    The receive chain is also checked 20 addresses past the last one the wallet issued or reserved (`handedOutReceive`, kept in its state), where a marketplace payout may wait past the gap, and the wallet knows those addresses as its own (`ownAddressLookup`).
    The first ordinals address is read whether or not it is used.
    A payer who pays an older issued address after a newer one was used is still found.
    Used indexes only ever grow.
  - Each chain is scanned up to index 20,000, which bounds a server that claims every address is used.
    A sync that would check an address past it fails and says the server reports more used addresses than Saffron can scan.
  - **Scanning additional addresses.** For the active recovery-phrase (`mnemonic`) wallet, **Scan more addresses** in the header's ⋯ menu (hidden while already on that screen) and in **Wallets**' row ⋯ menu (unavailable on inactive rows with **Switch to this wallet first**) opens **Scan addresses** (`ScanAddressesScreen` in `ui/pages/popup/wallets/scan-addresses-screen.tsx`).
    The scan screen hides the header's address copy button because an empty manual scan does not refresh the wallet's receive address.
    Pressing **Scan next 20 addresses** (`wallet.scanMoreAddresses`, with `wallet.addressScanState` reading current ranges without contacting a server, both in `background/services/address-scan.ts`) asks Esplora about the next 20 indexes (`nextAddressScanRange` in `packages/core/src/scan/gap-limit.ts`) on payment receive, payment change and protected chains in one bulk request alongside `tip(network)` so a stale mainnet server never advances past recent transactions.
    **Recheck earlier addresses** lets the user enter a starting index to look for a payout that arrived after an earlier scan.
    Each chain is checked only through its own scan position, and the recheck preserves progress on the forward scan.
    Manual scanning stops at `lastIssuableIndex` (19,980) so any newly discovered address still leaves a full 20-address gap within `maximumAddressIndex`.
    Issuing or reserving a Bitcoin receive address between syncs leaves the next manual batch at the first index that a completed scan has yet to check.
    For an older wallet without a saved receive scan position, manual scanning starts after the gap that its last confirmed receive index proves was checked, or at index 20 if none was confirmed.
    Each session remembers how far manual scans reached per wallet, network and Esplora URL in `sessionKeys.addressScans` (cleared on lock, wallet removal and endpoint change), and concurrent calls share the in-flight scan.
    When the batch contains used addresses, `syncActiveWalletWithUsed` runs a fresh sync seeded with those indexes and persists them into `AccountState` once the full read succeeds.
    The scan matches transactions from bulk pages and individual address histories against earlier manual batches for the same wallet, network and Esplora URL.
    A failed chain read leaves both the recorded indexes and the scan position untouched.
    The result shows the BTC held on the newly found addresses and counts every inscription on their indexed coins, including those beyond the first 20 IDs kept per coin.
    If any coins are still awaiting indexing, the result labels the inscription count as provisional and shows how many coins remain to be indexed.
    When the batch finds activity only on addresses the wallet already tracks, the screen says so and shows the refreshed balance in the wallet.
    An empty result names each path checked and the index range it covered.
    Reopening the screen during a scan shows the next ranges once the running batch finishes.
    Returning to the scan screen after removing the active recovery-phrase wallet opens Home if the remaining active wallet cannot scan.
- **Wrong-lane detection.**
  - An inscription arriving at a payment address is shown in the gallery, marked as on a payment address, and in the UTXO list.
    Where the gallery shows its collection as a row, the row carries the mark (section 7, **Collections and floor values**).
    It isn't locked automatically.
    Its page offers **Lock coin**, which protects its coin in one tap, and **Move to protected address**, which opens Send inscription with the wallet's ordinals address filled in; the review then shows the fee and the address as the wallet's own.
    Move stays offered once the coin is locked, since the inscription is still on a payment address.
    The coin's sheet's **Lock coin** does the same.
  - Plain BTC arriving at the ordinals address is protected like everything else there.
    Coins marks such a coin **Plain bitcoin** (ord reports no inscriptions on it, and it isn't pending: `isStrayBitcoin` in core), and the user moves one by picking it in Send's **Choose** (section 8, Coin control), say to the wallet's own payment address.
- **Single-address wallets** have no lanes, so they use indexer-based protection instead (section 8).

## 7. Chain data

```ts
interface EsploraClient {  // mempool's electrs (Esplora's API plus its bulk routes)
  tip(network: BuildNetwork): Promise<EsploraBlock>                    // GET blocks, whose first block is the tip; on mainnet, refused when too old
  block(hash: string): Promise<EsploraBlock>                           // height, parent hash, median time past
  addressStats(address: string): Promise<EsploraAddressStats>          // GET address/:address
  addressTransactionCount(address: string): Promise<number>            // from the same stats
  addressUtxos(address: string): Promise<EsploraUtxo[]>                // GET address/:address/utxo, with each coin's block; refused when it names one coin twice
  addressTransactions(address: string, lastRead?: readonly EsploraTransaction[]): Promise<EsploraTransaction[]>  // 50 of them, the mempool's and then the newest confirmed, read 5 at a time, taking from the last read what a block's hash fixes
  addressChainPage(address: string, after: string | null): Promise<EsploraTransaction[]>  // GET address/:address/txs/chain[/:txid]?max_txs=5: one page of 5 of its transactions in blocks, after the one named or from the newest
  addressesTransactions(addresses: readonly string[]): Promise<EsploraTransaction[]>  // POST addresses/txs?max_txs=5: one page of 5 of their merged history
  usedAddresses(addresses: readonly string[], observe?: (transaction: EsploraTransaction) => void): Promise<Set<string>>  // from those pages, up to 100 addresses per request
  transactionHex(txid: string): Promise<string>
  decodedTransaction(txid: string): Promise<ReturnType<typeof readRawTransaction>>  // same verified raw transaction, decoded once
  transactionStatus(txid: string): Promise<EsploraTransactionStatus>   // GET tx/:txid/status; answers {"confirmed":false} even for unknown txids
  transaction(txid: string): Promise<EsploraTransaction | null>        // GET tx/:txid, null on 404; each input with the outpoint it spends, refused when one that isn't a coinbase's names none
  outputSpenders(outpoints: readonly string[]): Promise<Map<string, OutputSpender | null>>  // GET txs/outspends, 50 transactions per request
  feeEstimates(): Promise<Record<string, number>>
  broadcast(transactionHex: string): Promise<string>                   // POST tx, refused unless the answer is the transaction's txid
}

interface OrdClient {      // ord server, Accept: application/json
  status(): Promise<OrdStatus>                        // chain, height, inscription and sat indexes
  outputs(outpoints: string[], marketNetwork?: string): Promise<OrdOutput[]>  // POST /outputs, 100 per batch; refused when one output lists an inscription twice; market reads overlap GET /status and validate status before outputs
  marketFundingOutpoints(outpoints: string[], network: string): Promise<string[]>  // same parallel status + outputs check, keeping confirmed, unspent, rune-free plain coins
  inscriptions(ids: string[]): Promise<OrdInscription[]>  // POST /inscriptions, 100 per batch; typed by effective_content_type, a delegate's type when the inscription delegates, as ord serves its content; with the first 8 of its parents (maximumParentsKept)
  contentUrl(id: string): string
  previewUrl(id: string): string
}
```

- **Defaults.** Mainnet uses ord.net's public servers: Esplora at `https://mempool.ord.net` and ord at `https://node.ord.net`.
  The builds the tests run use the local regtest stack instead (section 14).
  The wallet itself never talks to bitcoind; only the servers need one.
  - ord is required, with its inscription index, which every sync needs; the health check also asks for its sat index.
    `node.ord.net` also runs the sat index, which future rare-sat features will use.
  - Saffron needs **no** `--index-addresses`: it reads UTXOs from Esplora and asks ord about each outpoint.
  - `infra/node` runs the same pair (bitcoind, electrs and ord) for anyone who wants their own servers.
- **Bulk reads.** ord answers outputs and inscriptions 100 per request, and mempool's electrs the spends of 50 transactions per request and the merged history of up to 300 addresses, so Esplora must be mempool's electrs (Blockstream's has neither route).
  - The address scan asks which of up to 100 addresses are used per request (`usedAddresses`).
    A page holds five transactions (`addresses/txs?max_txs=5`, `historyPageSize`), as an address's history does (**Address history** below).
    Each transaction on the page lists the addresses its inputs spend and its outputs pay, so every asked address it touches is used, and the rest are asked about again until a page comes back empty.
    An address with a long history is never paged through, so the page size a server keeps doesn't matter.
    A page settles every asked address its five transactions touch: a whole window when a few transactions touch all of it, five addresses when each transaction pays another one, one when a single address's transactions fill the page.
    So a restore's window of twenty used addresses takes from one request to twenty, and four when each address has one transaction of its own.
    A page touching none of the addresses asked about fails the scan.
  - Electrs skips an address it can't read, such as one of another network, so a scan alone can't tell an Esplora on the wrong network; the health check's height comparison catches one.
  - Checked against mempool/electrs (`src/rest.rs`, the `addresses/txs` handler: at most 300 addresses, unreadable ones skipped) and live answers from mempool.ord.net (3.3.0) and the regtest electrs (3.4.0-dev): `[]` answers `[]`, 301 addresses answer 422, a page lists every input's and output's address, and the regtest electrs answers `?max_txs=2` with two transactions.
  - An address's stats, coins and transactions are still read one address at a time, since no route reads several addresses' stats or coins in one request.
  - The tip is the first of the newest blocks electrs lists (`GET blocks`), so reading it takes one request, where the tip's hash and then its block took two.
    Checked against live answers from mempool.ord.net and the regtest electrs: each lists its ten newest blocks, the tip first, each as `block/:hash` answers it, with its median time and its parent's hash.
- **Address history.** Saffron reads the first 50 transactions electrs lists for an address (`historyLength` in `packages/chain/src/esplora.ts`), five at a time (`historyPageSize`), since whoever pays an address picks how large its history is as text (**Answer size** below).
  Electrs lists the mempool's transactions first, in the order they arrived, then the chain's, newest first, so an address with 50 unconfirmed transactions or more lists the first 50 to arrive and none of its confirmed ones.
  Saffron asks for `address/:address/txs?max_txs=5`, then for the five after the last transaction it listed, until it has 50 or a page holds fewer than five.
  After an unconfirmed transaction it asks the same route with `&after_txid=`, which answers the mempool's transactions after that one, then the chain's from the top.
  A page so asked that lists no unconfirmed transaction is empty, when that transaction is the mempool's last (electrs then looks for it in the chain, where it isn't), or holds the chain's transactions after it, when a block has confirmed it.
  Either way Saffron then asks for the chain's from the top (`address/:address/txs/chain?max_txs=5`), so it always reads the chain from its top.
  After a confirmed transaction it asks the chain alone (`address/:address/txs/chain/:txid?max_txs=5`).
  Electrs indexes a block before it updates its mempool, so for a moment after each block it lists the block's transactions both as unconfirmed and as confirmed, and it looks for the transaction a page is asked after in its mempool first.
  Asked `after_txid` one of those, it answers the mempool's rest and the chain's top again, not what follows that transaction in the chain; the chain's own route never looks at the mempool.
  Electrs refuses to read on with `after_txid` from a transaction it no longer knows in the mempool or a block (422, "after_txid not found"), and whoever pays an address can replace a transaction of theirs between any two requests.
  So when the unconfirmed transaction a page is asked after is refused, Saffron drops it from its list and reads on from the one before it, or from the top when none is left: a replacement costs requests, not the sync.
  A read drops at most 50, and the refusal after that fails the sync.
  That takes more than 50 listed transactions leaving the mempool while one read lasts, which replacing a few that each have many unconfirmed descendants does.
  A transaction can be listed twice, on one page in the moment after its block or on two pages when it confirms between them, and is kept once, where it was last listed, which is where the chain lists it once the read gets that far down the chain.
  A page that lists no new transaction, and confirms none that was listed as unconfirmed, ends the read, so a server that ignores what a page is asked after gives one page to a read that takes nothing from a last read.
  A page that only confirms transactions already listed doesn't end it: after a block that confirmed five or more of the transactions a read listed, the chain's first pages hold nothing else.
  So a read always ends, though a server that alternates refusals with pages of one new or one newly confirmed transaction can stretch it to about 500 requests.
  A read is handed the address's last read from the same server, when there is one, and takes from it what a block's hash fixes instead of asking for it again (`chainRunOf` and `chainAfter` in `esplora.ts`).
  Electrs lists the chain's transactions by block, newest first, and within a block by their position in it, so where a confirmed transaction stands, and everything listed after it, is fixed by its block.
  A block's hash fixes that block and every block below it, and a new block only adds above.
  So when a page lists a transaction in a block, and the last read listed it in the same block, what the chain lists after it now is what it listed after it then.
  That holds only for the part of the last read that its pages listed from the chain, each transaction right after the one before: its transactions after its last unconfirmed one, the chain run.
  Everything a read lists before its first confirmed transaction is unconfirmed, as listed, since a transaction listed again moves to where it was last listed, so the chain run is what the read's pages listed from the chain.
  And electrs leaves a transaction out of a page only when it can't find one of its previous outputs, which it holds for every confirmed one, so no transaction is missing between two in a chain run.
  Checked against mempool/electrs: `TxHistoryKey` in `src/new_index/schema.rs` orders the chain's rows by height, then position in the block, `_history` reads them newest first, and the `address/:address/txs` handler in `src/rest.rs` sorts a page the same way.
  There `prepare_txs` leaves out a transaction whose previous output isn't found, and the indexer writes a block's outputs (`add_blocks`) before its history rows.
  So after a full page whose last transaction the chain run lists in the same block (same txid and block hash), Saffron lists the chain run's transactions after it, in order, as the next pages would have, and, while it lists fewer than 50, asks the chain for the five after the last of them.
  That request makes the list as long as a fresh read's, since the last read may have ended early: on a shorter history, at a page electrs cut short, or after 40 unconfirmed transactions and 10 confirmed ones.
  Only the page's last transaction is compared, since the pages before it are read afresh.
  Nothing is taken after a page shorter than five, which ends the read, and no unconfirmed transaction is ever taken from the last read.
  The extension hands each read the address's cached last read (**Sync** below), and the portal keeps none.
  Known low: what changes between two requests of a read can leave its list wrong until the address is read again.
  A transaction replaced after it was listed, other than the one a page is asked after, stays listed beside its replacement.
  A block can leave out the unconfirmed transactions that arrived after one it confirmed, when that one is the transaction the next page is asked after: the chain is then read from its top, and the mempool's rest isn't.
  A page that electrs cuts short because it can't find a transaction's previous output ends the read there, and only an unconfirmed transaction can cut one short.
  A reorganisation that takes the confirmed transaction a page is asked after out of the chain ends the read there too, since the chain's route answers nothing after a transaction the chain doesn't hold, and so does one of several electrs that hasn't indexed that transaction's block yet.
  In the moment after a block that holds nearly 50 or more of an address's transactions, a read can list its 50 before the chain's pages reach the ones the mempool still listed, which then stay listed as unconfirmed.
  The extension reads an address's history again at the next sync when its stats changed, when it has an unconfirmed transaction, and when its last read doesn't agree with its stats: it holds something unconfirmed, or lists fewer transactions than they count, up to the 50 a read lists (**Sync** below).
  The portal reads it afresh each time.
  The extension's next read asks again for the unconfirmed transactions and the chain's top, down to a transaction the last read listed in the same block, and reads on from the end of what it takes.
  So each of these is left behind: a replaced transaction is unconfirmed, so it is never taken; what a block left out is unconfirmed, and the next read asks for the mempool's again, as it does for the ones a read still listed as unconfirmed after their block; and a list that a short page or an empty one ended early holds something unconfirmed or lists fewer transactions than the stats count, so it is read again whether or not the stats changed.
  That read goes on from the short list's end, or, after a reorganisation, reads afresh, since it finds none of the list's confirmed transactions in the same block.
  Known low: a confirmed transaction that a last read listed wrongly in its chain run, below where the next read joins it, is taken again by each read after, until newer transactions push it past the 50 a read lists or the cache of last reads is dropped.
  That takes the chain to be reorganised away from a block during one read and back to it before the next.
  The cache holds one wallet's reads from one Esplora on one network (`historyCache` in `address-history.ts`), in the service worker's memory and in session storage too (`sessionKeys.lastReads`, serialized with compact typed decimal-string amounts), which Chrome never writes to disk.
  A sync writes them there when the cache holds a read that storage lacks (`saveReads`): one it made itself, or one an earlier sync made before it failed or before its write did.
  So a service worker that starts with no cache in memory, as when Chrome stopped it after the popup closed, takes the reads kept there.
  A lock drops the cache, and removes the kept reads with the rest of session storage (section 5, Unlocked state); so does removing a wallet.
  A sync that a lock crosses while it takes the cache fails as locked.
  Known low: a sync of a wallet that is removed before the sync took the cache keeps that wallet's reads again, until a lock or another wallet's reads replace them.
  A read of another wallet, or of this one from another Esplora, replaces it: in memory at once, and in session storage once that read keeps its own.
  A change of endpoints leaves it, since it names its Esplora, and a change of ord alone leaves Esplora's reads as they were.
  A sync takes the cache before its first request to Esplora, so one that was reading when the cache was dropped or replaced keeps writing to the cache it began with, which nothing reads any more, and keeps nothing in session storage.
  Nor does one that a lock crossed: it writes nothing once a lock has begun since it took the cache, and removes what it wrote when one began while it was writing, since a lock lists what it removes before it removes it (`watchForLock`); that sync is discarded anyway, and runs again.
  And since a cache belongs to one Esplora, a last read is never handed to a read of another server.
  The reads are kept in session storage only while they encode to at most 1,000,000 characters (`keptReadCharacters`); larger, the kept reads are removed and nothing replaces them, so the extension reads the wallet's addresses whole again each time Chrome starts the service worker.
  Session storage holds 10 MB by Chrome's own count, which takes a string at about a byte a character and an object at about three times its JSON: measured in Chrome, a snapshot of 3 MB of JSON counts 8.7 to 8.9 MB, and a string of 2,000,000 characters 2 MB.
  So the kept snapshots, up to 3 MB of JSON together (section 13), can take about 9 MB of it, and the reads at most 1 MB beside them.
  Whoever pays an address picks how large its transactions are, so the size is bounded before the write.
  A failed read of the kept reads fails that sync, and the next sync reads them again.
  Known low: that leaves about half a megabyte for everything else there, and a snapshot over 3 MB of JSON is still kept, alone; so a wallet whose snapshots nearly fill session storage, which takes very many coins or inscriptions, can find it full once its reads are kept beside them, and a sync that reads an address again then fails as for a wallet with more data than Saffron can keep.
  Known low: the pages of one read must come from one electrs, since each lists the transactions of one mempool update in an order of its own, so behind several a read of an address with more than five unconfirmed transactions could skip some.
  The default mainnet server listed a busy address's unconfirmed transactions in one order across 27 requests.
  Checked against mempool/electrs (`src/rest.rs`, the `address/:address/txs` and `txs/chain` handlers, with `history` in `src/new_index/mempool.rs` and `_history` in `schema.rs` skipping to `after_txid`) and live answers from the regtest electrs, for an address with five confirmed and three unconfirmed transactions: `?max_txs=3` answers the three unconfirmed and, asked after the third, `[]`; `txs/chain?max_txs=3` answers the newest three confirmed; `?max_txs=2` asked after the second unconfirmed answers the third and the newest confirmed; an unknown `after_txid` answers 422; `txs/chain/:txid?max_txs=3` answers the three confirmed after that transaction, and nothing after a txid the chain doesn't hold.
  `find_txid` in `src/rest.rs` looks in the mempool before the chain, and the main loop in `src/bin/electrs.rs` indexes new blocks before it updates the mempool.
  With the fifth of seven unconfirmed transactions replaced between two requests of a read, it answers 422 after the fifth and the rest after the fourth, the replacement last of the mempool's.
  On the regtest electrs, for an address with more than 50 confirmed transactions, a read handed the last one listed what a fresh read listed each time, in one request after a block, after a payment arrived and after it confirmed, in three with five unconfirmed (one of them then replaced), in two with six, and in one after a read during which a block had confirmed every unconfirmed transaction, where a fresh read took ten or eleven.
  A read there with a block between its first two pages, which confirmed all six of the address's unconfirmed transactions, listed each of them once, confirmed.
  The default mainnet server (mempool.ord.net) answers a public address the same way: five for `?max_txs=5`, the next five after the fifth, `txs/chain?max_txs=5`, the next five from `txs/chain/:txid?max_txs=5` and nothing after an unknown txid there, `addresses/txs?max_txs=5`, and 422 for an unknown `after_txid`.
- **Endpoints.** Saffron uses its built-in endpoints unless you set your own Esplora and ord URLs in Settings.
  The health check, run in Settings for the endpoints in use and before custom ones are saved, asks ord's `/status`, Esplora's tip, Esplora's bulk spends (of the genesis block's coinbase, though any txid would do, since mempool's electrs answers even one it doesn't index) and its bulk address history (of no addresses, which mempool's electrs answers with an empty list): Esplora must answer both in bulk, the network must match, the inscription and sat indexes must be enabled, and the two heights may differ by at most one block in either direction, since they are read at the same time and a block can arrive in between.
  A larger gap also catches an Esplora on another network.
  On mainnet, Esplora's tip must also pass the rule a sync holds it to (**Stale tips** below), and one that doesn't is reported with the sync's message, its height still held against ord's.
  - A custom URL must be https, or plain http for a server on your own network (`localhost`, `.local` names and private addresses).
    Anyone on the network path could change plain-http answers about which coins carry inscriptions.
  - Custom hosts aren't in the manifest.
    Saving asks Chrome for access to just those hosts (`optional_host_permissions`); the built-in hosts are install-time permissions.
    Hosts no network uses any more are given back, except those Chrome counts as required: the content scripts that provide `window.saffron` run on every https host and on localhost, and Chrome refuses to remove any host they cover, so in practice only a plain-http host on the local network is given back.
  - Chrome shows that request as a prompt on the browser window and closes the toolbar popup when it does, so the popup's Save never gets the answer.
    The popup says so under the fields before Save whenever Chrome doesn't yet allow the typed hosts, and popup memory keeps the typed URLs.
    Opened again, the popup is back on Settings with them, and Save finishes without asking.
    The side panel stays open while Chrome asks.
  - Custom endpoints are saved only once they pass the health check.
    If the wallet locked or another save started during the check, the settings write refuses the old choice.
    Changing either server drops the snapshot, the last sync, older pages of **Activity**, the Wallets list's totals and the popup's pending send.
    A sync checks again after saving its snapshot, and the change waits for totals already being written before clearing them.
    Settings checks the new servers and shows only the latest check for the pair in use.
    A site's transaction review remembers which servers it started with (`endpointGeneration`), so a change even while the window loads prevents approval.
    Both the popup and a site's window check again immediately before broadcasting, after the spend and wallet checks.
    If a broadcast went unanswered, the warning that it may have gone out still takes precedence.
    The addresses' last reads stay: each cache names its Esplora, so a read of another server never uses them (**Address history** above).
    Known low: the address indexes a sync found used stay, since dropping them could hand an address out twice, so they rest on the old server's word: one that called far indexes used leaves Receive and change that far along, past where a restore from the seed looks.
- **Privacy.** Saffron sends addresses and outpoints only, never xpubs.
  Scanning asks Esplora about up to 100 addresses in one request, so the server sees which addresses are asked together.
  The receive and change chains, and a seed's or a Ledger's ordinals chain, are scanned together.
  An account's first scan asks about each chain in requests of its own.
  Later ones send the chains' unused gap windows in one combined request when they fit within 100 addresses, which links those lanes in that request.
  Otherwise each chain scans in batches of up to 100 addresses, up to 6 batches at a time on each chain, so up to 18 requests at once.
  Alongside the scan, a sync reads the stats of the addresses earlier syncs found used and the change addresses the wallet's own broadcasts took since, up to 18 at a time (`statsConcurrency`), pipelining any address whose stats missed the cache straight into the history queue (up to 6 addresses' coins and transactions at a time, each address's two together, so up to 12 requests).
  The scan's requests and that read's run at once, so a later sync asks its one scan request beside up to 30 others (18 stats and 12 coin/history requests), and a scan in batches asks up to 18 of its own beside them.
  ord is asked about up to 100 outpoints or inscriptions per request, 6 requests at a time.
  While a send's form is filled in, Esplora is asked for the funding transactions of the coins that send would spend (**Transaction builders** in section 8), so it sees those transactions named before Review, and for a form the user leaves, ones no send went on to spend.
  A server still sees every address and outpoint a sync asks about and can link them by timing, so only a self-hosted or trusted server keeps them private.
  What a connected site reads doesn't say which servers the wallet uses: `getInscriptions` gives each inscription's `content` and `preview` on the built-in ord server, whatever server the wallet reads, since a custom server's address can say who runs it and where.
  A site that loads them asks the built-in server from the user's browser, as it could at any address it built from the inscription's ID.
  Nor does a read that fails, or a request the server refuses: a site that hears why its request failed hears `-1003` with Saffron's own words, "Saffron couldn't read the chain, or its server refused the request.", whichever method asked, with a window or without (`chainFailure` in `background/provider/site-failures.ts`).
  The reason stays with the user, in a window where one is open, since it is partly the server's: the reason for an answer Saffron found invalid, or for a tip too old, names the server it came from, the reason for an HTTP error quotes the first 200 characters of what the server answered, which can name the server or repeat the request's path, an address in it included, and an answer that isn't JSON fails in words that quote it.
  Each of those is a `ChainError` (`packages/chain/src/http.ts`), and so is a sync's failure that quotes one and a read made for a site (`ChainReadError`): `failureOf` answers any of them with that sentence wherever it surfaces, and `heardFailure` puts the sentence in place of any other words under `-1003`, Saffron's own included, such as that the server gave no fee estimates.
  A read that fails in Saffron's own words alone, such as an address with more coins than the server lists, isn't a `ChainError`: where no read made for a site wraps it, a site that hears why hears those words with `-32603`.
- **Unknown transactions.** `tx/:txid/status` answers `{"confirmed":false}` even for a txid Esplora never saw, so `transaction` reads `tx/:txid`, which answers 404.
  `readPreviousOutputs` avoids downloading full `tx/:txid` JSON by pairing `tx/:txid/status` with `tx/:txid/hex` (`decodedTransaction`), running both in parallel when uncached, and starts `ord` status and output reads as soon as `tx/:txid/status` finishes so they overlap with `/hex` downloads and spender checks while keeping Esplora error precedence.
  A review keeps only the funding outputs it uses.
  The session cache holds up to 100,000 characters of outpoint keys and script hex and clears on lock or endpoint change.
  When every requested outpoint is cached, a confirmed `tx/:txid/status` reuses those outputs.
  An unconfirmed status still reads `/hex` to prove Esplora holds the transaction.
  `findBackups` (`packages/chain/src/backup-index.ts`) uses the same status-plus-hex pattern for backup reveals, pairing `tx/:txid/status` with `decodedTransaction` in parallel and running tag-lookup batches concurrently.
- **No HTTP caching.** Esplora answers live endpoints with `cache-control: max-age`, so every chain request uses `cache: 'no-store'`.
  Otherwise a sync right after a payment reads the old balance.
- **No redirects.** A redirect would send a request, with the addresses or outpoints in it (after a 307 or 308, a POST's body too), to whatever host it names, not one the user chose.
  So no request to Esplora, ord, a backup index or the collections API follows one, and neither does the popup's fetch of an inscription's content (`fetchWithoutRedirects` in `packages/chain/src/http.ts`).
  A redirect is the server's answer, so it isn't retried: it fails the request with "The server answered with a redirect, which isn't followed".
  A sync shows that as an error Esplora or ord returned, and the health check as the server unreachable, so a custom server behind a proxy that redirects, from http to https or to add a missing slash, isn't saved until its URL is the one the proxy redirects to.
  None of the paths Saffron asks the built-in servers for answers with a redirect.
- **Timeouts and retries.** Every chain request times out after 15 seconds, a backup index's included.
  Known low: a filing the relay takes longer over reads as "Can't reach the backup index", though the relay may file it; filing it again does no harm.
  Known low: Chrome sends a server that speaks HTTP/1.1 six requests at a time, so of the 18 a scan asks at once, and the up to 30 a read of stats and histories asks beside them, the rest wait their turn inside their own 15 seconds, and a server that takes seconds over each can time them out.
  Esplora reads are retried twice with jittered backoff after a network error, a timeout, a 429 or a 5xx, waiting as long as `Retry-After` asks, up to 5 seconds.
  The health check doesn't retry, so it reports a stalled server after one timeout.
  A broadcast is never retried.
- **Answer size.** No answer from Esplora or ord is read past 500 MiB (`maximumAnswerBytes` and `readAnswer` in `packages/chain/src/http.ts`), so a server can't keep Saffron reading without end.
  An answer whose `content-length` says more fails at once, and one without that header, or with a wrong one, fails as its bytes pass the limit, with "The server sent too large an answer".
  It isn't asked for again, whatever its status.
  The limit bounds one answer, not the memory a sync takes: parsing an answer takes a few times its size, and a sync reads up to 18 of the scan's pages at once, on three chains (`requestConcurrency` on each), and beside them up to 18 addresses' stats (`statsConcurrency`) pipelined into up to six addresses' coins and histories.
  An honest stats answer is a few hundred bytes whatever its address holds, which is why more of those run together than the six addresses whose coins and histories are read at once.
  The limit is never what stops an honest answer.
  The largest is a page of an address's history.
  Anyone can pay an address, and Esplora writes every transaction in full, a witness byte as up to 25 bytes of JSON (its hex, then its opcode by name in the script's asm), so a script-heavy standard transaction is up to 10 MB.
  So Saffron asks for no more than five transactions in one answer: it reads history five at a time, and the scan's pages hold five too (**Address history** and **Bulk reads** above).
  Five transactions that each fill a block, which a miner can include, are 500,000,000 bytes, about 477 MiB, as the constant's comment works out.
  It sits below the longest string V8 holds, just under 512 MiB, past which no answer was ever read.
  What remains is a slow link and more requests.
  A page of five standard script-heavy transactions is up to 50 MB, and a request has 15 seconds, its body included, so from a server that doesn't compress its answers a link slower than about 27 Mbit/s still fails to read it, as a timeout.
  From a server that compresses, it arrives, since script written as asm compresses to almost nothing, and then takes a few times its size to parse.
  So on a slower link, someone who pays an address five such transactions, at the fee for 100,000 vB each, can still stop that wallet's syncs while those are among the address's newest 50.
  And an address with 50 or more transactions takes ten or eleven requests, one after another, where it took one, on each read in the portal and on the extension's first read of it with no last read to hand it: after an unlock or a wallet's removal, after a read of another wallet, network or Esplora kept its own reads in their place, and, while its wallet's reads are too large to keep, each time Chrome starts the service worker (**Address history** above).
  It takes more when transactions it listed are replaced under the read: one for each it steps back over, and the pages again when none is left.
  A later read in the extension (**Sync** below says when) asks only down to a full page whose last transaction the last read listed in the same block, and takes the rest from that read (**Address history** above).
  That is one request when the first page reaches such a transaction, as when one payment confirmed since or up to four transactions are unconfirmed, two with seven unconfirmed, and three with five: their page, the empty page after it and the chain's top.
  It asks once more when the last read ended before 50, to read on from its end, so an address of eight transactions that gained a ninth takes two.
  A backup index's answer is read to 1 MiB (`maximumIndexAnswerBytes` in `packages/chain/src/backup-index.ts`), since Saffron asks other people's portals too and an index's largest honest answer is about 300 KB; past it the error names the index.
  Known low: the relay reads its Esplora through the same client and limit, which is more than a Worker's memory holds; its Esplora is its operator's choice.
  The popup's fetch of an inscription's content reads less still (section 12).
- **Stale tips.** An Esplora whose indexer has stopped can keep answering, with balances, confirmations and timelocks as they stood when it stopped.
  So on mainnet, `tip` refuses a tip whose median time past is more than 6 hours behind the computer's clock (`checkTipAge` in `packages/chain/src/stale-tip.ts`, which gives the odds of a false alarm).
  That median normally sits about an hour behind the clock, and with blocks found at random a healthy tip is almost never 6 hours behind, even while blocks run slow.
  `tip` takes the network, so no reader of the tip skips the rule: the extension's sync and `readSoloKeys`, the portal's `readWallet`, `buildWallet` and create page, and the health check.
  The error says what Saffron saw and both causes: "The newest block Esplora returned from https://mempool.ord.net is 9 hours behind this computer's clock. Either the server has stopped following the chain, or this computer's clock is wrong."
  It shows where any failed read does: on Home, Send and Receive with **Try again**, as **Request refused** in a site's send or PSBT window (the site hears `-1003`), as the error a miniscript request's window couldn't get ready past (the site hears `4001`, as for any such error), and in the portal after **This wallet can't be built**, **Couldn't read this wallet** or **Couldn't read the chain tip**.
  Regtest mines on demand, so its tip can be days old, and it is exempt.
  Known low: a server that stopped less than 6 hours ago can't be told from slow blocks, so until then it reads as it stood when it stopped.
- **Sync.**
  - One sync runs at a time per wallet and network, and every caller waits for the same one.
    It scans the receive and change chains, and a seed's or a Ledger's ordinals chain, together, in parallel with reading the stats, coins and histories of already-known addresses (18 stats at a time, then 6 addresses' coins and histories at a time, only for addresses with transactions).
    An account's first scan asks about each chain on its own, all of them at once (`AccountState.scanned`, false until a sync has recorded a scan).
    It may be of a restored wallet that used many addresses, and a request answers one page of what it found, so one request for every chain would page through them all before any chain went on.
    Once a sync has scanned the account, the chains' unused gap windows go out in one request whenever they fit within `addressBatchSize`, after which a chain asks only about the indexes past its window, and only once an address found used has widened it.
    Whether they fit is counted from their indexes, before any address is derived, so chains too wide for one request derive each address once.
    A sync shows the read made beside the scan unless the scan makes it wrong or old.
    That read takes the addresses the account's syncs found used and, with them, the change addresses a broadcast of the wallet's own took that no sync has found used yet: the indexes through the last reservation, starting after the highest used index in that range (`awaitedChangeIndexes` in `background/state/address-indexes.ts`).
    So the sync after a send finds its change in the read it already made, and reads once.
    A scan that found an address used that the read didn't show used saw the chain after that read did, and a coin the read lists may since be spent into the new address, so every address is then read again after the scan and neither the coin nor its change counts twice (`foundNewlyUsed` in `address-discovery.ts`).
    This includes an expected change address or a newly used address found by a manual scan when the first stats come from an Esplora server that has yet to see the payment.
    Before saving the balance, a manual scan checks each address Esplora just reported as used, including those found during the follow-up scan.
    Its address stats must show a payment, account for the number and value of the unspent coins, and agree with the transaction history up to the 50 transactions Saffron reads.
    A transaction seen by the bulk scan must appear in the history of each wallet address it touched when it falls within that address's 50 transactions.
    A payment seen on any bulk page counts even if an earlier or later query for its address missed it, and the scan checks any additional indexes that payment brings within the gap.
    If the bulk scan saw a transaction in a block, neither its history entry nor its unspent coins may still be listed as pending.
    A coin listed as unspent must also agree with the bulk scan, which may already have seen a transaction spend it.
    Each recovered coin must agree with its funding transaction about confirmation, and that transaction must appear whenever the address history covers it.
    If the final read still disagrees, the scan reports an error and keeps its previous position.
    Known low: where the read showed the change paid, an address the account already knew used may still have answered before its server heard of the send, so a coin the send paid to one of the wallet's own used addresses, such as an inscription moved to the ordinals address, is missing until the next sync, which **Done** starts.
    Known low: that read starts once the one made beside the scan has ended, so an address whose unconfirmed transactions fill several pages is paged twice by such a sync.
    A scan that ended more than a second after that read began (`scanLagMilliseconds` in `shared/sync-age.ts`) leaves it older than the sync's end says, so every address is read again then too, and what a sync shows is never a read begun more than a second before its scan ended.
    The second is counted from the read's start, not its end: an address answers as it stood when asked, however long another address takes to answer.
    Each address is still read at its own moment, so a coin that moved between two of the wallet's addresses meanwhile can be listed where it was while what it paid is listed where it went.
    A read that counts a spent coin is such a read (`countedSpentCoins` in `address-history.ts`, asked of the coins left once those a broadcast of the wallet's own spent are left out, which Esplora may still list, **Pending spends** below), so the addresses are read once more, and a sync whose second read still counts one fails (`movedCoinsMessage`): no coin counts beside its own change.
    The reads that listed what the reads disagree on (a spent coin, what spent it, one of two transactions that spend the same coin, or a coin either of the two paid, which a full history lists without its transaction) are first dropped as their addresses' last reads (`forgetReads`), so those addresses are read anew: any of them can be the wrong one and still agree with its address's stats, as when a server that was behind listed another coin of the same value, or a reorganisation left a payment of the same value in another's place, and it would otherwise be reused by that read and by every sync after it.
    A payment replaced meanwhile can likewise be listed as it was at one address and as it is now at another, and both would count, or the replacement beside what a transaction spending the original paid.
    So when two of the transactions the reads list spend the same coin (`rivalTransactions`), the addresses are read once more too.
    Two that only the second read lists fail the sync as a spent coin does: one of them may be listed by a last read that was reused, and no third read follows to drop it.
    Known lows: Esplora can list a replaced transaction a moment after a replacement broadcast through it, so two that reads made anew both still list count as listed until the next sync; and a transaction that a full history leaves out names no coin it spent, so a payment replaced between two addresses' reads counts beside its replacement until the next sync when a history that lists 50 others leaves either out.
    The transactions a read lists name the coins they spent.
    A history lists at most 50 of them, so a full one can leave out the transaction that paid a coin.
    Only when a new coin was paid by a transaction no read lists is Esplora asked which of the counted coins are spent (`outputSpenders`).
    A coin is new until a sync has checked a read that lists it and counted it (`acceptCoins`), so the read made once more is asked of it too, and so is the next sync after one that failed.
    A sync counts its coins only once every read it makes has succeeded, the tip's and ord's among them and the inscriptions' details last, so one that failed after the check leaves them new as well.
    Counting them changes their reads, which are then written to session storage once more, so a service worker that starts again asks nothing of the coins a sync counted.
    Known low: a sync that fails at that write has counted its coins in memory all the same, so the next sync in the same service worker asks nothing of them, though every read that checked them had succeeded.
    Known low: read the other way round, the coin is gone from where it was and its change not yet listed where it went, so a balance is short by it until the next sync, as it is of any payment that lands just after its address is read.
    Writing the reads that session storage lacks overlaps with reading the tip and ord outputs.
    While an address has no mempool transactions, its stats stay the same and its last read agrees with them, its coins and transactions are reused from the cache of last reads, kept for the browser session and dropped on lock (`isCurrent` in `address-history.ts`; **Address history** above).
    An address with mempool transactions is always read again, since an RBF replacement can leave its stats unchanged.
    A last read agrees with stats that count no mempool transaction when it holds no unconfirmed coin or transaction, coins of the number and value they count, and as many transactions as they count, up to the 50 a read lists.
    One that doesn't ended early, holds what arrived after its stats were read, or holds the answer of one of several servers that was behind, so it is read again too.
    Known low: a reorganisation that confirms an address's transactions again in other blocks leaves its stats as they were, so its cached read keeps the old blocks' hashes and heights until the stats change or the cache is dropped; so does one that puts another transaction of the same value in a dropped one's place, whose coin the read then lists in place of the new one.
    Read again, an address's coins are asked for whole, but its history only down to a full page whose last transaction the cached read listed in the same block, the rest taken from that read (**Address history** above).
    The tip, its height and median time past, is read after the histories, in one request, so a block found during the sync never makes its own transactions or coins look unconfirmed.
    Beside it, ord is asked about every confirmed coin.
    ord indexes only blocks, so a coin in the mempool reads as not yet indexed without asking: asked, ord asks its node, which may already have dropped a replaced transaction that Esplora still lists (`readCoinAssets` in `packages/chain`).
    A miniscript wallet with a path that counts time since its coins confirmed reads each coin's lock start: BIP68 counts from the median time past of the block before the coin's, so Saffron reads the coin's block and that block's parent, once per block until the endpoints change, Saffron locks or Chrome stops the service worker (`lockStartTimes` in `packages/chain`).
    Known low: after a reorganisation that left an address's stats as they were, its kept read still names a block the chain no longer holds (the known low above), and Esplora knows no such block; so once the service worker has started again and asks for it, such a wallet's syncs fail with the server's error until the address's stats change or Saffron locks.
    New inscription details are fetched last.
  - Any failure fails the whole sync at once, and its snapshot isn't stored.
    Requests already under way, and the address scan of the other chain, run on, but their results are dropped and no later step runs.
    The read of the known addresses made beside the scan is the one exception: when the scan fails it runs on to its end, and what it read stays in the history cache for the next sync.
    Used indexes are recorded only once every chain read succeeded, so only a snapshot too big for session storage fails after them.
    The popup shows why: Saffron can't reach Esplora or ord, one of them answered an HTTP error, Esplora's tip is too old on mainnet, ord isn't indexing inscriptions, an address has more coins than the server will list, the server reports more used addresses than Saffron can scan, or the wallet has more data than session storage can keep.
  - Server data is validated.
    The tip must be the first block of a list, a block must be the one asked for, and either has a block's hash, a whole height and median time and its parent's hash, a confirmed coin must name its block, a page of the address scan must touch an address asked about, stats need every count as a non-negative integer, ord must answer each outpoint asked about, in order, and each inscription's details must be for the inscription asked about, with a number and a content type or none.
    Anything else fails the sync.
    A raw transaction must hash to the txid asked for, which the Esplora client checks itself (`transactionHex`), so no reader of one takes the server's word for it: a fee bump, a replacement Saffron cosigns, a site's PSBT, a backup found on chain, the relay filing one.
  - A broadcast or a lock change invalidates a running sync.
    Its result is never stored or returned, and its callers wait for a fresh sync instead.
    A lock is saved even when the sync after it fails; the sync shows its own error.
  - Activity lists the newest 50 transactions (`activityPageSize`), and **Load more** under the list adds 50 older ones each time, back to the wallet's first transaction.
    A read of an address's history lists 50, its mempool transactions first, then its newest confirmed ones (**Address history** above).
    That count can fall inside a block, so for an address with more confirmed transactions than its read lists, activity stops above the oldest block the read reaches: the list can be shorter but has no gaps.
    A read that lists none of its address's confirmed transactions sets no such limit, and those transactions are left out of the sync's list.
    The snapshot says whether the wallet has older transactions than it lists (`moreActivity`: the reads list more than the 50 shown, or one of them doesn't list its address's history whole), and **Load more** shows only then.
    When every confirmed transaction a read lists is in one block, the sync's list holds nothing confirmed in that block or below it, from any address, and **Load more** stands in place of **No transactions yet.**
  - **Load more** asks the service worker for the wallet's newest transactions, as many as the list holds and 50 more (`wallet.activity`, answered by `listActivity` in `background/services/activity-list.ts`).
    It builds the list as a sync does (`buildActivity`), from the reads of the active wallet's last sync since Saffron unlocked (`SyncResult.activitySource`; a sync runs first when there is none), so its first 50 are the sync's.
    To reach further back it reads the addresses the list stops at, those whose read ends at the highest block, a page of 5 further each (`addressChainPage`: the address's transactions in blocks after the last one read), and builds the list again, until it holds as many as asked or every address is read to its first transaction.
    An address whose read lists none of its confirmed transactions is read from the chain's newest.
    An address is read whole once its reads list as many confirmed transactions as its stats count, or a page comes back with fewer than 5.
    A page that lists a transaction the reads already list in a block, one an earlier page listed, or one twice itself is refused (**The Esplora server listed a transaction twice in an address's history.**), and so is a history that ends with fewer transactions in blocks than the address's stats count there (**The Esplora server listed fewer transactions of an address than it counts there.**): that address's pages start over at the next click.
    The count is of the ones the sync's read lists in a block and each one the pages listed, so one the read lists as unconfirmed counts once a page lists it in a block, as for the moment after a block when electrs holds it as both (`endsShort`).
    The pages are kept in the service worker's memory with the sync's read they go on from (`olderPages`), so the next **Load more** reads only what is new to it.
    A lock, a change of either server or Chrome stopping the service worker drops them, even if the next sync reuses the address's read.
    A sync that reuses its last read of the address keeps them, and so does one that reads the address again, as every sync does while one of its transactions waits, when the new read ends at the same transaction in a block and the pages left out no transaction the earlier read listed as unconfirmed (`takeOverOlderPages`).
    A read that ends elsewhere, as after another transaction arrived, starts them over, and so does one that lists none in a block, whose pages were read from the chain's newest.
    One list is read at a time, for the wallet that was active when it was asked: a list whose turn comes after a switch to another wallet is refused (**Saffron switched wallets. Try again.**).
    The popup keeps the answer for the wallet on screen while it is unlocked (`ui/stores/activity.ts`) and lists the last sync's transactions first, then the older ones the sync doesn't list (`listedActivity`), without a pending one only the older read lists, which was replaced or dropped since.
    While a read is under way the button turns the ring every waiting button shows and takes no click (`loading` on `Button`).
    A read that fails says why under the button, which asks again.
    One wallet's read doesn't hold up **Load more** on another, and an answer that comes after the page moved to another wallet is dropped.
    Closing the popup drops the older pages: Activity opens on the sync's 50.
    Known lows: an address paid many times in one block is read 5 transactions a request until the list passes that block, so **Load more** can take a while there; the older rows keep the confirmations their read counted until the next **Load more** reads them again; and when a sync lists 50 transactions and more arrived since the older ones were read, those between the two are missing until the next **Load more**.
  - Every wallet's last snapshot is kept while they fit together (section 13), so switching to a wallet synced before shows its balances at once while it syncs.
  - A wallet's first sync has no snapshot to show, so Home's tabs and Receive show the usual pulsing placeholders where their contents will be, with no message.
    To a screen reader they read "Syncing".
  - Sends are built from a sync less than 15 seconds old (`maximumSyncAgeMilliseconds` in `shared/sync-age.ts`), and start one otherwise.
    Home syncs when it opens and every 30 seconds while open; Send, Send inscription, Refresh, a fee bump's screen and Combine coins every 10 seconds, two thirds of that age, so Review rarely waits for a sync.
    Receive syncs when it opens and as often as those screens, so a payment shows soon after it is sent (`syncIntervals`).
    The sent screen syncs once, as it opens (section 4).
    A page out of sight, such as a Ledger tab left open, skips those turns, and syncs when it comes back into view if it skipped one.
- **Pending spends.** After a successful broadcast, Saffron records the spent outpoints for that wallet and network in session storage.
  For 30 minutes, syncs and sends leave them out, so a second send can't pick a coin Esplora still lists and replace the first transaction through RBF, and confirming a send reviewed before, Send's or a site's, refuses it once one of its coins is among them.
  Recording is best effort: once the transaction is out, the txid is returned either way.
  A broadcast someone else's transaction replaced gives its coins back sooner, as when a payer's fee bump drops the child that paid for their payment, or another buyer wins a purchase a site broadcast.
  When a sync finds Esplora listing one of these coins again, it asks Esplora for the transaction recorded as spending it, and if Esplora doesn't know it (a 404), every coin that transaction spent is released (`releaseReplacedSpends` in `background/services/pending-spends.ts`).
  It asks only once that broadcast is more than two minutes old (`replacedAfterMilliseconds`): right after a broadcast, one of several servers behind Esplora's name may not have heard of it yet, which looks the same, and releasing then would let the next send replace the user's own.
  Only a transaction whose coins Esplora lists again is asked about, so an ordinary sync makes no extra request, and an error answering fails the sync like any other read.
  A speed up or cancel records the coins again under its own txid, and the newest record of a coin names the transaction that spent it.
  Known low: the release trusts the one Esplora asked, so a server that lists a coin as unspent and doesn't know a broadcast still waiting elsewhere, more than two minutes after it, frees that coin for a send that would replace it; the record is kept for the browser session, so a browser restarted before such a server hears of the broadcast frees it at once.
- **Inscriptions.** Anyone can send a coin carrying thousands of inscriptions.
  - Saffron keeps the first 20 inscriptions ord reports on each coin, with the full count.
    The gallery says how many more aren't shown.
  - Inscription numbers and content types are kept from the last snapshot.
    Each sync fetches at most 200 new ones, in two requests, and the rest show by ID, after every numbered one (cursed inscriptions have negative numbers), until a later sync fetches them.
- **Collections and floor values.** Saffron groups a wallet's inscriptions by collection and values each group at its floor price, from a collections API of Saffron's own.
  Built are the API (`apps/api`), the protocol the two speak (`packages/chain/src/collections.ts`), the service worker's side, which asks the API and keeps what it answers with the snapshot, and the popup's: Home's Inscriptions tab, a collection's screen and the switch in Settings.
  The hosted API that mainnet builds will ask is planned ([roadmap.md](roadmap.md), Phase 6): a mainnet build names no API yet, so it asks none and shows no switch.
  - `GET /collections/<network>` answers the catalog: a `version`, `asOf` (when the API last read floors and sales, in Unix seconds), and each collection's `slug`, `name`, `floor` in SATS (null while nothing is listed) and `sales30d`, the sales of its inscriptions over the last 30 days.
  - `POST /collections/<network>/members` takes 1 to 100 inscriptions, each an `id` with the `parents` the wallet's own ord server lists for it (the first 8, as the ord client keeps them), and answers a `version` and, in the order asked, each one's collection slug or null.
    The API owns the rule that decides membership, so the wallet has none of its own.
    The body is sent as `text/plain`, which a browser posts to another origin without a preflight.
  - `version` changes whenever the answer about any inscription could, so a wallet knows when what it kept no longer holds.
  - The client (`readCollectionCatalog`, `readCollectionMembers`) reads through `serverAnswer` in `http.ts`, as the backup index's requests do: no HTTP cache, no redirect, 15 seconds, and Saffron's own words for every failure, never the server's.
    It reads a catalog to 4 MiB and a members answer to 64 KiB, checks every field (a slug is 1 to 64 of `a-z`, `0-9`, `_` and `-`; a name is at most 128 characters, none a control character or one that reorders text), refuses a catalog with a slug twice or a members answer that isn't as long as what was asked, and refuses requests answered from two versions.
  - A catalog whose `asOf` is more than an hour old is refused (`maximumFloorAgeSeconds`, `floorsAreCurrent`), so an old floor is never shown as a value.
  - **In the wallet** (`refreshCollections` in `background/services/collections.ts`, the operation `collections.refresh`).
    Saffron asks the API its build names for the network (`config/collections.ts`): none on mainnet until one is hosted, and the local one in the builds the tests run.
    With collections switched off it asks none (`Settings.collections`, on by default, set by `settings.setCollections`), and a read whose catalog is still being read as they are switched off names no inscription and keeps nothing.
    It asks for the active wallet, from the snapshot its last sync kept, and never inside a sync: a wallet syncs, sends and signs with the API down, and no failure of the API reaches a sync's error.
    A read is due while the snapshot has no answer, after a read that failed, 5 minutes after the last one (`refreshAfterMilliseconds`), and while an inscription whose parents are read hasn't been asked about; a wallet with no inscription asks nothing.
    A read takes the catalog, then asks about the inscriptions not yet asked about under the catalog's `version`, up to 1,000 a read (`maximumLookupsPerRead`), so with nothing new it is one request.
    An inscription's parents arrive with its number (**Inscriptions**, above), so one whose number isn't read yet waits, and counts as unchecked.
    Members answered from another version than the catalog's, or with a collection the catalog doesn't list, fail the read.
    One read runs at a time for a wallet and network, and a second request shares it, so an inscription a sync found meanwhile is asked about at the next request.
  - **What the snapshot keeps** (`WalletSnapshot.collections`, `SnapshotCollections` in `shared/wallet-types.ts`): the `version`, the catalog's `asOf`, when Saffron asked, each inscription's answer by ID, a group for each collection the wallet holds (its name, floor, `sales30d`, count and value), the groups' total, and how many inscriptions are unchecked.
    So a popup has the groups and values before any request.
    A sync builds its snapshot without them, and the store gives it what the snapshot before it kept, for the inscriptions the wallet still holds, counted and valued again (`carriedCollections`), in the turn that stores it.
    A read's answer is written onto the snapshot as it is by then (`updateCollections`), so a sync and a read never overwrite each other.
    A read that fails keeps what an earlier one answered and adds its reason (`failure`), in Saffron's own words, and the next request reads again.
    A lock, a removed wallet or changed endpoints while the API is read keep nothing of that read either.
    A read forgotten once its members requests have left lets the ones still waiting go out, up to 1,000 inscriptions in all, and keeps none of their answers.
    A read's answer is written without weighing the snapshots kept together, which a sync's store does (section 13), so the other snapshots stay until the next sync however much the answer adds.
  - **Value** (`shared/collection-value.ts`).
    A group's value is its floor times the inscriptions the wallet holds in it, and the total is the sum of the groups' values.
    A floor counts only when the collection has one and at least one of its inscriptions sold in the last 30 days (`floorCounts`): a floor is what a seller asks, and without a sale nothing says anyone pays near it.
    A group whose floor doesn't count has no value and adds nothing to the total.
  - **In the popup.** Home (for a wallet that holds inscriptions), its **Inscriptions** tab (`InscriptionsTab`), and a collection's screen ask for a read as they open and after every sync they see (`useCollections` in `ui/hooks/collections.ts`, `requestCollections` in `ui/stores/collections.ts`); whether one is due is the service worker's to say.
    Home, kept behind another screen (section 4, **Screens**), asks for none until it is back in front.
    Both draw from the snapshot, so the groups and values the last read left show before any request.
    Where the tab leaves out inscriptions on other protected addresses (section 6, **Home's inscriptions**), the groups are counted and valued again for the ones it lists (`listedCollections` in `ui/stores/inscriptions.ts`, with `carriedCollections`), so a row's count, a collection's screen and the total match the tiles.
    Each collection the wallet holds is a row (`CollectionRows`): the first of its inscriptions the wallet lists, its name, how many the wallet holds, and their value, or **No floor price** or **No sales in 30 days** where it has none.
    A row says **Payment** beside the count when one of its inscriptions is on a payment address, as that inscription's tile does (section 6), since the row stands for the tiles and what the API answers must not hide the mark.
    Over the rows, **Estimated floor value** shows the total (`CollectionBar`), and at its end, once the wallet holds two collections, the order menu: **Value**, which is the default and puts the groups with no value last, **Name** or **Count** (`sortCollections`), kept under `pageKeys.collectionSort`.
    The value is an estimate from what sellers ask, so it stands on the tab and never in the balance.
    While some inscriptions are unchecked, a line under the total says how many it leaves out.
    **Other inscriptions** heads the tiles of the inscriptions in no collection, and rows and tiles together draw the list's first 100 (`useFirstRows`).
    A row opens the collection's screen (`CollectionScreen`, the screen `collection`): **Inscriptions**, **Floor price**, **Sales in 30 days**, **Estimated value**, and the tiles of what the wallet holds of it.
    Once the wallet holds none of it, the screen says so.
    Floors more than an hour old when a page draws show as no value (`valuesAreCurrent`): the rows stay, the bar counts the collections, and a collection's screen leaves out its floor, sales and value.
    With no collection held, with collections switched off or with no answer kept, the tab is the grid of every inscription.
    After a read that failed it is that grid under a card, **Saffron couldn't read collections**, with the reason and **Try again** (`CollectionsErrorCard`), and nothing else in the popup changes.
    Settings has **Collections**, with **Group inscriptions** **On** or **Off** and a line that says what the API is sent, in a build that names an API for the network (`hasCollectionsApi`).
    Off, or on a network whose build names none, the pages request no read, the service worker asks nothing, and the popup shows nothing of what was kept, a failure's card included.
  - **The API** (`apps/api`) is a Cloudflare Worker that answers for one network, the one its `NETWORK` names, and 404 for the other and for every other path.
    One Durable Object per network (`CollectionIndex`, with SQLite storage) keeps the collections, each gallery's items, and the floors and sales, caches the serialized catalog JSON in memory (invalidated in `commit`), and reads them again on an alarm that the first request sets.
    It answers any origin (`Access-Control-Allow-Origin: *`), since the list is public and what a wallet asks about is its own, and every answer carries `Cache-Control: no-store`, `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`, `Referrer-Policy: no-referrer` and `X-Content-Type-Options: nosniff`, a 404 too.
    Until it has read everything once, both paths answer 503 with `{"error": "The collections aren't read yet."}`.
    A members request over 128 KiB gets 413 and one that isn't 1 to 100 well-formed inscriptions 400; answering one writes nothing.
  - **The curated list.** The collections are `collections.json` of [TheWizardsOfOrd/ordinals-collections](https://github.com/TheWizardsOfOrd/ordinals-collections) (`curatedListUrl` in `apps/api/src/catalog.ts`), read every 10 minutes (`REFRESH_SECONDS`) with `If-None-Match`, so an unchanged list is a 304.
    An entry is a `parent` collection, whose members are the children of the parent inscriptions it lists, a `gallery`, whose members are the items its gallery inscription lists, or a `multi_gallery`, with several galleries.
    `parseCuratedList` checks every entry (a slug and a name as the protocol allows them, 1 to 100 inscription IDs, no slug twice), and one bad entry refuses the whole list, since a list read in part would drop collections without a word; the list in use stays.
    A list with no collection is refused the same way, and so is one with more than 2,400 (`maximumCuratedCollections`), which is as many as one round can read the floors of.
  - **Galleries.** ord lists an inscription's parents but can't say which galleries list it, so the API reads each gallery inscription from ord (`properties.gallery` of `GET /inscription/<id>`, `galleryItemsOf` in `src/galleries.ts`) and keeps its items.
    It reads each once, since an inscription never changes: up to 25 a round, a round every 2 seconds while some are left, each answer to 16 MiB and within 15 seconds.
    A gallery ord lists no items for, or lists something that isn't an inscription for, is an error, never an empty collection, and the rest wait for the next round.
    ord is the network's built-in server unless `ORD_URL` names another.
  - **Membership** (`membersOf` in `src/membership.ts`).
    An inscription belongs to a collection that lists one of the parents sent with it, or that lists a gallery it is an item of.
    When several claim it, a parent collection comes before a gallery and a gallery before a `multi_gallery` (the order of `curatedKinds`), and among equals the slug that sorts first (`pickCollection`).
    `version` is the first 32 hex characters of SHA-256 over `membershipRuleVersion` and the hash of the list in use (`versionOf`), so it changes with either.
  - **Floors and sales** come from ord.net's API (`marketApiUrl` in `src/market.ts`), which answers only with a key.
    The key is the Worker's secret `MARKET_API_KEY`, sent as a bearer token; no wallet is sent it, and no error or log holds it.
    The API reads ord.net's feed of all sales newest first, 100 a page (`GET /sales`), until a page holds a sale it already keeps, a sale older than 30 days, or the feed's end, then every collection's floor, 100 slugs a request (`GET /collection-stats/floors`, up to 4 batches at a time).
    A collection ord.net doesn't know has no floor, and a floor that isn't a whole number of SATS, or is more than every bitcoin, refuses the read (`isCollectionFloor`).
    The feed holds every sale ord.net knows, so a sale of an inscription in no collection, or in one whose slug the list could never hold, is kept as a sale in none; a sale with no ID or no time, or with a collection described any other way than by a slug, refuses the page.
    ord.net allows 30 reads a minute, so a round makes at most 25 (`maximumMarketReadsPerRound`), and a first read of 30 days of sales that needs more goes on from the cursor it kept, a round every 70 seconds (`MARKET_PACE_SECONDS`).
    A cursor ord.net no longer takes (a 400) drops what that pass read, and the next pass starts over.
    `sales30d` is the number of kept sales under the collection's slug that are less than 30 days old.
    A month of sales is far more rows than the list has collections, and the object answers nothing while a statement runs, so the count, the expiry sweep (`sales_by_sold_at`) and the lookup of a page's sales find their rows by an index (`countSalesStatement` and `keptSalesStatement` in `src/schema.ts`, whose plans `schema.test.ts` checks).
  - **One list at a time.** A new list is staged, and applied only once every gallery it lists is indexed, in the one transaction that also writes the floors and sales just read and `asOf` (`commit` in `src/collection-index.ts`).
    So a catalog and the answers about members always come from one list, and each floor from the read `asOf` names.
  - **Failures.** The list, the galleries and the market each fail on their own: the round logs the step and its error, and nothing is tried twice in a round.
    The list and the market are due again a refresh later, and the galleries left are read in the next round.
    The API goes on answering what it last wrote, with its true `asOf`, and it is the wallet that refuses floors more than an hour old.
  - **What the API learns.** A members request holds the IDs of inscriptions and of their parents, and arrives from the wallet's IP address: enough to link the inscriptions of one wallet.
    The API keeps none of it: it logs no request (`invocation_logs` is off in `wrangler.jsonc`), no answer repeats what was asked, and a lookup writes nothing.
    Nothing it answers can be checked against the chain, so a wallet may only label and value what it already shows with it, never decide what it holds or may spend.
  - **Running it.** `pnpm --filter @saffron/api dev` runs the API for regtest on `http://127.0.0.1:8789` (`scripts/dev.sh`), reading its galleries from the regtest ord.
    Regtest has no curated list and no market, so the run reads both from fakes that `pnpm --filter @saffron/api dev:fakes` serves on 8790 (`test/serve-fakes.ts`): the ones the API's tests use (`test/fakes.ts`), which ask for the key, allow 30 reads a window and page sales as ord.net does, and take what they serve from `PUT /control`.
    They start with one collection that holds nothing, since the API refuses an empty list and answers 503 until it has read one, and count the market's 30 reads over 2 seconds, as often as this API reads.
    `pnpm test:e2e` starts both (`playwright.config.ts`), and `e2e/collections.spec.ts` lists the children of a parent it inscribes (`infra/regtest/scripts/inscribe-child.sh`) as a collection under a slug of its own, since the API keeps what it read between runs (`apps/api/.wrangler/regtest`) and the fakes don't.
    `pnpm --filter @saffron/api deploy:worker` deploys the mainnet API.
    A first deploy takes the key from a file kept out of the repository, `deploy:worker --secrets-file <file>` with the line `MARKET_API_KEY=<key>`, and later ones keep it; `secrets.required` in `wrangler.jsonc` stops a deploy without it.
    It needs the Workers Paid plan: a round reads up to 51 addresses where the Free plan allows 50, and indexing mainnet's galleries writes several hundred thousand rows where the Free plan allows 100,000 a day.
    No request to the API is rate limited yet (planned, before a hosted one is named in a build).
- **Lost broadcasts.** If a broadcast fails or its response is lost, Saffron asks Esplora for the transaction, and treats it as sent if what comes back has the same txid.
  Only an HTTP 400 carrying Esplora's `sendrawtransaction RPC error:` counts as a refusal.
  A timeout, a rate limit or a generic HTTP 400 leaves the outcome unknown.
  Common refusals read as plain sentences (`rejectionMessage` in core), covering a fee below the relay minimum or the mempool's, a replacement that doesn't pay enough more, coins already spent or in a transaction that may not be replaced, a timelock not reached, a coinbase not mature, too long an unconfirmed chain, a fee above the node's maximum, dust, and a failed script.
  Any other refusal shows the user what the node gave, and a site only `-1003` (**Privacy**, above).
  A failure that isn't a refusal leaves it unknown whether the node took the transaction: no answer at all, as when the request times out or the connection drops after the server took it, a 5xx or a redirect from a server or proxy in front of Esplora, or a 200 whose body isn't the transaction's txid, such as a proxy's page, which the client refuses (`broadcast` in `packages/chain/src/esplora.ts`).
  Then the error says it may have gone out and where to look before sending it again (`UnknownBroadcastError` in core, with each caller's words): "This may have gone out, though the server didn't say so. Check Activity in Saffron before sending it again." on Review and in a site's windows, and in the portal "Check again before making a new proposal for it." on a proposal and "Check again before paying again." on a backup's reveal.
  Confirming the same send again is safe, since it is the same transaction, but building it again would pay the recipient twice.
  So once a send's broadcast got no answer, no refusal of confirming it again says to build it again.
  Confirming again may find it stale, most likely because it went out: a sync that saw it marks its change address used.
  A stale review's refusal ends "Review it again." or "Reject this request, then ask the site again.", and every refusal that confirming or an approval's action throws and that ends so is a `StaleReviewError` (`services/stale-review.ts`): a stale plan's, a coin locked meanwhile, a wallet switched under a site's window.
  After an unanswered broadcast it says instead, again, that it may have gone out and where to look: the popup keeps the plan's ID and those words in session storage until a lock, or until another send's broadcast goes unanswered (`unansweredPlan`, `refusePlan` in `services/send.ts`), and a site's window keeps them with its request (`approve` in `provider/approvals.ts`).
  A site hears it as `-1005`, never as the user's rejection (section 11), and the portal keeps a backup's reveal key on it (**Backup on chain** in section 10).
  Saffron never retries.

## 8. UTXO protection and coin control

### Default rule

- **Ordinals address: protected.** Every UTXO there is protected, whatever it holds: inscriptions or plain SATS.
  Automatic coin selection never uses it.
- **Payment addresses: spendable.** UTXOs there are spendable by default, even if ord reports an inscription on one.
  The review warns where those inscriptions would go.
- **User locks.** The user can lock any UTXO at any address.
  A locked UTXO is protected exactly like an ordinals-address UTXO until the user unlocks it.
- **Single-address wallets.** The one address serves both purposes, so protecting all of it would leave nothing to spend.
  Instead, UTXOs holding inscriptions are protected by default.
  Everything else is spendable, and user locks work the same way.
- **Miniscript wallets.** Both rules apply: the ordinals address (receive index 0) is protected, and so is a UTXO holding inscriptions at any other index, since cosigners' wallets may receive them anywhere.
- **Runes: not supported.** Saffron doesn't read, show or protect runes, and no rule here knows a coin that carries them.
  Such a coin is whatever it otherwise is, protected at the ordinals address and plain bitcoin at a payment address, where a send, **Max**, a fee bump, **Combine coins**, a portal's proposal and a site's `getBitcoinUtxos` and PSBTs take it like any other, with no warning, and its runes move or burn as the outputs happen to fall.
  Whoever holds runes keeps them in another wallet.
  Only a marketplace package reads the rune balances ord reports, to keep known ones out of its funding coins and name them in its review (section 11); that guards the package, and makes no rune a thing Saffron holds.

### What ord reports (display and review)

ord reports each confirmed coin's inscriptions.
The gallery, the send review, a coin row's square and the default protection in single-address wallets use those directly.
A coin ord hasn't indexed yet (every unconfirmed coin, or a mined one ord hasn't reached) counts as pending and shows **Pending**.

### Spend gate

One function in `packages/core`, `isSpendable(utxo, context, feeRate)`, is the only way a UTXO reaches a send, whether automatic coin selection or the user's own picks choose it; `spendProblem` says which check failed.
Coins a pending spend has claimed never get that far: syncs and sends leave them out first (section 7).
It admits a UTXO only when all of these hold:

- it isn't protected, unless the user picked it by hand and confirmed it (the context's `confirmedOutpoints`, which automatic selection never sets):
  - it isn't at the ordinals address (lane-based wallets),
  - the user hasn't locked it,
  - in single-address and miniscript wallets, it carries no inscriptions,
- it holds at least the dust limit of its own output type, Bitcoin Core's thresholds at its default dust relay fee (294 SATS for P2WPKH, 330 for P2TR and P2WSH, 540 for P2SH, 546 for P2PKH; `isDust`), so change at the limit stays spendable, unless the user picked it by hand (`pickedOutpoints`),
- it's confirmed and ord has indexed it, your own change included, and a coinbase coin has 100 confirmations (known only when its transaction is among the 50 its address's history read lists), unless the user picked it by hand and confirmed it as pending (`confirmedPendingOutpoints`); that confirmation is apart from a protected coin's, so a pending coin that turns out protected once ord indexes it is refused until the user confirms it again,
- in miniscript wallets, the send's spend path is open for it, for a transaction entering the next block (`isUnlocked`; core's `utxos/timelocks.ts` reads the lock values):
  - a relative lock in blocks: the coin has at least that many confirmations;
  - a relative lock in time (BIP68's flag, 512-second units): the tip's median time past is at least that long after the coin's lock start;
  - an absolute lock at a height: the tip has reached it;
  - an absolute lock at a date (500,000,000 and up): the tip's median time past is beyond it (BIP113),
- it's worth more than the fee to spend it at the send's fee rate, unless the user picked it by hand (`pickedOutpoints`).

Home splits the balance into available, pending (unconfirmed, a coinbase coin too young to spend, or not indexed by ord yet) and protected.
It shows them under the total, a cell each, pending and protected only while there is some, and none of them while all of the total is available (`BalanceSummary`).
A protected coin counts as protected whatever its value.
Dust that isn't protected counts toward the total only, confirmed or not, since automatic selection never picks it, so a total with dust in it shows what is available under it even with nothing pending or protected.
The gate, the balances and the coin list's Pending badge share core's `isPending` and `isDust`, and the snapshot carries each coin's `pending` flag, so the popup never re-derives them.
A send's fee rate must be between 0.001 and 5,000 sat/vB (`isValidFeeRate` in core), checked in the popup and again in the service worker.
Among spendable coins, a send uses coins without inscriptions first, and coins carrying inscriptions only when those don't cover the amount.
The fee coins of an inscription send follow the same order, and **Max** sends every spendable coin.
Send shows the recipient and amount together (see **Send forms** below).
With **Max** on, Send's Amount shows what the recipient would get at the chosen fee rate.
Editing the field turns **Max** off and keeps the edit, while pressing **Max** again brings back the amount entered before selecting it.
The placeholder reads **Maximum** while Send waits for a valid recipient, a fee rate, a spend path if needed, and at least one coin when choosing inputs by hand.
The service worker works it out from the coins Review would spend, less the fee (`maximumBitcoinSend` in `background/services/send-plans.ts`, core's `maximumSend`), from the sync a send uses and nothing more, and the form asks again when the recipient, the rate, the spend path, the picks or a sync changes (`useMaximumAmount` in `ui/hooks/maximum-amount.ts`).
A maximum that can't be worked out, such as coins that don't cover the fee or a pick Review would refuse, says why under the field.
While **Max** stays selected, Review builds the send from `max` and shows the amount calculated for that transaction.
The field and its **Max** button are `AmountInput` in `packages/ui`, which the portal's proposal form shows too.

### Coin control (Phase 1)

- **UTXO list** per wallet.
  A wallet with an ordinals address lists its payment coins (receive and change) first, and **Payment N** / **Protected N** switches to the ordinals address's coins; it starts on Payment each time the popup opens.
  A single-address wallet lists every coin together.
  An icon at the right end of the **Payment N** / **Protected N** row, or beside the coins' count in a single-address wallet, there only while the wallet holds two coins or more, opens the order menu (`CoinSortMenu`).
  It sorts them newest first (by confirmations, so pending coins lead), oldest, largest or smallest, with a check by the order in use, and the pages' localStorage keeps the choice (`laneOf` and `sortCoins` in `ui/format/coin-order.ts`).
  Each row is one fixed height: first a square for what the coin holds (a drawn bitcoin mark in saffron for bitcoin; for inscriptions, the first one's image, or its kind of content, like TXT or HTML, in violet), then what tells the coin apart, its label, else what it holds where coins share an address, on an ordinals address and in single-address wallets (the first inscription with how many more beside it, or **Plain bitcoin** on an ordinals address), else its address, with a lock icon when the user locked it; on the right its amount to the sat, the zeros that only pad it faded, so amounts line up.
  A line under the title says only what else matters: the inscriptions on a payment coin, **Protected** for a payment coin Send keeps for what it holds (every coin on the ordinals address is kept, so its list doesn't say so), **Pending** (unconfirmed, or not yet indexed by ord), when another spend path can move it, and last a labelled payment coin's address (`summarizeCoin` in `ui/format/coin-summary.ts`).
  The line doesn't wrap, so the address is the part that gives way first, cut short with an ellipsis, and never pushes out what the coin holds (`CoinNotes` in `ui/components/coin-row.tsx`).
  Known low: notes too long for the line without the address are still cut at its end, as a payment coin's inscriptions, **Protected** and a spend path's note together can be; the coin's sheet shows them all.
  Tapping a row opens the coin's sheet: the coin's square and the amount, with a lock icon beside it when the user locked the coin, and under it what it holds when the sheet lists no inscriptions, **Protected** and **Pending** (`sheetNotes`); then the address shortened with a copy icon, the short outpoint (a link to its output on mempool.space, see **Explorer links**), the inscriptions ord reports on it (each opens its page; past the 20 a coin keeps, it says how many more aren't shown), its label, when another spend path can move it, and **Lock coin** for a coin nothing else protects, or **Unlock coin** for one the user locked.
  Send's coin list shows the same rows on the page's canvas, with **Change** on change coins and under each amount the coin's short outpoint (`1a2b3c4d…:0`, the name refusals use), where a long label or address can't push it out of the row.
- **Lock and unlock** a coin from its sheet.
  Only a coin no rule protects can be locked: one on the ordinals address, or a miniscript coin with inscriptions, is kept out of sends already.
  Locks are stored in the wallet's encrypted metadata, and changing one drops any send under review.
  A send from the popup or a site checks for newly locked coins both when confirming the plan and after signing, just before broadcast (`confirmableWallet` and `confirmPlan`).
  It spares the coins a plan may spend locked: those the user picked and confirmed, an inscription's coin they asked to send, and those the send a bump replaces already spends (`confirmedOutpoints`).
  Backups don't carry them; BIP329 export writing them as `spendable: false` is planned (roadmap, After launch).
- **Labels.** The sheet's **Add label** (or the label itself) edits the coin's label in place, up to 100 characters (`maximumCoinLabelLength`), and **Remove** clears it.
  Labels live in the encrypted wallet state per wallet and network, by outpoint, kept after the coin is spent, and reach the popup in `app.state`, not the snapshot, so saving one reads no chain.
  Another open popup or side panel shows the change when it next reads the app state.
  BIP329 export of labels is planned for after launch (roadmap).
- **Explorer links.** A coin's outpoint in its sheet, a transaction's ID in its Activity sheet, the transaction ID on the sent screen, and a broadcast proposal's in the portal open on mempool.space in a new tab (`transactionUrl` and `outputUrl` in `packages/ui/src/format/explorer.ts`, shown by `ExplorerLink` or `ExplorerIconLink`; a coin opens its transaction at that output, `#vout=N`).
  Nothing is fetched until the user clicks, and then mempool.space learns that transaction.
  Regtest has no public explorer, so there the IDs are plain text.
- **Send forms.** Send bitcoin shows **Recipient address**, **Amount (BTC)**, the spend path and its secrets for a miniscript wallet, **Network fee**, and **Coins** on one page.
  Both send forms check the recipient against the wallet's network with core's `parseAddress` and show an address error after a paste or when the user leaves the field (`useRecipientInput`).
  An inscription's form shows its thumbnail, number or shortened ID, and postage in SATS above the recipient.
  When several inscriptions share the coin, the form says how many go to the recipient.
  Both forms offer **Slow**, **Normal**, **Fast** and **Custom** side by side.
  **Custom** turns into an editor in its place, starting with the last custom rate or the selected estimate.
  Enter or leaving a valid field finishes the edit, Escape restores the previous choice, and an invalid rate keeps **Review** disabled.
  Review shows the plan the service worker built at the chosen rate.
- **Manual input selection** in Send.
  The **Coins** row shows **Automatic** or the selected count and opens **Choose coins**.
  The page lists the first 100 coins and offers **Show all N** for longer lists.
  Every coin's checkbox is ready to pick at once, with a flat fill behind picked rows and no separate mode switch.
  The footer shows Send's target amount (or **Max**) beside the picked total, warns when the picks fall short of the amount or leave nothing for the fee, and offers **Clear** once a coin is picked.
  **Use 1 coin** (or the selected count) applies those inputs, clearing back to none after an earlier manual selection offers **Use automatic selection** to return selection to the wallet, and Back discards edits.
  Each returns focus to **Coins** on the filled form.
  A wallet with a protected coin lists the others first, and a segmented **Available N** / **Protected N** switch (`Tabs` in `packages/ui`) moves to the ones a rule or the user's lock keeps (`sendGroupOf` in `ui/format/coin-order.ts`); it opens on Available each time Send opens, and a wallet with nothing protected lists every coin together under their count.
  The order menu is the Coins tab's (`CoinSortMenu`), in the row under the switch (or beside the count when ungrouped), and starts on largest first each time, where the fewest coins cover an amount.
  A tab's dot gives way to a tick while one of its coins is picked, so a pick in the tab out of view still shows.
  The switch and its sort row stay pinned at the top edge of the page while the list scrolls.
  The send spends exactly the picked coins: an amount sends change back as usual, **Max** sends everything picked less the fee, which Amount shows, and picks that don't cover the amount and fee are refused rather than topped up.
  Picking a protected coin (ordinals address, user lock, or inscriptions in single-address and miniscript wallets) opens a sheet that says why Send keeps it, lists the inscriptions ord reports on it (the 20 a coin keeps, and how many more), and warns that spending it can send them to the recipient; only **Spend this coin** picks it.
  Picking a pending coin opens the same sheet (`KeptCoinSheet`; `needsPickSheet` says which coins open it), which says that ord can't say what it holds yet, and that spending it can send inscriptions it holds to the recipient or to the fee; a protected coin that is pending gets both.
  The sheet shows the coin as the latest snapshot has it, so one that a sync changes while the sheet is open is confirmed as what it is by then, and the sheet closes on one that left the wallet or needs no sheet any more.
  The service worker reads the picks against its own coins and passes each through `isSpendable` with the picked outpoints as `pickedOutpoints` and the confirmed ones as `confirmedOutpoints` and `confirmedPendingOutpoints`, so dust and coins worth less than their input fee may be spent when picked by hand (every output created still meets its own dust limit), while a pick that is timelocked on the path, or protected or pending without its own confirmation, is refused, naming the coin by its short outpoint and the reason (`pickedCoins` in `background/services/coin-picks.ts`).
  A picked coin that leaves the wallet drops out of the picks, and Send says so until the user changes them; one that leaves between Review and the service worker's check refuses the send.
  Coins carrying inscriptions go first among the inputs, then pending ones, which may carry inscriptions nobody knows of yet, since the last input's tail pays the fee.
  Review says the inputs were picked, and that coins it spends carry inscriptions.
  It warns of pending coins among the inputs too, whose inscriptions, if any, may go to the recipient or to the fee: those with SATS that reach the fee or an address that isn't the wallet's (`PreviewInput.pendingLeaves`, from core's `inputsLeaving`), so a bump that returns such a coin whole to the wallet says nothing of it.
  A send that spends an unconfirmed coin confirms only after the transaction that pays that coin, and goes with it if that one is replaced.
  A path with a relative lock still refuses an unconfirmed pick, which has no confirmations to count.
  Known low: a coinbase coin too young to spend counts as pending, so it can be picked and confirmed like one, and the node then refuses the send at broadcast.
  Known low: a protected coin confirmed while pending keeps that confirmation once ord indexes it, so what it then holds shows in Review, not in a sheet.
  Known low: Activity shows such a send's own fee rate while the transaction paying its coin waits, though a block weighs the two together and Speed up prices them so.

### Sat-flow simulator

The simulator traces SATS first-in-first-out from inputs to outputs, and finds whether the SATS of each coin carrying inscriptions all land in one output, split across several, or partly pay the fee.
It walks the inputs and outputs once in transaction order, and a site’s PSBT review uses the same ranges to check inscription risks and show where each inscription lands.
Saffron runs it on every transaction it builds, when the send is built and again as an assertion before signing, and the review warns about what it finds.
It runs on sites' PSBTs too, for every signature that commits to the whole transaction (section 12, Approval-time review).

- **Hard block.** A send is refused when an inscription on a protected UTXO could be burned as fee or split across outputs, or when any sat of the coin an inscription send moves would miss the recipient's output.
  With coins picked by hand, a coin the user locked counts as protected here too (the builders never see locks, so the picks are checked again with them), and the refusal says in plain words that a protected coin the user picked carries an inscription the send would split or pay as fee.
- **Warning only.** For an inscription on an unprotected payment UTXO, the review shows a warning instead, before what the send costs (section 12, What Review shows first).

**Transaction builders** (phase 1):

- `buildBitcoinSend`: largest-first coin selection with dust-aware change, RBF signaled, fresh change.
  The amount must reach the recipient address type's dust limit, and change below its own address type's limit goes to the fee.
  A payment coin carrying inscriptions is spent only when the others fall short (`preferCleanCoins` in `apps/extension/src/background/services/coin-preference.ts`).
- **Fee bump rules** (Phase 5).
  Only confirmed plain bitcoin pays a bump's fee or joins a consolidation (`isPlainCoin`): no coin a rule protects, none with inscriptions, none unconfirmed.
  A coin that may carry assets (`mayCarryAssets`: protected, with inscriptions, unconfirmed, or not indexed, whose assets nobody knows yet) keeps every sat where the transaction it replaces put it, or lands whole at the start of one output: the plan carries each such coin's placement (`placementsOf`, `wholePlacement` in `packages/core/src/transactions/placements.ts`), and `createPlan` and signing both refuse a transaction that moves one, even into the fee.
  `createPlan` checks placements before sat flow, the stricter rule first, so a bump that breaks one hears it and can add a plain coin.
  A replacement pays the fee it replaces plus 1 sat/vB of its own size, at a higher rate counted in whole SATS per 1,000 vB, as older Bitcoin Core nodes round it (`outbids`, `replacementFee`), and a child pays so it and its parent pay the rate together, at least 1 sat/vB of its own size (`childFee`), in `packages/core/src/transactions/replacement.ts`; 1 sat/vB (`relayFeeRate`) is Bitcoin Core's relay default before 29.1 lowered it, so a bump relays on old nodes and new.
  Coin selection takes a fee for a size (`feeFor`) where a rate alone doesn't say it.
  A rate, and a child's together with its parent, as a block weighs them, come from `feeRateOf` and `packageOf` there too.
  A lock names an outpoint, which a bump moves: a replacement takes over every output and a child spends its coin.
  So a replacement of a send with an output the user locked, or a child of a locked coin, is refused until the user unlocks it (`requireUnlocked` in `services/fee-bumps.ts`).
- **Speed up and Cancel** (Phase 5).
  Saffron replaces only the sends it built: each broadcast of its own (Send, Send inscription, Refresh, a site's `sendBitcoin` or `sendInscription`, and the bumps themselves) goes into the account state's `sent`, with the output that pays its change, always the last, its newest 100 (`recordSent` in `services/send.ts`).
  A transaction that merely spends the wallet's coins may be a site's PSBT or another app's on the same keys, so it isn't Saffron's to rebuild.
  The Activity sheet of a pending send in `sent` offers Speed up, and Cancel too when the send pays anyone outside the wallet: one paying only the wallet, such as a consolidation or a child, has nothing to take back (`canCancel` in `services/snapshot.ts`, which the planner applies again).
  One such send does: a send whose fee took SATS of a coin that may carry assets, as moving plain bitcoin off the ordinals address to the wallet's own address does, or sending a pending coin with no plain coin picked beside it.
  No faster fee keeps those SATS where they are, so Speed up refuses it (below) and only a cancel, which returns that coin whole and so pays its fee from other plain bitcoin, replaces it; a wallet with none waits for a block.
  Its `sent` entry says so from the plan that was signed (`feeTookAssetSats` in core, with the coins locked then), and Cancel is offered for it too.
  Its sheet and the bump's screen show the rate the send pays (`ActivityEntry.bump`).
  For a child, while its parent waits, that is the rate of the two together (`withParent`, from `SentTransaction.paysFor`): a block weighs them that way, and a bump of the child picks that rate.
  The sheet opens the bump's screen (`BumpScreen`), which anchors the pending transaction in a compact summary card (direction, amount, shortened ID, **With parent** tag when applicable and its current rate in an amber badge) over a **New fee rate** card pre-filled above what the transaction pays, with step buttons, presets that adapt between mempool tiers (**Slow** / **Normal** / **Fast** / **Urgent**) and relative steps (**+1** to **+10** when estimates sit below the bump floor), and a miniscript spend path when needed, then **Review**.
  Rates at or below what the transaction already pays disable **Review** inline before any chain read, and **Cancel send** adds a one-line warning that the original send may still confirm first.
  The planner (`services/fee-bumps.ts`) reads the send from Esplora: it must still be in the mempool and pay only addresses, and none of its outputs may be spent yet (`services/stuck-transactions.ts`, `readBumpedTransaction` in core).
  Each of its inputs must be the wallet's coin, read as it was before the send spent it (`readReplacedCoins` in `services/sync.ts`); a miniscript path must be open for every one.
  What the send paid comes from the values of its coins, which its signatures commit to, never from Esplora's figure (`paidBy` in core).
  Only its size is Esplora's: the txid doesn't cover witnesses, so a server that strips them makes the send look to pay up to about two thirds more per vbyte than it does, and the replacement pays to beat that.
  A send that spends an unconfirmed coin keeps paying for that one parent, and more than one, or a parent with unconfirmed parents of its own, is refused.
  Speed up spends the same coins in the same order and pays every output but change the same; change pays the extra, then plain coins added after the others (`buildSpeedUp` in `packages/core/src/transactions/fee-bumps.ts`).
  Its change goes to the address the send it replaces paid its change, once a sync found that address used (`keptChange` in `services/fee-bumps.ts`): only one of the two confirms, so the address is still paid once, and the speed up takes no change index, where a fresh one for every bump would walk the wallet's change past the gap a restore scans.
  So confirming doesn't ask that its change index is still the next one (`PendingPlan.keepsChange`), and a Ledger is shown the output as change at that index.
  A send that paid no change, or whose change address no sync has found yet, gets the next free one, as any send does.
  When shrinking change would move SATS that reached it from a coin that may carry assets, plain coins join after the others, largest first, until they pay the extra and change keeps those SATS.
  `protectedChange` finds the end of the last stretch of those SATS in change, including its offset.
  `selectCoins` walks the sorted pool once, counting change below dust as zero, and the finished plan still checks every placement.
  That change grows by the added coins, so a known inscription there sits on more bitcoin.
  This is a known low, reachable only from a send that put it in change already.
  When such a coin paid part of the fee, as a locked coin picked by hand can, or plain coins run out before change keeps its SATS, a faster fee would move them, so Speed up is refused and points to Cancel.
  Cancel sends each coin that may carry assets whole to the ordinals address, the primary of a wallet that lists several (section 6), one output each, and the rest, less the fee, to fresh change (`buildCancel`); a coin below the ordinals address's dust limit is refused.
  Either refuses a plan with any sat-flow warning.
  Its review skips the address book and recipient acknowledgment because it pays the original recipients or the wallet.
  The review of a bitcoin send's speed up warns again of the inscriptions that the send spends, since it pays them to the same recipient; a cancel's review says which coins it returns whole.
  For a replaced child it shows both rates together with the parent (`BumpPreview.packageFeeRate`).
  The pending plan names the send it replaces, so confirming accepts that send's coins as spent by it alone, and the replaced send stays in `sent` marked replaced: Esplora can list it a moment after its replacement, and Activity then offers it no bump, where it would otherwise look like a transaction paying the wallet.
  A Ledger shows every output to the wallet's own addresses but change as a payment, such as a cancel's outputs to the ordinals address or a child's coin going back, since Saffron names only change to it; the review labels each one (`PreviewOutput.own`) and says so.
  Known lows: `sent` keeps its newest 100, so a replaced send's mark can drop out while Esplora still lists it, after 100 sends with it waiting; a bump is offered for a send whose outputs another transaction already spends, or with an output the user locked, or for a send of everything once no plain coin is left to pay Speed up (Cancel still works where it is offered, unless it returns a coin whole, which takes other plain bitcoin to pay its fee), which Review then refuses, as it does a Speed up that points to Cancel for a send to the wallet whose protected coin's SATS reached change, not the fee, where Cancel isn't offered and a lower rate works, and locks are checked when the plan is built, not again at confirm; and when the send's own coins cover the fee only by dropping change too small to keep, Review says the bump would spend everything on fees, where a higher rate adds a plain coin and works.
- **CPFP** (Phase 5).
  The Activity sheet of a pending transaction that pays the wallet, and that Saffron didn't build, offers Speed up with a child while a coin it pays the wallet, other than to change and not locked, is unspent, and a path the seed completes alone is open now both for that coin and for plain coins that pay the fee (`speedUp: 'child'`, `bumpCoins` in `services/sync.ts`), so never along a relative lock or an absolute one not yet reached; once a child spends it, the child's own sheet offers the bump.
  The child spends the wallet's first unspent output of it neither on a change address nor locked, and plain coins pay so the two pay the chosen rate together (`childFee`); the rate must be above what the transaction pays.
  Nobody knows an unconfirmed coin's assets yet, so it goes back whole as output 0, change last, never merged with other bitcoin (`buildChild` in core, `planChild` in `services/fee-bumps.ts`).
  A payment address is paid once, so a coin that came to a receive address goes to fresh change and the child's change to the change address after it; a coin on the ordinals address, or a single-address wallet's one address, goes back there, the only address its coins have (`childTargets`).
  Confirming checks that each of those change indexes is still the next free one after the one before, and reserves the last the child pays after broadcast (`PendingPlan.returnIndex`, `takenChangeIndexes` in `services/send.ts`).
  Only a send of the wallet's own pays its change, so a transaction paying only the wallet's change is refused (`canPayForParent`); such a transaction, a portal one say, is bumped where it was built.
  So is a coin the user locked (fee bump rules above).
  The transaction must be in the mempool, not be version 3 (TRUC), whose child would have to be too, and spend only confirmed coins (`requireConfirmedInputs`); its outputs may pay anything, one that pays no address included.
  A miniscript path must be open for the unconfirmed coin, so a path with a relative lock can't.
  Its review shows the rate the child pays itself and the rate the two pay together, and the child goes into `sent`, so it can be sped up in turn, still paying for its parent.
  The pending plan names the parent it pays for (`paysFor`, a speed up of a child too), and confirming refuses once a block has taken it, since the extra fee would buy nothing.
  Known lows: the parent's fee and size are Esplora's, since its coins aren't the wallet's and its txid doesn't cover its witnesses, so a lying server can make a child pay more or less than the rate needs, which only the child's own fee and rate on the review show; a child is offered for a transaction that waits on unconfirmed ones of its own, or a version 3 one, which Review then refuses; a transaction paying the wallet two coins can get a second child, which pays the parent's share again; and a child is offered while any plain coin is open, even one too small to pay, which Review then says.
- **Consolidate** (Phase 5).
  Coins' **Combine coins**, shown with two or more plain payment coins along a path the seed completes alone (`SnapshotUtxo.plain`, from `isPlainCoin` and `bumpCoins`, open now along that path), combines every coin Send can spend along the path at the rate picked that is plain bitcoin, at least two, into one output at the next change address (the one address of a single-address wallet), which a Ledger sees as change (`buildConsolidation` in core, `planConsolidation` in `services/fee-bumps.ts`).
  Coins with inscriptions, on the ordinals address, locked or pending stay apart.
  A total that leaves less than dust once the fee is paid is refused.
  The button counts plain coins only, so the rate and path picked can leave fewer than two worth spending, which Review then says.
  Known low: every plain coin goes in with no cap on size, so a wallet of some 1,500 of them would build one too large to relay, as would a send or a **Max** that needs that many, which the node refuses at broadcast.
  Its review shows how many coins it combines, and it goes into `sent` like any send of Saffron's, offering Speed up but not Cancel.
  A bump's screen and Combine coins list only the paths the seed completes alone; with none, they say so (`noSoloBumpMessage`), since the portal bumps only its own proposals and combines nothing.
  A Cancel review's button that drops it reads Back, so it isn't taken for the cancel, and a single-address wallet's cancel names its one address rather than an ordinals address.
- `buildInscriptionSend`: the inscription's UTXO is input 0 and becomes output 0 to the recipient, with its postage preserved.
  Fees come from payment UTXOs, and change goes to payment change.
  Postage below the recipient address type's dust limit is refused.
  The review lists only the inscriptions on the coin being sent.
  An inscription missing from the latest snapshot can't be sent.
  The inscription's coin is protected by design, yet a send refuses it when its path's lock hasn't opened, or while it's unconfirmed or not indexed (`inscriptionSendProblem` in core, with its wording).
  A coin the user locked is sent all the same, since asking to send its inscription confirms the coin, as picking a locked coin by hand does; the check before Saffron cosigns a portal proposal (section 9) and a site's `sendInscription` (a site asking confirms nothing) use the same rule without that confirmation, so there a lock refuses it.
- Saffron checks each non-Taproot input against the transaction that funded it.
  A SegWit v0 signature commits only to its own input's amount, so a server that lies about the other amounts could otherwise get a hidden fee signed.
  A seed or private-key wallet spending SegWit v0 coins keeps one copy of each funding transaction beside the PSBT, in the order its inputs first use them (`TransactionPlan.fundingBase64`).
  Before Review and again at signing, it checks each transaction's ID and the amount and script at every output it spends, even after the service worker restarts.
  A Ledger needs the funding transaction in each non-Taproot PSBT input, and a P2PKH input needs it to build the PSBT at all, so P2PKH fetches it before coin selection and the others after.
  Saffron strips the funding transaction's witnesses because the txid doesn't cover them and they can be far larger, as in an inscription's reveal.
  A funding transaction in a block reads the same whenever it is asked for, and each read must hash to its txid, so a send's plan keeps the ones it read, up to 2,000,000 characters of hex in the service worker's memory until a lock or a change of servers, and shares a read under way (`fetchPreviousTransactions` in `background/services/previous-transactions.ts`).
  An unconfirmed coin's is read each time, as the mempool may have dropped it since.
  Send and Send inscription ask for the send as the form stands each time a form far enough to review changes (`send.readAhead`, `useReadAhead` in `ui/hooks/read-ahead.ts`): the service worker builds the plan Review would (`readAheadSend`) and keeps nothing of it but those reads, so Review most often waits for no server.
  It builds nothing for a wallet without a coin whose funding transaction a plan reads (`planReadsPreviousTransaction`), as one of Taproot coins alone, or a miniscript wallet, whose signer reads its coins' funding transactions (below).
  A read ahead that fails shows nothing: Review reads again, and shows its own error.
  Known low: a form that changes asks again with each change.
  A miniscript PSBT stays with Saffron's own signing, so its signer checks each `wsh` coin's funding transaction once (`checkPreviousTransaction` in core): it must hash to its txid and pay each of its coins the script and amount the coin claims.
  None is copied into its inputs: a portal transaction's are read for its window, which shows the error, and a send's right before the seed signs, so a send of many coins from one large transaction stays small in session storage.

## 9. Miniscript wallets

### Engine

`packages/miniscript` wraps rust-miniscript in a small Rust crate, compiled to WASM with cargo and the wasm-bindgen CLI.
It doesn't use wasm-pack, whose glue would inline the module into the service worker as base64.
The TypeScript facade takes the module's bytes (`loadMiniscript`) and exposes `analyzeWallet`, `compileWallet`, `deriveScripts`, `updatePsbt`, `collectSignatures`, `signingHashes`, `checkSecrets` and `finalizePsbt`, each a JSON call into the engine.
A refusal throws an `Error` with the engine's message.
Anything else a call throws (a trap, a stack that ran out) stopped the engine mid-call and left the instance's memory that way, so that call fails and the next one gets a new instance (`dropInstance`, which `scripts/build-wasm.sh` adds to wasm-bindgen's glue).

- **What the engine owns.** Parsing and checking descriptors, compiling policies and miniscript, BIP388 wallet policies, address derivation, spend paths and their weights, the PSBT fields each path needs, and finalizing.
  TypeScript keeps key derivation, signing, the PSBT skeleton, coin selection, protection and the sat-flow check.
  No private key or xprv ever enters the engine: the TypeScript facade refuses text holding an extended private key (xprv, tprv and SLIP-132's private forms) in `analyzeWallet`, `compileWallet` and `readKeyRecord` before any engine call, without repeating the key (`refusePrivateKeys`).
  A hash lock's secret enters only to be checked against a path (`checkSecrets`) or to finalize (`finalizePsbt`), right before a broadcast reveals it anyway.
- **Wallets it refuses.**
  - Anything but `wsh()` or `tr()`.
    A Taproot wallet needs at least one leaf and at most 32, and its internal key can't appear in a leaf.
  - Anything that fails rust-miniscript's sanity check: a path without a signature, a malleable path, resource limits, a repeated key, mixed timelock units.
  - Keys that aren't an extended key of the wallet's network ending in `/<0;1>/*`, keys without an origin, or with a fingerprint and no path (`[e89702d2]tpub…`), an origin whose coin type is another network's (for purposes 44, 48, 49, 84, 86 and 87), a key used twice (the same x coordinate, whatever its parity, depth, parent or chain code), two keys claiming the same origin, more than 20 keys (not counting the unspendable internal key), a key deeper than 253 levels, the unspendable one included, since `/<0;1>/*` goes two levels down and BIP32 has 255, a master key that names a parent or a child number, which bip32 readers refuse to derive from, so the wallet's own code couldn't work out its addresses' keys, its backup or its lookup tags.
    A key derived in public from another key can't be told apart from a stranger's, so each member checks the other keys belong to the other members.
  - Taproot leaves that use `pkh()`, which no wallet needs: `pk()` spends with the same key in fewer bytes.
    rust-miniscript 12.3.8, which the engine started on, crashed finalizing their signatures; 13.2.0 doesn't, and no spend through one is tested.
    The Taproot compiler writes `pkh()` for some ors, weighted or nested, so compiling replaces each with `pk()`.
  - `older(n)` that sets bits consensus ignores, or whose value is zero, in blocks or in 512-second units.
    `after(n)` from 2^31, a date past 19 January 2038, which miniscript, Bitcoin Core and the Ledger app don't read.
    The engine finds it in the text before parsing (`check_written_dates`), since rust-miniscript's own refusal gives the limit in hexadecimal.
    Time-based `older` and `after` with a date are accepted (milestone 8).
  - A compiled wallet whose policy doesn't lift back to exactly the policy written.
  - In `wsh()`, a path beside an alternative a secret completes with fewer signatures, such as A and B in `and_v(v:pk(A),or_d(pk(B),sha256(H)))`, `thresh(2,pk(A),pk(B),pk(C),sha256(H))` or `and(pk(A),or(pk(B),sha256(H)))`: rust-miniscript's `wsh` planner can't price it, so the wallet is refused with a message to use `tr()`, which takes it.
- **Compiling.** Keys are written `@0`, `@1`… and replaced by the key-information vector.
  A key goes into the text as it is written, so before any does, each must read as one extended key with no path after it, whatever the text is (`written_key` in `compile.rs`): one that closed its fragment and opened another would add a leaf or a signer nobody wrote.
  Taproot gets the unspendable internal key: BIP341's H point as an xpub whose chain code hashes the wallet's other keys.
  A key that can spend alone is moved to the key path, so `or(99@pk(@0),1@and(pk(@1),older(10)))` becomes `tr(@0/**,and_v(v:pk(@1/**),older(10)))`.
  An `or` may weight its parts with whole numbers from 1, as in `or(99@pk(@0),1@pk(@1))`; a `0@` is refused, which rust-miniscript 12.3.8 compiled, stopping the engine when both weights were 0.
  A Taproot policy may hold `TRIVIAL`, as a `wsh` one always could; 12.3.8's Taproot compiler stopped on it.
  A refusal about a text's brackets or characters says what is wrong and not where: rust-miniscript's position counts in the text the engine is handed, with a key where each `@` was, and a portal hands it its member's text without its spaces and with each name as its `@` (`From<miniscript::Error>` in `error.rs`).
  rust-miniscript reads a text from its end and stops at the first name it doesn't know, which under a misspelt fragment is one of the fragment's arguments: a number, a key, or in a policy a part with its weight, which only an `or` takes.
  So that refusal also names the fragment the name is in, and a key by its `@`: "unrecognized name '@1' in mutli_a()" (`unknown_name`).
  The same word may be written again where the parser looks up no name, as the `2` of an `older(2)`, so the engine looks for it only where the parser of the text's language does (`is_taken_as_written`, `name_read`).
  A name with a second `:`, as `v:c:pk_h` for `vc:pk_h`, or with a second `@`, is named in its refusal too (`with_its_place`).
- **Taproot layout.** Which key takes the key path and where each leaf sits in the tree decide a wallet's addresses, and a portal compiles a wallet from its policy each time it opens (Wallet out), so a policy and its keys must compile to the same descriptor for good.
  rust-miniscript's Taproot compiler doesn't keep to that: among equally likely keys, 12.3.8 gave the key path to the first and 13 gives it to the last, and each orders equally likely leaves its own way.
  So the engine lays the wallet out itself, by 12.3.8's rules, the release its first wallets were compiled with (`taproot_wallet` in `layout.rs`); rust-miniscript checks the policy and compiles each leaf.
  The policy's top-level alternatives, the parts of an `or` or a `thresh(1,…)` however nested, each get a probability: an `or` splits its own by its weights, a `thresh(1,…)` evenly.
  To match 12.3.8 on 32-bit WebAssembly and keep existing wallets at the same addresses when reopened, `or` weights stay summed in `usize` (wrapping at 2^32).
  The key path goes to the likeliest alternative that is a lone key, and among equally likely ones to the first written; without one, to the unspendable key.
  The others become the leaves of a Huffman tree: the two least likely subtrees are joined, the first taken on the left, until one is left.
  Of equally likely subtrees the greater is taken first: a leaf before a branch, a branch by its left side and then its right, and a leaf by 12.3.8's order of miniscripts, which goes by the kind of fragment (`fragment_rank`) and then by what it holds, a key by its origin first.
  `tests/vectors/compiled-by-12.3.8.tsv` holds policies with the descriptor, the path weights and the SHA-256 of the spend paths the engine gave each on 12.3.8, and `cargo test` compiles each one again.
- **Spend paths.** One per branch (the key path unless it's unspendable, each leaf, or the whole `wsh` script), split into alternatives.
  A threshold of plain keys stays one signer group, "2 of these 3", so a 5-of-15 is one path.
  An alternative is dropped only when another on the same branch asks for no more: every set of its signers includes the other's, and its timelocks and hash locks cover the other's (a lock covers another only in the same unit, blocks or time).
  So "A or B, plus C after 1000 blocks" stays next to "A and B", for when B is lost.
  Each path lists its signers, `older`, `after` and hash locks, the sequence and lock time a spend must use (`older`, else `0xfffffffd`; `after`, else 0) and the input's weight.
  A wallet has at most 32 paths.
- **Input weight.** 160 weight units for the outpoint and sequence, plus rust-miniscript's satisfaction weight (whose `scriptsig_size` counts the script's length byte), plus what it leaves out: the `wsh` witness script with its length bytes.
  A Taproot plan counts its leaf script and control block whole.
  A request names its path whole, weight included, and the engine takes only a path equal to one of the wallet's, so a path that changed, in its weight or anything else, would refuse every proposal posted before it; the vectors hold each path's weight and a digest of the paths whole.
  Any of a group's signers may sign, so the engine plans every set of exactly each group's threshold of signers and keeps the heaviest.
  It gives the planner only those signers: given more, it may price a cheaper split.
  Keys in one `multi()` or `multi_a()`, or among one `thresh()`'s single-key children, cost the same, so that group is planned once.
  Plans run on the wallet's keys at index 0 written as plain public keys, each under an origin of its own, so no plan derives keys again.
  The planner matches keys by origin, and a cosigner could claim an origin nested under another key's, which would let one key's signature stand in for both.
  A wallet may have at most 64 alternatives before any are dropped, and its paths at most 64 sets of signers to plan in all; the largest wallets within those limits analyze in about 0.25 s in the WASM build.
  Tests finalize a spend on every path and check that its real size is at most the estimate, and within 2 vB of it when the signers cost the same.
- **PSBTs.** `updatePsbt` clears every input except its previous output and writes exactly what the chosen path needs: for `wsh`, the witness script and every key's derivation; for the key path, the internal key, merkle root and the internal key's origin; for a leaf, the internal key, merkle root, only that leaf with its control block, and its keys' origins with the leaf hash.
  Given a change output, it checks that the output pays the wallet's change script at that index and writes the output's key origins (with leaf hashes for Taproot), so a hardware signer recognizes the change instead of showing it as a payment.
  It refuses a transaction that isn't version 2, whose lock time or any sequence differs from the path's, that lists an input twice or misses one, or whose previous output isn't the wallet's own script at the given index.
  `finalizePsbt` drops any witness already in the PSBT, replaces whatever hash preimages it carries with exactly the request's secrets (a preimage the path doesn't list can steer the satisfier onto a heavier branch than the one priced), and keeps only signatures from the path's signers, on the chosen leaf, with `SIGHASH_DEFAULT` for Taproot (the weights count 64-byte signatures) and `ALL` for `wsh`, then finalizes and runs rust-miniscript's interpreter over every input.
  It cleans inputs only; outputs and global fields are checked by whoever builds or signs the transaction.
  Each call steps every key of the wallet's key list to receive and change once (`deriveScripts` only to the chain it derives), then derives each key once per address, one BIP32 step, and writes it as a plain public key under its own origin (`Chain` in `derive.rs`), so the script, origins, signers and satisfaction read it without deriving again, however many leaves use a key.
- **Collecting signatures.** `collectSignatures` takes the caller's own PSBT request, signed PSBTs and raw signatures (`{input, key, signature}`: the input, the key's position in the wallet, and the signature as the witness carries it).
  It rebuilds the path's PSBT with `updatePsbt`, so the base is always the caller's own, and copies in only signatures that verify against that transaction's sighash, from the path's signers, for the chosen leaf (or the key path, or the `wsh` script), with `SIGHASH_DEFAULT` for Taproot and `ALL` for `wsh`.
  From a signed PSBT, signatures from other keys or leaves are left behind; a PSBT for another transaction, a raw signature that doesn't fit, or any path signer's signature that doesn't verify refuses the whole call.
  Raw signatures posted apart can come as events instead: each counts only when every signature in it fits and verifies, one that doesn't is left out rather than refusing the call, a signature in several events is checked once, and the answer says which events counted.
  It answers with the PSBT, every signature in it as raw signatures, and whether `finalizePsbt` would succeed once the path's secrets are given.
- **What a signer signs.** `signingHashes` takes the same request and answers the transaction's txid and, for each input, the digest its signature commits to on the path, all from one sighash pass over the transaction: ECDSA with `ALL` for `wsh`, Schnorr with `SIGHASH_DEFAULT` on a leaf, and on the key path Schnorr by the key tweaked with the tree's root, which it gives.
  Saffron signs those digests itself (`signScriptHashes` in core); no private key enters the engine.
- **Hash locks.** A path's hash locks each need a 32-byte secret, as hex.
  `checkSecrets({path, preimages})` and `finalizePsbt({…, preimages})` take exactly one secret for each lock, matched by digest: a missing secret names the lock it opens ("This spend needs the secret for sha256(…)"), and one that opens no lock on the path, or isn't 32 bytes, is refused.
  `finalizePsbt` writes them into every input.
- **Which paths can be finalized.** rust-miniscript's satisfier won't take a signature where, without it, a hash preimage could complete the same part of the script, since whoever learns the preimage could swap the signature out.
  So in Taproot a path beside a hash-only alternative, such as A and B in `and_v(v:pk(A),or_d(pk(B),sha256(H)))`, is priced but can't be finalized; in `wsh` such a wallet is refused (above).
  A leaf is priced with rust-miniscript's `plan_mall`, which plans such a path, and a `wsh` script with `plan`, which doesn't.
  The analysis lists the paths that can (`signablePaths`): for each, the engine satisfies the wallet's first address with stand-in signatures from the path's signers and stand-in secrets for its locks, the way the PSBT finalizer does it: the key path by its signature, a leaf by its own script, a `wsh` script whole.
  `collectSignatures` answers `complete` the same way, with the signatures it holds.
  The trial satisfies the path's own leaf and not the descriptor, whose satisfaction picks the cheapest leaf the signatures open, whichever the path names.
- **Tests.** `cargo test` covers every refusal and finalizes a spend of each kind.
  Vitest signs engine PSBTs with `@scure/btc-signer`, and `cargo test` signs `signingHashes`' digests on each kind of path and collects them.
  `pnpm test:core` checks checksums and the first addresses against Bitcoin Core's `getdescriptorinfo` and `deriveaddresses` on the regtest node, and runs `docs/recover.md`'s commands, in its order, on four wallets (`packages/miniscript/regtest/recover-guide.test.ts`), so the guide can't go stale.

### In the extension (Phase 2)

Built in milestones 3, 4 and 6:

- **Loading.** The service worker loads the engine the first time a miniscript wallet needs it, fetching the module from the extension (`miniscript.wasm`, copied in at build time).
  A failed load throws and the next use tries again.
  The popup never loads it.
- **Keys to share and creating wallets.** **Create or join vault / multisig** on **Add wallet** opens **Vault & multisig** once Saffron holds a recovery phrase (`AddMiniscriptScreen` in `add-miniscript-screen.tsx`).
  **Add miniscript wallet** under a seed on **Wallets** opens the same list of five actions.
  The **Signing portal** group shows just the two action rows.
  **Create wallet** opens the default portal's `/new` in a new tab to build a multisig, inheritance, recovery or custom miniscript wallet.
  **Join with invite** opens the link field, where **Open invite** opens the cosigner's link in its portal (`portal.openInvite`).
  If a portal asks for a key, the user approves it separately in the window `getMiniscriptKey` opens (`KeyApproval`).
  That window selects the active wallet's recovery phrase by default (or the first recovery phrase when the active wallet isn't one), showing its key and a wallet dropdown when Saffron holds several.
  **In Saffron** names the recovery phrase for its three actions, fixed when opened under a seed on **Wallets** and selectable from **Add wallet** when there are several phrases.
  **Restore from chain** opens the backup search, **Import a wallet** opens the descriptor or backup form, and **Share a public key** reads and shows the phrase's next BIP87 key (`[fingerprint/87'/c'/n']xpub`) for copying.
  Each task has its own page, with **Back** returning to the list.
  A key, search result, review or error that arrives after leaving its task or phrase stays off the next page, even if the user opens the same task again.
- **Import.** Paste a descriptor, or a Saffron backup file's text to restore one; Saffron opens the backup with its seeds' keys (`openWithSeeds`: each seed's first ten BIP87 accounts and the BIP87 accounts the file names, on the network the build runs).
  Adding a miniscript wallet checks that its parent seed is still there in the same update that adds the wallet and advances the seed's account counter.
  Any other text, a policy like `or(pk(A),and(pk(B),older(10)))` or a descriptor that doesn't start with `tr(` or `wsh(`, is refused with a message that points to the signing portal, where policies become wallets (`startsAsDescriptor` in `packages/miniscript`, which the portal's setup text uses too).
  Saffron refuses a wallet that:
  - has none of the seed's keys (it would be watch-only);
  - has a key that claims the fingerprint of any of Saffron's seeds, the one it is added under or another, but isn't that seed's key at that origin, or is its key outside BIP87 (`m/87'/c'/n'`), which the account counter doesn't track (`seedsHolding`, which the popup's import and a site's window both ask): beside a real key of the user's, a key that only claims another of their seeds would pass for theirs;
  - is already added, or whose first address another miniscript wallet already has;
  - comes from a backup whose wallet name is over 64 characters, the most any wallet name in Saffron can have (`maximumWalletNameLength`, so every name fits a backup);
  - fails any engine check (section 9, Engine), or comes from a backup for another network, one no seed's key opens, or one without Saffron's details (a BIP138 backup another wallet wrote: paste its descriptor instead).
  Whoever wrote the descriptor or backup chose its keys and paths: a cosigner, or anyone who knows the user's key, can put that key in a leaf beside a Taproot internal key of their own, which passes every check above and spends alone on the key path.
  Sealed in a backup file, which takes only public keys, such a wallet is text the user can't read at all.
  So **Review** on the form shows the wallet before anything is added, on the screen a backup found on chain gets (section 10, Backup on chain; `reviewImport`, `WalletReviewSections`), which names each key Saffron doesn't hold that can spend alone (`soloKeys`, under Details below).
  Its warning says that whoever wrote the descriptor or backup chose its keys and paths, and that it is the user's wallet only if both addresses match their cosigners' wallets.
  Text Saffron can't read as a wallet, or that fails an engine check, shows why on the form; **Add wallet** is off for any other wallet Saffron would refuse, with the reason; **Back** returns to the form with the text and name kept.
  **Add wallet** sends `miniscript.add` the text and the name typed, trimmed, and only that screen sends it.
  Its title, **Add \<name\>**, names the wallet as Saffron adds it: under the name typed, else the backup's, else the next free **Wallet N** (`walletName`).
  The seed's account counter moves past the highest BIP87 account the wallet uses.
  Wallets lists the new wallet under its seed.
- **Backup.** A BIP138 encrypted backup in its Base64 text, `saffron-<name>-<checksum>.txt` (`backupFile` in `packages/miniscript/src/backup.ts`; the codec in `bip138.ts`, written from the BIP and checked against its vectors).
  ChaCha20-Poly1305 seals the descriptor, as a BIP380 content item that any BIP138 wallet reads, and Saffron's details as a `saffron` vendor item: the wallet's name and network, a name for each of its keys by position (a letter, then up to 19 letters, digits or `_`; empty for a key nobody named and for Taproot's unspendable key; older files' `Key @N` read as empty; `checkKeyNames` in `packages/miniscript/src/key-names.ts` requires one per key) and the block height it was created at.
  Each key's xpub opens it, so it is safe to keep in cloud storage or email: whoever holds the file but none of the keys learns only its size and what its name and header show: the wallet's name and checksum, and the origins of keys outside the common paths.
  A site that hands it to Saffron learns from the answer, once the user closes the window, whether Saffron's seeds open it.
  It hides the wallet from strangers, not from cosigners, who have the xpubs.
  Taproot's unspendable key, the only key BIP138 leaves out, opens nothing; a wallet policy's keys are all `xpub/<0;1>/*`, so no other is left out.
  The file name carries the descriptor's checksum, so copies of one wallet's backup are seen to match by anyone who has the descriptor.
  A checksum is 40 bits of error check, which catches a mistyped descriptor: whoever picks the origin a key claims can build another wallet with the same one, so it never shows that a wallet from someone else is this one, and no review shows it as if it did.
  Known low: the two addresses a review shows instead pin the wallet's keys, not all of its descriptor: a twin that writes `sortedmulti` for `multi` over the same keys can match both and differ at later addresses, with the same signers, and one with other origins or key names matches at every address.
  The file names each key's origin but BIP138's common paths (accounts 0 to 9 of each, `commonPaths` in `bip138-encoding.ts`), which a restore tries on every signer anyway.
  A site hands Saffron the file and so writes its paths too: Saffron's seeds derive only the BIP87 accounts among them, on the network the build runs (`seedKeyPaths`), as any other path would let a page test whether Saffron holds a key it saw on chain, and Saffron's other keys can't be in one of its wallets anyway.
  A descriptor's key that claims a seed's fingerprint is likewise checked for a BIP87 path before the seed derives it.
  Earlier JSON backups no longer open.
  Receive shows no address, not even index 0, until the file is downloaded and the user confirms it was saved (the popup can't see whether a download finished or was cancelled).
  The service worker remembers that the file was offered, so a Save dialog that closes the popup doesn't lose the step.
  The service worker then rebuilds the file, opens it with Saffron's seeds as a restore does, and the engine reads it back, without its cache; it must give this wallet's descriptor (`requireBackupReadsBack` in `services/miniscript-wallets.ts`, which the window of `addMiniscriptWallet` runs too when the user confirms the backup there).
  Restoring takes the name, key names and creation height from the file.
  `docs/recover.md` restores a wallet with Bitcoin Core alone, from its descriptor (**Copy descriptor**, or the backup opened with any BIP138 tool).
- **Details.** `wallet.details` (`miniscriptDetails` in `apps/extension/src/background/services/miniscript-details.ts`) gives the popup what a miniscript wallet is, from the engine's analysis.
  The screen leads with **Backup needed** when the backup is still due, then who can spend (`SpendPathList`, as the portal shows it), any security warnings, a summary facts card (`FactList`: **Policy**, **Script type**, **Signs with** or **Added under**, and **Checksum** with **Copy descriptor**), and three summary rows that open sheets (`WalletDetailsSheet` in `wallet-details-sheets.tsx`): **Keys**, **Script & descriptor**, and **Backup**.
  The **Script & descriptor** sheet holds the script with each key written as its name, highlighted as the portal shows it (`ScriptText`; `namedScript`: the BIP388 template, `tr(Cold,and_v(v:pk(Hot),older(52560)))`, the unspendable key as `unspendable`), the script type, checksum and **Copy descriptor**; the **Keys** sheet lists each key with the seed's own marked and a copy button; the **Backup** sheet holds **Backup file** (**Download backup**, or **Backup needed** until saved) and **On chain** (`BackupOnChain`, whose live status also shows on the **Backup** row).
  A warning stays on the main screen whenever Saffron's seeds together complete a path meant for more than one signature, counting every key whose fingerprint is one of the seeds', at any path, without deriving it, even ones Saffron won't sign with (`seedsHolding` in `background/services/miniscript-wallets.ts`, `heldPathIndexes` in `background/services/spend-paths.ts`: one Saffron holding them makes that path no safer than one key, by the rule that no path should be signable with one vendor's keys; known low: the count takes a fingerprint at its word, which Import checks for the seeds Saffron has then, so a key can count falsely only for a seed added after its wallet, or in a wallet an earlier build added, which checked only the seed it went under).
  A key nobody named, as in a wallet added from a bare descriptor, takes the name of the Saffron wallet whose seed holds it (Cold storage as `ColdStorage`, a second key of it `ColdStorage_2`), and any other shows its letter among the keys that sign, **Key A**, **Key B** (`defaultKeyName`, `shownKeyNames`; `walletKeyNames`); its backup file carries the names but not the letters, so the portal shows the same.
  The approval windows name keys the same way.
  A backup, a site or a portal may have written a wallet's names, so they are checked as they are taken (`checkKeyNames`): no key is named `unspendable`, in any case, since a real key named so, Taproot's internal key above all, would read in the script and in who can spend as a key nobody holds, and no two keys share a name.
  A backup file or a portal's setup text with such names is refused; a wallet already in Saffron, or already set up at a portal, that has them from before the rule still opens, and the names read as none (`keptKeyName`, `distinctKeyNames`).
  The name of any recovery phrase wallet in Saffron is kept for the keys that wallet holds: on a key none of them holds it would read as the user's own, so that key shows its letter (`keyNamesFromHolders`, with every such wallet's name from `ownWalletNames`).
  That covers the name however it is cased, with or without underscores, and with numbers after it as a wallet's second key takes one (`Wallet1`, `wallet_1`, `Wallet1_2`, `Wallet1_2_3`), and **Rename** refuses one.
  Every Saffron names its own key after its own wallet, and default names are **Wallet 1**, **Wallet 2**, so a cosigner's backup often names their key `Wallet1` too.
  No rule tells a name from every look-alike, so wherever a wallet is checked before Saffron takes it, a site's window and the popup's review of pasted text or a backup found on chain, the keys Saffron's seeds hold are also marked **(yours)** where a path names them, whatever they are called (`heldKeys` in `WalletReview`, `describeWalletPath`).
  Nor does any rule keep a name from reading as no key at all: `unspendable_`, `Nobody`, or `Recovery_2030` on a key with no lock.
  A path of one key that waits for nothing has no words but that name, on a Taproot key path above all, and a path of one key that waits still spends alone: a wait can be a single block (`older(1)`), and whoever chose a hash lock's digest knows its secret.
  So the review and Details also say, in Saffron's own words, which keys its seeds don't hold can each complete a path alone, and what each such path waits for (`soloKeys`, from `soloKeysAt` and `readSoloKeys` in `background/services/spend-paths.ts`; `describeSoloKeys` in `ui/format/wallet-path.ts`): **This Saffron doesn't hold the key named** it, **which can spend alone now**, the name inside the sentence so that `None` doesn't read as its answer.
  For a path that waits, the sentence says what for in place of **now**, as the review's **Who can spend** words it (`describeTimelock`, `describeSecrets`): **144 blocks after each coin confirms**, **after block 940,000**, or **with a secret that whoever made the wallet may know**, since that is why its key is listed; a path that waits for several says each.
  A key with several such paths gets each, joined by **or**, and keys that spend alone alike share one clause; a key that spends alone now gets only **now**.
  No wait is long enough to leave a key out, so an inheritance wallet names its heir's key, with the heir's wait.
  Known low: the sentence is about one key.
  Two keys one person holds complete a path meant for two signers, and Saffron can't tell them from two cosigners: the path's row names both, and marks neither **(yours)**.
  A block height or date the chain has passed is no wait: the review reads the chain's tip only when a listed path has one, and a read that fails shows as that.
  Details reads no chain, since it must open with the servers down too, the descriptor being there: it holds the lock against the tip of the wallet's last read, when Saffron has read it since it unlocked (`lastSyncedTip`), and without one says the lock is still to come.
  For a local-only miniscript wallet (no invite link, which a record from before invite links were kept lacks too), **Rename** on each key edits its name in place (`renameWalletKey`, under the same rule as the portal's, `keyNameProblem`); for a portal-linked wallet, **Edit in portal** opens the portal so cosigners stay aligned on one set of key names.
  `renameWalletKey` renames no key of a wallet that has an invite link (`namedInPortalMessage` in `wallet-key-names.ts`), checked again as it writes, since **Share in portal** may end while Details is open.
  Details reads the wallet again when it is back in sight, when its window is back in use (the side panel stays in sight beside the portal's tab) and after a rename, so a wallet shared meanwhile shows **Edit in portal**.
  A read that fails shows its error in place of the wallet, and the next one that works shows the wallet again.
  The facts card names the recovery phrase as **Signs with** when it signs a path, or **Added under** when it signs none (`signs` of `MiniscriptDetails`).
  Saffron's names are the ones it took when the wallet was saved to it, and a rename in the portal reaches them only when the portal's **Save to Saffron** is approved again, which the **Keys** sheet says under the keys; reading them back when the wallet opens is planned.
  **Open in portal** opens the wallet at its invite link in a new tab, and **Share in portal** hands a wallet that isn't at a portal yet to the default portal (`wallet.openInPortal`, `openInPortal` in `apps/extension/src/background/services/portal-handoffs.ts`).
  The facts card's **Policy** row shows the policy without repeating **Script type** (`policyWithoutScriptType` over `MiniscriptDetails.policySummary`, formatted by `describeWalletPolicy`).
  On Home, a cosigned-only wallet labels its footer's action **Propose** (`WalletSnapshot.miniscriptPolicy`).
  Cosigned-only means the seed completes no path alone and signs at least one with cosigners (`cosigns` of `MiniscriptPolicySummary`, from `cosignedPaths`), and its summary ends "Cosigned".
  A seed whose key is only on a path the engine can't finalize (Which paths can be finalized, under Engine) signs nothing: its summary ends "Can't sign", Home's footer keeps **Send**, and Send says so (`noSignablePathMessage` in `shared/spend-path.ts`).
  The summary reads from the side of the seed it is shown to (`soloPathIndexes`): the owner of a recovery vault sees "Solo + ~1 yr recovery", and the holder of its recovery key, whose only path alone is the timed one, "Solo after ~1 yr".
  A wait counted in blocks is a rough time, as blocks come about every ten minutes, so the summary marks each with "~": one block reads "~10 minutes" (`shortWaitLabel`).
  It names a wait only for a path that asks nothing else beside its signatures: one that also waits for a block height or a date, or needs a preimage, would open later than the wait says, so such a wallet reads by its count of spend paths.
  A path is the seed's to spend now on the same terms, so one that needs a preimage beside the signature doesn't make its holder "Solo".
  The seed is the owner, with the other paths as its recovery or backups, only while no other key or group can spend now: where another can, as with two holders who each spend at once and an heir after a year, the wallet reads by its count of spend paths to both, and "Solo after ~1 yr" to the heir.
  The summary reads no chain, so only a wait after each coin confirms keeps a path shut for it: a block height or a date may have passed, and whoever made the wallet may know a hash lock's secret, so another key's path that those alone hold shut counts as one that can spend now.
  Recovery is what the other keys can do once the seed is lost, with every key of the wallet it holds (`localKeys`), so only the paths that open without those keys count for it: a waiting path one of them signs too, alone or with a cosigner, is one more way to use the same seed, and neither its wait nor its count is named.
  The wait it names is the soonest any of those paths opens, so "Solo + ~1 yr recovery" needs each of them to ask for a wait and nothing more: with one that also asks for a height, a date or a secret, the owner reads "Solo + 2 backup", by their count, and with none of them, by the wallet's count of spend paths.
  Waits are named in blocks, and one counted in time (BIP68's 512-second units) opens by the chain's clock, which no count of blocks orders it against, so beside such a path no wait is named either.
  "Solo after ~1 yr" holds the seed's own paths to the same rule: each of them must ask for a wait and nothing more, since one that a block height, a date or a secret holds shut may let the seed spend sooner, and such a wallet reads by its count of spend paths.
  A wallet with one path reads the same way: "Solo vault" or "2-of-3" when the path asks for signatures alone, "Solo after ~1 yr" or "2-of-3 after ~24 hours" when it also waits, and "Miniscript" when it asks for anything more.
  A path that takes signatures from more than one set of keys, such as one key of two and one of two others, reads "Miniscript" too, to a seed that holds one of each as well: the keys it doesn't hold complete that path without it.
  A wallet that any one of several keys spends now, each on a path of its own, as Taproot writes a 1-of-N, reads "1-of-3" to every holder, since none of them is an owner with the others as backups.
  A wallet reads as decaying, such as "2-of-2 decaying", only when the same keys sign both of its paths, fewer of them after a wait that is all the later path asks beside them; one whose later path belongs to other keys, or also waits for a block height, a date or a secret, reads by its count of spend paths.
  The engine lists paths in the order the policy wrote them, so the later path may come first, and the wallet reads the same either way (`decayingSignersOf`).
  A wallet that isn't at a portal yet (added from its descriptor or a backup file, before invite links were kept, or with an invite link this build reads as none: section 5, Data model) opens the default portal (**Portals**, under Provider below) at `?open=<handoff>` instead, with a handoff that portal alone may use: the portal reads the wallet's backup file and the seed's key in it with the handoff (`openMiniscriptWallet`), opens the file with that key, opens the wallet as its account's list has it or sets it up as **Open backup** does, has Saffron sign the account's member statement with that key when it sets the wallet up (`proveMiniscriptHandoff`; section 10, **Setup, keys and members**), and hands the wallet's invite link back (`keepMiniscriptInviteLink`), which Saffron opens from then on.
  No window asks: the user asked in Saffron, which says first what the portal gets and that Saffron confirms the member's key there (`sharedWalletDisclosure` in `apps/extension/src/shared/portal-sharing.ts`).
  The wallet's details say it over **Share in portal**, and under **On chain** that **Back up on chain** shares the wallet first (`sharesFirstNote`), and Send says it with which portal gets the wallet before **Continue in portal** (Paths with cosigners, below).
  The portal's **Share in portal** asks for a handoff with a window instead (`setUpMiniscriptWallet`).
  A handoff lasts five minutes and works once for each step, in that order; any other use by a trusted portal spends it, and a lock drops them all.
  Each step answers a portal only for a wallet that is at that portal or at none (`walletForPortal`).
  The last step and the approval to replace a link both check the wallet's ID and its previous link inside the write (`keepInviteLink`), so neither can overwrite a change made since the check or review.
  Every write of the handoffs that a lock lands in leaves none and fails as locked, one being made or one being redeemed, and no tab opens for a new one (`updateHandoffs`, with `watchForLock`): the write would otherwise put back what it read before the lock, with the payment a draft names.
  The details open from the info button beside the wallet's name on Home and from **Details** in Wallets' ⋯.
  While the backup is needed, Home asks for it before receiving, and that opens the details too.
- **Addresses.** The engine derives the first 32 addresses on a chain in one call (`initialBlockSize` in `miniscript-addresses.ts`), and further addresses in blocks of 100 (`blockSize`), kept in memory per wallet with their output scripts; inside WASM, `rust/src/cache.rs` keeps a bounded LRU cache of 8 parsed descriptors, chains and spend paths.
  Receive index 0 is the ordinals address; payment address *i* is receive index *i* + 1; change *i* is change index *i*.
  Scanning, issuing and change follow section 6.
- **Coins.** Each coin's `spend` is a script spend: output type, wallet, chain, index, and a spend path, empty until a send picks one.
  A path carries what the transaction and fee need: sequence, lock time, relative and absolute locks, and input weight.
  Balances and protection work as for a seed wallet (below).
  Home's available balance counts every unprotected confirmed coin, whether or not this seed can spend it alone.
- **Spending alone.** Send and inscription send show **Spend with**: the paths whose every signer group the seed's keys meet, one compact row each with who signs (**Your key**, **2 of your keys**, with a secret if it needs one), when (**Any time**, or what it waits for in the words the details screen uses, `describeWait` in `packages/ui`), and what it can spend now on the right.
  The amount's hint adds what waits for the chosen path's timelock.
  Only paths the engine can finalize are offered (Engine, above).
  A path with hash locks shows one password field per lock, named by its hash kind and digest, and says that broadcasting reveals the secret to everyone.
  With none, Send says the seed can't spend alone, and Review stays off.
  The service worker checks the path again, puts it on every coin, and coin selection runs through `isSpendable`, so fees come from the path's weight and locked coins wait.
  An inscription's coin must be open on the path too.
  The engine checks the secrets against the path before anything is built (`checkSecrets`), so a wrong one shows on the form, and they stay in the pending send in session storage, which a lock, a cancel or the broadcast clears.
  The PSBT is version 2, with the path's sequence on every input and its lock time.
  At confirm, core checks the plan again (`scriptPlanTxid`), the engine gives each input's digest (`signingHashes`), which must be of the plan's transaction, the parent seed signs them with its keys among the path's signers (`signScriptHashes`), `collectSignatures` keeps them only if each verifies against the engine's own rebuild, and the engine finalizes along the path with the secrets.
  The result must have the plan's txid and be no larger than the estimate.
  Review shows the path in one line, like "Your key, after 144 blocks per coin", with how many secrets it reveals.
- **Paths with cosigners.** Below those, **Spend with** lists each signable path where the seed holds a key but other signers must sign too (`cosignedPaths`), said as the seed's share and the rest, such as "Your key and 2 cosigners", with who the rest are by their keys' names, such as "With Bob or Carol" (`describeOtherSigners` in `packages/ui/src/format/spend-conditions.ts`), and when it can spend.
  Two paths that take the same count of cosigners differ only in those names, and each hands the portal a path of its own, so names too long for the row wrap and none is cut short.
  A path that needs secrets also names the locks they open, as "Secret for sha256(0123abcd…89ef)" (`describePathSecrets` in `apps/extension/src/ui/format/spend-path.ts`, with `describeHashLock` from `packages/ui`): the portal asks for the secrets, so on Send two paths the same keys sign differ in nothing else.
  Known low: a row says how many of the seed's keys sign, not which, so two paths that each take a different key of the same seed with the same cosigners, as a descriptor with two of the seed's accounts can have, read alike on Send; the portal's form, which names each path's keys, opens on the one it was handed.
  Naming them reads every recovery phrase Saffron holds, for the keys nobody named, so a wallet with no such path reads none, and neither does a screen that lists no such path, as Refresh, Combine coins and a fee bump do (`spendOptions`, by `listsCosigned` of `send.spendOptions`).
  Such a screen is told only that the seed signs paths with cosigners (`cosigns` of `SpendChoices`), which is what its message goes by, and none of them is added up for it.
  On Send and Send inscription, cosigned paths can be selected directly (and the first is selected automatically when the seed has no solo path); the footer button becomes **Continue in portal**, which mints a one-time draft handoff (`openInPortal(walletId, draft)`) so recipient, amount or the inscription with the coin Send shows it on, path and fee prefill the portal's **New proposal** form without putting payment details in the URL.
  Above **Continue in portal**, in the footer that stays in view however far the form scrolls, Send names the portal the payment goes to by its host, which is the one the wallet's invite link is at (`ContinueInPortal` in `apps/extension/src/ui/pages/popup/send/continue-in-portal.tsx`): "Cosigners will sign this proposal in the portal at 127.0.0.1:5174. The portal gets this payment and which of the wallet's coins are locked in Saffron." (`describeHandoff` in `apps/extension/src/shared/portal-sharing.ts`, for the `portal` of each `CosignedPath`, from `portalDestinationOf` in `portal-handoffs.ts`, which `openInPortal` opens too).
  For a wallet that isn't at a portal yet that is the default portal, which **Continue in portal** shares the wallet with, so the line is a warning that says so and what the portal gets, in the words of the window a portal's **Share in portal** opens (`sharedWalletDisclosure`).
  Either line ends with what goes with the payment (`paymentDisclosure`): the portal reads the wallet's coins itself, but learns which of them are locked only from the handoff, which takes the whole list along.
  A host has no spaces to wrap at, so the line breaks it wherever it must, and one too long for the popup still shows its end, which says whose portal it is.
  The default portal and the wallet's invite link can change while Send is open, so Send hands the portal it showed back with the payment (`handOver` of `usePortalOpener`), and `openInPortal` makes a handoff for no other, nor shares a wallet Send showed as being at its portal already: it fails with `portalChangedMessage`, no tab opens, and Send reads the paths again, which names the portal the wallet opens in now.
  A wallet Send would have shared that is at that portal by now, as after the first payment handed over from a Send left open, is no more than Send said, and goes ahead.
  A cosigned path carries what it can spend now and what waits for its timelock, as a solo one does (`spendOptions`, from one read of the wallet's coins), so **Available** is the chosen path's, not all the wallet holds, and shows only once a path is chosen.
  Both count a path's coins at the lowest fee rate (`minimumFeeRate`), before any fee is known, so a coin worth less than its own fee at the speed chosen still counts here, and the portal's form, which reads the path at that speed, leaves it out.
  The portal picks the coins, so along a cosigned path **Max** fills in no amount: Send says the portal works it out, and the draft carries `sendMax` (`maximumHandoffMessage` in `shared/spend-path.ts`).
  The portal keeps no coin locks, and Saffron signs no proposal that spends a coin the user locked, so the service worker adds the wallet's locked coins to the draft as it makes the handoff (`lockedOutpoints` of `ProposalDraftHandoff` in `packages/provider`; Send itself fills in a `ProposalDraftPayment`), and the proposal made of the draft picks none of them (**Proposing**), but for the coin of the inscription the draft itself sends.
  A path stays chosen only as of its last read: when reading the paths fails (`send.spendOptions`), the list shows the error and Send has no path, so it shows no **Available** and offers no **Continue in portal** until a read succeeds.
  The error under the form is the chosen path's: what **Review** said of one the seed signs alone isn't shown on a path with cosigners, where the error is why the portal didn't open, and the other way round.
  Each new snapshot reads the paths again, and the answer to a read that a newer one replaced is dropped, whether it succeeded or failed.
  The portal picks a proposal's coins and takes **Slow**, **Normal** or **Fast**, so a draft is handed over only without picked coins and at one of those speeds: with either, Send says which to change and keeps **Continue in portal** off (`pickedCoinsHandoffMessage`, `customFeeHandoffMessage` in `shared/spend-path.ts`).
  The portal works out the rate for the speed it is handed, so when Send can't estimate fees, a path with cosigners is told that, in place of the advice to set a custom rate (`portalRateMessage`).
  When Send can, the rates under the speeds are from Saffron's own server and the draft hands over the speed alone, so on a path with cosigners a line under them says "These rates are Saffron's estimates. The portal works out the rate for the speed you choose." (`localRatesNote`, by `ratesNote` of `FeePicker`).
  A wallet that isn't at a portal yet opens at the default portal (Portals, under Provider); Saffron's own portal is the hosted one, `https://portal.saffron.money`, in a release build, and the local one, `http://127.0.0.1:5174`, in every other (`ownPortalUrl` in `apps/extension/src/config/portal.ts`).
  Only Send and Send inscription list them (`onSelectCosigned` of `SpendPathPicker`): Refresh, which spends along the one path it was opened for (`only`), lists none, and neither do a fee bump's screen and Combine coins, which the portal can't build (`cosigners`, for what they say of a seed that only cosigns).
- **Signing for the portal** (milestone 6).
  `signMiniscriptTransaction` (portal-api.md) gets only the unsigned transaction and the spend path; Saffron works out the rest from its own reads.
  - It finds the miniscript wallets on that network that have the path, reads each one's coins from Esplora and ord without touching the active snapshot, and takes the one holding the transaction's first coin.
    Esplora leaves out a coin once a transaction in the mempool spends it, so a coin of the transaction missing from the read that a transaction in the mempool spends is read from its funding transaction as it was before (`coinsSpentInMempool` in `packages/chain`), first coin first, so another wallet's costs two reads; a fee bump of a broadcast transaction is signed that way.
    For the other coins the read doesn't list, Saffron reads their spenders, 50 coins per request as the search reaches them, and the transaction in the mempool spending each, two more reads per transaction, and refuses unless this one spends every coin of it, since otherwise that one would be dropped and its other coins go free for another transaction.
    It also refuses one that a transaction in the mempool spends along with coins that aren't the wallet's.
    The first such coin that no transaction in the mempool spends ends the reads, and the check refuses it, so junk coins cost at most two reads; a first coin missing from the read counts only when one of those reads found the transaction spending it.
    The window names each mempool transaction it replaces.
    A coin one of Saffron's own sends spends stays out, as it does of every read.
    The path must be one the engine can finalize (`signablePaths`) and need at least one of the seed's keys.
    A path with hash locks is signed like any other; whoever broadcasts adds the secrets.
  - `planFromTransaction` (core) checks the transaction against those coins, the path and the wallet's own addresses (receive 0 to the last scanned index, change likewise): version 2 with the path's sequences and lock time; no outpoint twice; every input a coin of the wallet that passes `isSpendable` on the path, Saffron's locks included, but for its last rule: a coin worth less than its fee at this rate is a poor pick, which coin selection leaves out, while a replacement spends every coin of the one it replaces whatever the rate; except input 0 of an inscription send, whose output 0 carries input 0's value, which passes `inscriptionSendProblem` instead; at most one change output, at an unused change index within the gap (Saffron keeps every index it saw used, also one that only a transaction the mempool has since dropped paid, so for the index this one pays it reads the address from Esplora again, and the chain decides); outputs to the wallet's receive addresses labelled; the sat-flow check; a valid fee rate from the fee and the path's weights; and a size within what nodes relay, 100,000 vB (Bitcoin Core's 400,000 weight units), which also bounds the engine's work on it.
    The plan it returns is what the window shows and what gets signed.
    Each load of the window's view reads and checks again, so one loaded again, as after a lock, shows a problem or a warning that arose meanwhile, and approving signs the plan of the last view that loaded, or nothing when none did (`shown` in the handler, `miniscript-handlers.ts`).
    Like a send review, a cosigning review expires after ten minutes, measured from the start of the read, while Saffron still remembers any payment it broadcast in that time.
  - A problem shows in the window with Approve off.
    A trusted portal can hear why the transaction was refused, with the privacy rules for local contacts in [Provider errors](provider-spec.md#errors).
    A transaction that doesn't parse, or a path that isn't in the engine's path shape (`parseSpendPath`), is refused before any window opens.
  - The window shows the wallet, where the coins go, the fee and rate, what leaves the wallet, how many inscriptions move, the path and which of the seed's keys sign, and the txid.
    It labels bitcoin paid back to the wallet and warns when an output pays its ordinals address.
    Saffron checks the final transaction's external outputs against the address book and requires acknowledgment of contact warnings before signing, including when the recipient was entered in the portal.
    If an inscription goes to the signing wallet's own Bitcoin receive address, the window shows the inscription and destination without a lane warning or acknowledgment for that output, even if a contact lists the address as protected.
  - Saffron checks that its own sends have not reserved the change index.
    On approval it rechecks the coin locks and reservation and reads the change address from Esplora again.
    After signing and reserving local payouts, it checks the proposal's inputs against the miniscript wallet's locks once more before releasing the signatures.
    It also refuses when a broadcast of Saffron's own spent one of the coins while the window was open, such as a send from the popup along a path the seed signs alone ("A coin this spends went out in another send meanwhile", `spentElsewhere`, **Pending spends** in section 7): Esplora may still list the coin, and cosigners could broadcast what Saffron signed to replace that send.
    A broadcast of this transaction, or of one the window said it replaces, doesn't count.
    It signs the engine's digests with the seed's keys on the path and returns the signatures that `collectSignatures` verifies.
- **Known lows.**
  - Two imports running at once can both pass the duplicate check.
    The account counter still ends past both (`addMiniscriptWallet`).
  - A seed key written with another fingerprint isn't seen as local, so the counter can later offer it again.
  - With nothing used yet, Saffron can issue payment index 19, receive index 20, which a cosigner wallet scanning receive 0 to 19 with a gap of 20 won't find until an earlier address is used.
  - A request whose first coin Saffron's read doesn't list costs two reads for each wallet with the path, and one replacing transactions in the mempool two more per transaction, one spenders read per 50 coins and one read per transaction that paid them, before Saffron refuses it.
    A wallet holding the first coin is read again for each candidate wallet.
  - The window names each transaction a request replaces, and the transactions in the mempool spending its outputs, which go with it (one more spenders read per 50 replaced transactions), but not what those paid, nor their own children.
  - Signing a transaction near the size nodes relay takes Saffron a few seconds (about 5 for 1,700 Taproot inputs on a recent laptop), during which its service worker answers nothing else.
  - Saffron's own sends aren't held to the size nodes relay, so a send of thousands of coins takes long to sign and finalize (rust-miniscript's interpreter checks each signature against a fresh sighash pass) and is then refused at broadcast.
  - Saffron hides the coins of its own sends for 30 minutes after the broadcast, or until Esplora shows that another transaction replaced the send (**Pending spends** in section 7).
    Past that, a portal bump of one of its own sends still in the mempool is signed like any other bump; the window doesn't say it replaces Saffron's own send.

- **Timelocks and Refresh.** A refresh is a send back to the wallet along a path with no relative lock, no secret and no block or date still to come, which starts every relative lock on the coins again.
  For a wallet that has such a path, each coin in Coins says when the soonest path with a relative lock can move it (`coinOpenings`: blocks from the coin's confirmations, time from its lock start against the tip's median time past).
  Within 30 days of opening, or a tenth of the lock when that is sooner (`withinOpeningNotice`, counting blocks at 10 minutes), the line turns to a warning, and Home says how much those coins hold and how soon the first opens.
  A short lock so warns only near its end, not from each coin's first confirmation.
  The snapshot carries each coin's wait and whether it is due (`openingDue`), since the popup doesn't know the lock.
  A reminder outside the app, such as a calendar file or a notification before coins open, is planned.
  A path that also needs a block or date opens at the later of the two.
  When the seed completes a refresh path alone, Home offers **Refresh**, which opens its own screen on that path only: everything Send can spend along it goes to the wallet's next change address, the one address kind no wallet shows to payers, so nobody else pays it later; the send holds that index like change.
  Coins Send keeps (inscriptions, the ordinals address, locked coins) are left out, and the warning says so; when it keeps every coin that opens soon, Home offers no Refresh.
  An inscription's page offers its own **Refresh**, an inscription send to the ordinals address, which the wallet reuses by design.
  Without such a path for the seed, Home points to the signing portal, or, when the seed signs on no refresh path at all, says the wallet's cosigners can refresh the coins there.
  A wallet whose every path waits after its coins confirm gets no warning, since no send starts that wait again.
  Known lows: a plain coin on the ordinals address that is about to open isn't refreshed, since Send keeps it and it has no inscription page, though picking it in Send moves it along the path picked; and Refresh counts due coins Send keeps by rule, not ones it skips for now (dust, worth less than its fee, not yet indexed), so its screen can find nothing to send.

### Ordinals in miniscript wallets

The protection rules, the spend gate and the sat-flow simulator are generic over descriptors.
A miniscript wallet's ordinals address (receive index 0) is protected by default, and coins carrying inscriptions are protected at any index (built in milestone 3).
A miniscript Taproot vault can therefore hold inscriptions safely, for example a 2-of-3 with a recovery key unlocked after one year, and send them along any path the seed completes alone (milestone 4).
Other wallets don't know that index 0 is for ordinals, so the portal's Export warns about it (milestone 5).

## 10. Portal and relay

Built in Phase 2: milestones 5 (wallet setup), 6 (transactions), 7 (Ledger) and 8 (time and hash locks, Refresh and BSMS files).

### How Saffron, the portal and the relay fit together

```
portal (a web page) ──window.saffron, WebHID or files─────────▶ a cosigner's wallet: Saffron, a Ledger or any other
Saffron ──a new tab, at the wallet's invite link──────────────▶ portal
portal ──WebSocket for a wallet's events, HTTP for an account─▶ relay (a server)
portal, Saffron ──HTTP, the backup index──────────────────────▶ relay
```

The portal is a service of its own: it sets miniscript wallets up and collects the signatures for their transactions, for cosigners who each bring a wallet of their own.
It holds none of a wallet's keys.
Saffron is one of the wallets a cosigner can bring, and the one the portal knows best.
The relay is the portal's server: it keeps each wallet's events and each account, with every event and list of wallets sealed under keys it is never sent, and an index of the backups on chain, and serves the portal's files.
Funds never rest on it, but the privacy of what's in a wallet rests on whoever serves the portal's code (**Untrusted by design**, below).

The portal asks three things of a cosigner's wallet, and takes each in three ways.

| A cosigner | With Saffron | With a Ledger | With any other wallet |
|---|---|---|---|
| Gives a key | **Use Saffron** (`getMiniscriptKey`) | **Use a Ledger** | **Paste a key**: the key, or a signed BSMS key record |
| Proves they hold it, which makes their account a member | **Confirm with Saffron** (`proveMiniscriptKey`) | **Confirm with Ledger** | **Download proof PSBT**, then **Add signed proof** |
| Signs a proposal | **Sign with Saffron** (`signMiniscriptTransaction`) | **Sign with Ledger** | **Download PSBT**, then **Add signed PSBT** |

**Keys in**, **Members**, **Signing** and **Ledger**, below, tell each.
An account signs in the same three ways: **Sign in with Saffron**, **Sign in with Ledger** or **Sign with another wallet** (**Accounts**, below).
In the portal's code the first two columns are one interface, `Signer` in `apps/portal/src/signers/signer.ts`, which `saffronSigner` and `ledgerSigner` implement; the third is `file-signer.ts` beside them, and, for the sign-in, `signInWithSignature` in `apps/portal/src/account/sign-in.ts`.
No screen calls Saffron or a Ledger itself for these four asks: each offers the signers the browser can call (`availableSigners` in `signers.ts`) beside the files.

Saffron does more than that, because a miniscript wallet also lives in Saffron, as a subwallet of one of its seeds (section 5, Data model).
Saffron spends from it alone along any path that seed completes (section 9, Spending alone), and opens the portal for the rest (section 9, Paths with cosigners).
Each works without the other: a wallet added to Saffron from its descriptor or backup file needs no portal while its seed spends alone, and the portal needs no Saffron.
Four things come only with Saffron.

- **A list of wallets that follows the account.** Only a Saffron account has a key to seal its list, so the relay keeps it; any other account's list stays in its browser (**Accounts**).
- **The wallet in Saffron.** **Save to Saffron** adds a wallet set up in the portal to Saffron, with its invite link (**Wallet out**).
- **The wallet from Saffron.** Saffron's **Open in portal** opens a wallet at its invite link, and its **Share in portal** hands one that isn't at a portal yet to the default portal; the portal's **Share in portal** asks for the same, for a wallet Saffron named at sign-in (section 9, Details; **Shell**).
- **A backup on chain.** Saffron pays for the inscription, and finds it again from a seed (**Backup on chain**).

Five of the portal's modules call `window.saffron`, and a screen only asks whether Saffron is there (`saffronInBrowser` in `apps/portal/src/saffron.ts`): `signers/saffron-signer.ts` for what every signer does, with the list key and the wallets Saffron names at sign-in, `setup/to-saffron.ts` for **Save to Saffron**, `setup/from-saffron.ts` for a wallet Saffron hands over, `spend/handoff-draft.ts` for a payment Send hands to a wallet's page, which brings what it pays and the coins locked in Saffron, and `onchain/onchain-backup.ts` for the payment.

To Saffron, a portal is a site like any other until the user signs in there, which makes it a trusted portal; Saffron's own is trusted from the start (section 11, Portals).
A trusted portal learns which of the seed's miniscript wallets are at that portal or at none yet, each one that is there as its backup keeps it, with its descriptor and key names, and gets a wallet's backup file when the user opens or sets the wallet up there.
It doesn't decide what Saffron signs, which Saffron checks against its own read of the wallet, as each member's portal checks the events the relay hands it (**Untrusted by design**, below).
Saffron never joins a wallet at a relay and reads none of its events: it keeps the wallet's invite link to open, and asks a relay for nothing but its backup index.

A wallet is kept in several places, and has an ID on each side.
Saffron's is its own, a UUID (`walletId` in the provider's methods, `saffronWalletId` in the portal's code).
The portal's comes from the secret in the invite link, so every cosigner's portal and the relay have the same one (`walletId` there, from `walletIdOf` in `apps/portal/src/events/wallet-keys.ts`).
Saffron knows a wallet it already has by its network and descriptor, and so does the portal for a wallet Saffron hands over, against the account's list; the start page pairs Saffron's wallets with the portal's by the secret in the invite link Saffron keeps (`mergedWallets` in `apps/portal/src/account/shown-wallets.ts`).

| Where | What it keeps |
|---|---|
| Saffron's encrypted wallet state | The wallet's record, with its descriptor, its key names and its invite link (`inviteLink`), and the transactions Saffron signed for a portal (`cosigned`): section 5, Data model |
| Saffron's settings, in the clear | The portals the user trusted by signing in and the default one (`trustedPortals`, `defaultPortal`): section 11, Portals |
| Saffron's session storage | The handoffs, each handing one wallet to one portal (`portalHandoffs`), which a lock drops: section 9, Details |
| The portal, in the browser's `localStorage` | The session and the list key, the wallets Saffron named at sign-in, an address account's list of wallets, the reveal key and text of a backup on chain whose reveal isn't in a block yet, each Ledger's registrations, the cards the user hid and the chosen theme (`saffron.portal.theme`): **Accounts**, **Shell**, **Backup on chain**, **Ledger** and **Members**, below |
| The portal, in the tab's `sessionStorage` | The secret of each wallet opened in the tab: **The wallet page**, below |
| The relay | Each wallet's sealed events, the hash of its token and the secret its authors are keyed with, each account's session hashes and sign-in nonces, a Saffron account's sealed list of wallets, and the backup index: **Relay**, below |

Every exchange between Saffron and a portal is one of these.
[portal-api.md](portal-api.md) specifies the methods.
The last column names the bullets that tell each side's part: a name in bold is a bullet of this section.

| What | Starts with | Carried by | Who may ask | Saffron's window | Told under |
|---|---|---|---|---|---|
| Sign in, which makes a portal other than Saffron's own trusted | The portal's **Sign in with Saffron** | `signInToPortal` | Any site Saffron can trust as a portal | Yes | **Accounts**; section 11, Portals |
| Take a key for a new wallet | The portal's **Use Saffron**, for an account that didn't sign in with Saffron | `getMiniscriptKey({ network })` | Any site | Yes | **Keys in**; section 9, Keys to share |
| Take a key and prove who holds it in one step | The portal's **Use Saffron**, for an account signed in with Saffron | `getMiniscriptKey({ network, statement })` | A trusted portal, for a statement naming it | Yes, showing the key and the statement | **Keys in**; **Members** |
| Prove who holds a key | The portal's **Confirm with Saffron** | `proveMiniscriptKey` | A trusted portal, for a statement naming it | Yes | **Members** |
| Add the wallet to Saffron with its invite link, or keep the invite link on a wallet Saffron has | The portal's **Save to Saffron** | `addMiniscriptWallet` | Any site; with an invite link, a trusted portal alone | Yes | **Wallet out**; section 9, Import |
| Open a wallet in its portal | Saffron's **Open in portal** and its other links to the portal (`wallet.openInPortal`) | A new tab at the invite link Saffron keeps | Not a call | No | Section 9, Details |
| Hand a spend draft to a wallet's portal | Send's **Continue in portal** | A new tab at the invite link with `?draft=<handoff>`, then `openMiniscriptDraft` | The trusted portal the handoff was made for, for the wallet it was drafted for | No | Section 9, Paths with cosigners; **Proposing** |
| Open a wallet that isn't at a portal yet: the portal finds it on the account's list or sets it up and confirms its opening key, and Saffron keeps the invite link | The same links | A new tab at the default portal's `?open=<handoff>`, then `openMiniscriptWallet`, `proveMiniscriptHandoff` and `keepMiniscriptInviteLink` | The trusted portal the handoff was made for | No | Section 9, Details; **Opening a wallet from its backup** |
| The same, started in the portal, also for a wallet whose invite link leads to nothing at the relay | The portal's **Share in portal** | `setUpMiniscriptWallet`, then those three | A trusted portal | Yes, for `setUpMiniscriptWallet` | **Shell** |
| Sign a proposal | The portal's **Sign with Saffron** | `signMiniscriptTransaction` | Any site | Yes | **Signing**; section 9, Signing for the portal |
| Pay for a backup on chain | The portal's **Back up on chain** | `requestAccounts`, `getNetwork` and `sendBitcoin`, as any site calls them | Any site, once connected | Yes | **Backup on chain** |
| Look up a backup on chain | Saffron's wallet details and **Find backups on chain** | `GET /backups/<network>` at the portal's origin, which its relay answers (`findBackups` in `packages/chain`) | Not a call | No | **Backup on chain**; **Relay** |

Both sides use the same names.
A miniscript wallet is the wallet, in Saffron and at a portal alike.
A cosigner is a person who holds one of the wallet's keys; a member, in the portal's rules alone, is an account that proved a key (**Members**, below).
The wallet's invite link opens it at a portal, with the wallet's secret after the `#` (`inviteLink`).
A handoff, in `?open=<handoff>` and the methods that take one, is a one-time value Saffron makes to hand one wallet to one portal (section 9, Details).

### Portal app and accounts

- **Portal** (`apps/portal`): a static Vite + Preact app on `packages/miniscript`, `chain` and `ui`.
  It runs the engine in a Web Worker and stops the worker when compiling runs over 20 seconds (counted from when the worker starts the call, so loading the module and waiting behind other calls don't count), starting a fresh one for the next call, since compiling some policies takes very long.
  Calls stopped along with that compile say the engine stopped.
  Its other calls have no limit, since the wallet's limits and the size nodes relay bound their work, and a limit would only stop a large view on a slow machine.
  The worker starts when a signed-in page first shows, while the account's list is read (`startEngine` in `apps/portal/src/engine/engine-client.ts`, from `SignedIn` in `ui/app.tsx`), so the first page that calls the engine waits only for what is left of its load.
  It compiles the module as it arrives (`WebAssembly.compileStreaming` in `engine-worker.ts`), which whatever serves the portal's files must send as `application/wasm`, as the Worker and Vite's servers do.
  A load that fails with no call waiting for it is dropped with its worker, and the first call loads the engine as it would have with no early start.
  It reads the tip height from Esplora in the browser.
  It talks to the relay at its own origin, since one Worker serves both (**Relay** below); its dev and preview servers pass the relay's paths (`relayPaths`) on to the local relay on 8787.
  A build runs one network, mainnet (section 14), so **New miniscript wallet** asks for none and no page names one.
- **Accounts.** Every page needs a signed-in account (`apps/portal/src/account`).
  **Sign in with Saffron** asks the extension (`signInToPortal`), which signs the portal's sign-in text with a key it makes from the recovery phrase for this portal's origin alone (`portalKeys` in core), so the account (`saffron-<x-only key>`) holds no coins and no other site sees it; it also returns the account's list key, the seed's 8-character master key fingerprint (shown in the approval window and kept locally in the portal's `localStorage` session, never sent to the relay), and the seed's miniscript wallets, each with the invite link Saffron keeps for it, which the window names, and each that has a link as its backup keeps it (`recordBackup`).
  The portal keeps those on its network in `localStorage` while the session lasts (`apps/portal/src/account/saffron-wallets.ts`); every other sign-in names none.
  **Sign in with Ledger** signs the text as a legacy message with the key of the device's first payment address (`m/84'/c'/0'/0/0`, the address as the device writes it, so a testnet one on regtest; `signInTextOnLedger`) and keeps the device's 8-character master key fingerprint locally in the portal's `localStorage` session for the top bar (never sent to the relay), and **Sign with another wallet** shows the text for any wallet that signs messages, with its address and signature pasted back; both make an address account (`address-<address>`), checked with `verifyMessageForAddress` (legacy signatures, the compressed P2PKH header on SegWit addresses included, or BIP322-simple for P2WPKH and P2TR).
  The text (`signInText`) names the portal's origin, a random nonce and when it was written, and holds for five minutes.
  The relay checks it names its `PORTAL_ORIGIN`, is fresh, and its nonce unused, then the signature, keeps the nonce until the text expires (`signInExpiresAt`), and answers a session that lasts 30 days, which the portal keeps in `localStorage` with the account and list key.
  **Sign out other sessions** is off by default.
  Selecting it before signing in adds ` (sign out other sessions)` to the signed `Portal` line, and Saffron's approval window explains the choice.
  After verifying that text, the relay deletes the account's previous sessions before issuing the new one.
  **Sign out** in the account's menu ends the session at the relay too, and a session the relay no longer knows sends the portal back to sign-in.
  The tab ends its session and clears the account's data before asking the relay to sign out (`signOut`).
  The request uses `keepalive` so it can finish after the tab closes (`deleteSession`).
  If browser storage refuses a removal, the other cleanups and the relay request still run, and the sign-in page warns that reopening the portal may show wallets.
  The sign-in page shows **Waiting for the relay to confirm sign-out…** until the relay confirms or the request fails.
  If the request fails, the warning explains how to end the session by signing in again with the same account and selecting **Sign out other sessions**.
  Every tab shares the browser's storage, so a tab whose session another tab signed out, or the relay ended there, ends it too and goes back to sign-in (`followOtherTabs` in `account/session.ts`).
  A sign-in in another tab leaves this tab's account in place.
  If that sign-in ended this tab's session, the tab can still show what it has until the relay refuses the session or it expires.
  A page the browser kept while its tab was at another site hears none of that, so when Back shows it again it keeps its session only while the browser's storage still holds that one, and goes back to sign-in otherwise (`pageshow`, in `followOtherTabs`).
  Known low: a tab hears of a sign-out as its session leaves the browser's storage, so one whose session another tab's sign-in has since replaced there isn't told when a third tab signs that session out, and keeps its wallets on screen until the relay refuses the session.
  A session past its 30 days, or a Saffron session without a master key fingerprint, is removed from `localStorage`, with its list key, when the portal next reads it (`storedSession`).
  Known low: the portal reads what it keeps in the browser's storage as the JSON it wrote, so a stored session, a list of Saffron's wallets or a tab's list of opened wallets that is no JSON there stops the page before it draws, until that entry is removed by hand.
  An open tab ends its session at the relay's expiry time, clearing its wallet data and spend drafts.
  Since a browser can suspend timers, the tab also checks on focus, on a change of visibility and when work requires the session (`followOtherTabs` and `liveSession` in `account/session.ts`).
  Saffron's wallets, each with its invite link's secret and its backup, go with the session however it ends: signed out, ended by the relay, expired or gone when the page loads (`onSessionEnd`); only those a sign-in in another tab has kept since stay, for that sign-in.
  A tab writes a wallet's new invite link into the stored list only while that list is its own account's (`linkSaffronWallet`); once a sign-in in another tab has replaced it, or a sign-out removed it, the tab keeps the link in its own list alone, holding it to its wallet until the tab reloads, and never takes up another account's wallets.
  There's no account deletion yet.
- **Shell.** A desktop left rail (`VaultRail`) beside a sticky workspace header (`TopBar`) and main column, collapsing to a single column below `lg`, with a `⌘K` quick switcher (`CommandPalette`) across signed-in pages (`apps/portal/src/ui/shell`).
  The rail lists the account's wallets under **Needs attention** and **All wallets**, as `/` does, under **Jump to wallet…**, which opens the switcher.
  The switcher finds a wallet by name: the arrows choose a row and Enter in its field opens it, a row that has the focus opens on Enter as a button does, and `⌘K` or Escape closes it.
  The logo leads to `/` (with accessible name **All wallets** on a wallet page and **Saffron portal** elsewhere), a sun-or-moon icon button (`ThemeToggle`) switches between dark and light, and the account pill (for Saffron, `Saffron <fingerprint>`, and for a Ledger, `Ledger <fingerprint>`, matching the extension's **Wallets** list and miniscript key prefixes, with the source in the UI font and the fingerprint in monospace; for another wallet's address account, its address shortened) opens **Sign out** (`AccountMenu`).
  Below `sm` the pill draws no label and keeps it as its accessible name.
  On a wallet's page the header names the wallet beside its monogram (from `sm` up), and that name opens the account's miniscript wallets, the ones the account can act on first and the rest by name, each with what it waits on, over **All wallets**, **New wallet** (`/new`), **Open backup** and **Forget** for the open one (`WalletMenu`; the order is `walletsInOrder` in `ui/wallet-order.ts`).
  A wallet the list doesn't have yet, as it is added or when adding it failed, is named in the header without the menu (`openWallet` in `ui/shell/open-wallet.ts`).
  From eight wallets the menu has a field that finds one by name, and Enter opens the first it finds.
  Away from `/`, a tag counts the wallets with a proposal that waits on one of the account's keys (**1 needs you**) and leads to `/`; it counts the wallets read so far, all of them once `/` has shown and otherwise the ones opened (`walletSummaries` in `ui/use-wallet-summaries.ts`).
  `/` lists them too, grouped into **Needs attention** and **All wallets**, then Saffron's wallets with an invite link here that aren't on the list yet (`shownWallets` in `apps/portal/src/account/shown-wallets.ts`), then those with none, each with **Share in portal**: Saffron asks once (`setUpMiniscriptWallet`), and the portal sets the wallet up as `?open=` does, and Saffron keeps its invite link (`setUpFromSaffron` / `openFromSaffron` in `apps/portal/src/setup/from-saffron.ts`).
  The portal then shows the wallet, unless the user went to another page while Saffron asked: the wallet is set up all the same, and they stay where they went (`useSetUp` in `ui/use-set-up.ts`).
  What Saffron hands over is for the account that asked: if it signed out while the user approved or while Saffron answered, the portal sets up and opens no wallet and keeps no draft of a payment, which the next account in that tab could otherwise read (`setUpFromSaffron` takes the session before it asks for the approval).
  A set-up also names its account to the list, which takes a wallet's key or copy from it only while the list is that account's (`rememberMyKey` and `keepBackup` in `apps/portal/src/account/wallet-list.ts`), so one that outlives its session writes nothing to the list of the account signed in next.
  A wallet whose invite link in Saffron leads to nothing at the relay, such as on a relay that started fresh, reads the same, not set up here, with **Share in portal** on its row and its page, unless the list keeps a copy of it (below), and is set up under that link's secret, so every member's invite link opens it again.
  Whoever was given that link before can open the wallet again too, so before anyone shares it the row says so in plain words ("Sharing reopens it for everyone who has its invite link.", with the list's other outcome in its tooltip) where a wallet with no link has its name alone, both under **Only in Saffron** (`SaffronRow` in `apps/portal/src/ui/pages/home-page.tsx`), and the page says that sharing reopens the wallet for everyone who has that link or opens the account's copy if its list already has one (`NotSetUpHere` in `ui/pages/wallet-page.tsx`).
  A line under **Only in Saffron** says what those wallets are and what sharing one is for: "In your Saffron, not at this portal: share one to sign with cosigners here."
  Both say either outcome because the portal learns which wallet this is only once Saffron hands it over, after the approval.
  Known low: sharing from that wallet's own page keeps its copy on the account's list before anything is posted (`restoreWallet`), so while the set-up runs the page already reads as a wallet the portal no longer has, with **Set it up again**, and an error the set-up ends with isn't shown there; **Set it up again** posts the same wallet from the list's copy and shows what fails.
  Shared from its page, it shows on the page it was opened at (`useSetUp` in `apps/portal/src/ui/use-set-up.ts`), so a payment Send handed to that link (`?draft=<handoff>`) still fills **New proposal** once the wallet is shared.
  A wallet the account's list already has, the same network and descriptor, as after restoring Saffron from its recovery phrase, opens as the list has it instead, and a payment handed to the empty link goes with it to the link it opens at (`moveDraftHandoff` in `spend/handoff-draft.ts`).
  The list's link is used only while it is held to that wallet: where Saffron keeps the link for another wallet, the page it opens shows that one, so the wallet handed over is set up at a link of its own (`listedSecret` in `setup/from-saffron.ts`).
  A payment that comes with the wallet at `?open=<handoff>` is kept for its form only while that page is still open: the wallet is set up either way, but a member who left the page meanwhile is taken nowhere, and finds no payment in a form opened later (`openForPayment`).
  The handoff leaves the address as the portal reads it, as an invite's secret does, and lasts only as the page it opened (`readRoute` in `ui/navigation.ts`): going back to that entry of the tab's history, after another page or as another account, finds the start page.
  A session that ends before the page used the handoff takes it along too, so the next account to sign in is handed neither the wallet nor its payment.
  Each wallet on `/` is read up to three at a time (`summaryConcurrency` in `ui/use-wallet-summaries.ts`) via `summarizeWallet`: its events read once, compiled once, its coins read directly via `readWallet` (checking `chainProblem` against that read's tip without running `buildWallet` or fetching fee estimates) and its proposals viewed: the balance, the keys still missing, how many proposals need a signature from a key the account proved (**Members** below), and how many are ready to broadcast, with an error on the row of a wallet that couldn't be read.
  Non-home portal routes (`CreatePage`, `OpenPage`, `WalletPage`) and `@saffron/ledger` device actions are lazy-loaded on demand (`canUseLedger` comes from `@saffron/ledger/support`), and `engine-client.ts` keeps bounded LRU caches of compiled policies and derived scripts cleared whenever the worker stops.
  The list (`wallet-list.ts`, at most 50) keeps each wallet's link secret, its name, the keys the account added to it, and, once every key is in, the wallet as its backup keeps it: network, descriptor, key names and birth height (`keepBackup`).
  The wallet page writes that copy when the wallet's events give it other names, a key's new name or the wallet's, so the events stay the source of truth for what members may change; a list from before has none, and reads as such.
  A key rename updates only a wallet still on the list, even when another browser used **Forget** before the update reached the relay (`updateListedBackup`).
  The wallet itself, its network and descriptor, and the block it was made at, are the list's to keep (`keepBackup` refuses another): on a relay that lost a wallet's events, whoever holds the link can set up a different wallet under it, say with the member's own key kept and the others swapped, and the copy is how the account tells its own apart.
  A Saffron account's list lives at the relay, so a relay that started fresh has no copy of any of its wallets, though Saffron still names them at sign-in with the links it keeps.
  So a link Saffron keeps is held to the wallet Saffron names for it wherever the list has no copy yet (`keptWallet` in `wallet-list.ts`, from `saffronBackup`): `keepBackup` refuses another under it, and the checks below read it as they read the list's copy.
  A Saffron from before sign-in named the wallets themselves gives none, and neither does a session begun before the portal kept them, so until the next sign-in those links are held to nothing unless the list has a copy.
  The list takes a link with that wallet as its copy, and with its name, whenever it remembers one (`rememberWallet`): the page of a wallet does so before it knows what the link holds, and the page that refuses a link does too, where the link holds no setup.
  An entry still without a copy takes it then, with its name, and so does one whose copy is another wallet, which the list took from whatever the link held while Saffron named none; until then Saffron's wallet is the one the link is held to (`heldCopy`).
  So once its page has been opened, the link stays held to the wallet when Saffron keeps another link for it, or names it no more.
  So under a link whose wallet the list keeps, or Saffron names, nothing of a wallet is read or shown until the copy says it is the one (`isKeptWallet` in `apps/portal/src/setup/kept-wallet.ts`, asked by the page through `useKeptCheck` and by the start page's `summarizeWallet`).
  With every key in, it is when the engine compiles it to the copy's descriptor, with no chain read that could fail; still missing keys, only the copy being set up again looks like it, that setup with the copy's own key in each slot filled so far, so **Set it up again** stopped halfway can still be finished with **Add key**.
  That compile is the one the wallet is then built from: the check and the build share it, so the engine compiles the wallet once for both (`compileOnce` in `apps/portal/src/setup/wallet-setup.ts`).
  Known low: a compile that runs over the engine's limit reads as another wallet, as one the engine refuses does.
  Anything else is another wallet: other keys or terms, one the engine refuses to compile, or events with no setup among them, whether the portal reads them or not (`isTakenWithoutSetup`), since the relay replays those ahead of anything the member posts and the copy couldn't be set up again under the link.
  Only a link that holds nothing at all reads **Gone from the portal**.
  The engine failing itself, not loaded or stopped under another call, is no answer: the page shows that error with **Try again**, and the row reads that it couldn't be read (`EngineUnavailableError` in `apps/portal/src/engine/engine-client.ts`).
  Its page shows none of it, neither its keys, its addresses nor its coins, and its row on `/` reads **Another wallet at its link** and reads none of its coins.
  The page says the link now opens a different wallet and offers to set the list's own up at a new link, once (`ReplacedWallet`; `setUpAtNewLink` in `apps/portal/src/setup/restore.ts`): the list takes the wallet under a new secret, with its copy and the keys the account added, and the copy is posted there as **Open backup** would post it; the member then sends the others the new invite link.
  The old entry stays on the list, so its link stays refused however it is opened, from Saffron too, and its page leads to the wallet at its new link; **Save to Saffron** there makes Saffron keep the new link.
  Known low: forgetting the old entry forgets the copy that refuses its link, so the link is refused from then on only while Saffron still keeps it and names its wallet.
  Each row on `/` whose wallet the list keeps a copy of shows its network when the portal offers more than one.
  A listed wallet with a copy that the relay has no events for, such as an address account's on a relay that started fresh (which keeps no Saffron account's list), reads **Gone from the portal** on its row, and its page offers **Set it up again**: the portal posts the copy under the same secret, as **Open backup** posts a backup's wallet (`setUpAgain` in `apps/portal/src/setup/restore.ts`), so every member's link and list open it again.
  The slots may be numbered afresh, so each member's keys are found by key, not by the slot the list remembers (`addedHereOf` in `apps/portal/src/events/added-here.ts`).
  The wallet starts again with no proposals.
  The sealed list is at most 524,288 characters; fifty 20-key multisig wallets, every key the account's, take about 442,000, and a list past the cap is full.
  A Saffron account's list is JSON sealed with AES-256-GCM under the list key, the account as associated data, and kept by the relay, so it follows the account to any browser; a write names the version it read, and a list another browser wrote first takes the change on top once, or the change fails.
  An address account has no key to seal with, so its list stays in this browser's `localStorage`, versioned the same way so two tabs can't drop each other's wallets.
  Known low: two tabs that write in the same instant can both read the version before either writes and lose one change.
  The same can happen to the links Saffron's wallets take (`linkSaffronWallet`), a Ledger's registrations (`saveRegistration`) and the cards a browser was told to hide (`dismissCard`), each read whole from `localStorage` and written back with no version.
  That costs a wallet's link until the next sign-in, a second registration on the device, or a card shown again.
  A change is for the account whose list it was asked of, so the next account to sign in takes nothing of one still waiting its turn (`changeList`).
  The list goes with its session however it ends, with the store that holds the session and the list key, and so do the summaries read for its wallets (`onSessionEnd`): a read still under way then shows nothing, a change still waiting its turn writes nothing, and one whose write was already on its way lands only in the list of the account that asked for it; a summary read still under way as its session ends records nothing and goes no further, so it reads no coins for a wallet the list's copy no longer vouches for (`useWalletSummaries`).
  Known low: a read past that point runs to its end, so a scan already under way, or one the wallet's build was still ahead of, asks Esplora for the wallet's addresses after the sign-out, and records nothing.
  Each store takes its changes in turns of its own (`openStore`), so the next account's don't wait behind a write the relay never answered, which has no deadline.
  A set-up under way goes by the session that started it the same way: its page asks for that session again before it writes anything and before it shows the wallet (`requireStillSignedIn`), and a key a member adds is kept for the account that posted it.
  Known low: an account that signs out and in again on the tab between a set-up's list entry and its post to the relay keeps the entry, while the relay refuses the post with the session that ended, so the wallet reads as one the portal no longer has, with **Set it up again**.
  Known low: a tab works out each wallet's ID from its secret once and keeps the two together in its memory until it reloads (`walletIdOf` in `events/wallet-keys.ts`), past a sign-out, where nothing reads them for the next account.
  Opening a wallet's link adds it, once the user says so: any page can send a signed-in tab to an invite link, so for a wallet neither the list nor Saffron has, the page first says the link opens a wallet that isn't on the list, with **Open wallet** and **Not now**, and joins nothing at the relay until then (`noteInvitedWallet`, `awaitsInvite` and `acceptInvite` in `apps/portal/src/account/wallet-secrets.ts`, kept in the tab's `sessionStorage`, so a reload asks again).
  A wallet made, restored or set up from Saffron in this tab opens without asking.
  The wallets a tab opened go with its account's session, signed out there, ended by the relay (`onSessionEnd`), or found gone when the tab loads, so the next account to sign in on the tab opens none of them; a link opened before signing in is kept, as long as the tab isn't reloaded first.
  If the browser can't remove the tab's wallets at sign-out, the tab ignores the old list until it writes a new one, so a pending invite can't lose its **Open wallet** prompt.
  The tab keeps them with the account that last wrote them and reads them as no other (`storedWallets` in `wallet-secrets.ts`), so a tab that loads as another account, signed in from another tab since, opens none of them either; a link opened before any sign-in names no account, and still waits for whoever signs in to open it.
  **Forget**, in the menu of the wallet whose page is open and once its row there asks, saying what brings the wallet back, takes it off, drops its secret from the tab and leaves its page, so only its invite link, which Saffron may keep, or its backup brings it back (`leaveWallet` in `apps/portal/src/account/wallet-secrets.ts`).
  Signing out, or any other end of the session, forgets the wallets opened in the tab too, and Saffron's wallets (**Accounts**, above).

### Setup, keys and members

- **A wallet at the relay.** The relay keeps one ordered list of sealed events per wallet, and the portal builds the wallet from them.
  Nobody else has to join: one member can fill every slot, then, once they prove a key (**Members** below), propose, download PSBTs for cosigners who never open the link, and add their signed files back.
  Its secret is 32 random bytes in the invite link's `#fragment`, so no server sees it.
  HKDF-SHA256 over the secret (empty salt) gives the wallet's ID at the portal (16 bytes, in the URL path), a write token (32 bytes) and an AES-256-GCM key.
  Every event is JSON sealed under a random 12-byte IV, with the wallet ID as associated data, and posted as base64url.
- **Events.** `setup` holds the name, network, `tr` or `wsh`, the setup text as written, the slots' names for a restored descriptor (whose keys are numbered, so a text that names its own keys can't carry them; null otherwise; empty for a key the backup didn't name) and the height the wallet was set up at; the first one is the wallet's for good.
  `key` fills one empty slot with a key expression and says where it came from (`saffron`, `pasted`, `ledger`, `bsms` for a signed key record, or `backup` for a restored backup file); anyone signed in with the link can fill any empty slot, but the first key in a slot is the wallet's for good, so no member can swap out another's key and a replayed event changes nothing.
  A key already in one slot can't fill another, whatever origin it is written with (`extendedKeyOf`), since the engine refuses a wallet that lists a key twice.
  Known low: the engine goes by the public key alone, so a post made by hand with the same key under another chain code or depth still takes a slot and leaves the wallet unbuildable; whoever holds the link can already take any empty slot for good, and the members set up a new wallet either way.
  Before posting, the portal also runs the key through the engine on the wallet's network, alone and with the keys already in slots, so a mistyped key (another network, a wrong origin, a key already in, a SLIP-132 `Zpub`) doesn't take a slot for good.
  It checks against the keys in slots when the key is ready to post, not when the user clicked.
  To change a key, members set up a new wallet.
  Each member reads events in the relay's order and folds them the same way.
  An event that doesn't open, or doesn't fit the rules (`parseWalletEvent`, which every post also passes before it's sealed; a key must already be in the portal's one spelling), is skipped and counted on screen, so one bad post can't block the wallet.
  A sequence out of order, a message from the relay the portal can't read, a dropped connection or a relay error stops the page with the message (fail fast); reloading joins again.
  A setup for a network the build doesn't offer, or a descriptor whose `tr`/`wsh` differs from the setup's, doesn't fit.
  `member {slot, signature}` or `member {slot, proof}` proves a key (**Members** below).
  `name {slot, name}` renames a slot: it counts only from members, whenever they proved, and the latest counts unless another slot has that name (`keyNameProblem` in `packages/miniscript/src/key-names.ts`, which the portal also runs before posting).
- **Setup text.** **New miniscript wallet** takes one text: a policy, miniscript or a descriptor.
  The engine tells which (`compile.rs`): a text starting with `tr(` or `wsh(` is a descriptor, any other is a policy if it parses as one and miniscript if not (so `pk(A)` alone is a policy, which Taproot puts in the key path, and a Taproot wallet with no leaf is refused); when both fail, the error is miniscript's for a text that looks like miniscript (a `:` or `_`, or `andor(`, `multi(`, `pkh(`) and the policy's otherwise.
  A policy or miniscript names its keys, as bitcoin.sipa.be/miniscript does (`and(pk(A),or(pk(B),older(1000)))`, `multi_a(2,A,B)`), or numbers them `@0`… with no gaps; a descriptor always numbers them.
  Each key is a slot, labelled with its name in the order the text first uses it, or with its letter, **Key A** for `@0` (`slotLabelsOf`), and compiles as `@N`.
  A name starts with a letter and has at most 20 letters, digits or `_`, and is never `unspendable`, which the script writes for Taproot's unspendable key; a text names every key or numbers every key (`apps/portal/src/setup/setup-text.ts`, with names in `key-names.ts`).
  A setup's names read as none where two slots share one (`distinctKeyNames`).
  Spaces and line breaks don't count, and a hash lock takes its hash in hex, so a named hash like sipa's `sha256(H)` is refused with a message.
  At most 20 keys and 10,000 characters.
  - On `/new` a track of templates (**Multisig**, **Inheritance**, **Recovery vault**, **Decaying multisig**, **Custom**) fills the text with one, and the template reads as sentences the user sets in place, one spend path to a box with **or** between them: who signs (how many signatures and each signer's name), then when (**any time**, or **after** and the wait), on its right from `sm` up and under it below, so a path that opens later stands apart from one that can spend any time, and a template of one path says no when ("Any 2 of Alice, Bob, Carol can spend"; `CreatePage`, with `TemplateTrack` and `PolicySentence` in `policy-builder.tsx`; the templates are `packages/miniscript/src/presets.ts`, through `apps/portal/src/setup/templates.ts`).
    The script type's name under the sentence (**Script type** **Taproot**) opens the choice of script type and the policy's text.
    They start as 2 of 3 `thresh(2,pk(Alice),pk(Bob),pk(Carol))`; inheritance `or(pk(Owner),and(pk(Heir),older(52560)))`; recovery `or(pk(Owner),and(thresh(2,pk(Alice),pk(Bob),pk(Carol)),older(52560)))`; decaying `thresh(3,pk(Alice),pk(Bob),pk(Carol),older(52560))`, one signature fewer about a year after each coin confirms.
    Typing over a template's policy makes it **Custom** and leaves the field where it is; picking **Custom** shows the text on the page.
    The text is the template's settings written out, so settings that make no policy, such as a wait past 65,535 blocks, leave the text empty: the policy they made before is not shown behind the script type or created as **Custom**.
    Picking another template starts from its defaults, and picking the one already shown keeps what was set in it (`pickedPreset`).
    Every wait is relative, counted from each coin's confirmation, so the owner keeps the heir's or the cosigners' path closed by refreshing coins before it opens (the refresh notice offers that), and a template never depends on the tip.
    The templates name no odds: in `tr` the owner's key is the only one that can spend alone, so it takes the key path anyway.
  - A live preview compiles the text with sample keys: at once for the first preview and for a template's settings, and a pause after the last change for **Custom** text (`typingPause`).
    For **Custom** it shows the keys as tags and the spend paths, or the error in place, and the one before stays in sight while the next compiles; a template's sentence already says its paths, so it shows only an error.
    **Create** is on only once the preview is of the text, script type and network as they are now (`usePolicyPreview` in `ui/components/policy-preview.tsx`).
    Only a change to the policy compiles it again, so a preview the engine itself failed, by not loading or by being stopped under it (`EngineUnavailableError`), offers **Try again**, which asks for the same policy once more.
    Each path is a box of its own with **or** between them (`SpendPathList`, worded by `spendPathRow`), **or** centered between them, and one grid runs through the boxes so the columns line up: who signs, centered in its box, then when it opens (**Any time**, or a wait in the accent colour: **After block 940,000**, a date, or a wait from each coin's confirmation, **After 52,560 blocks per coin**) with a rough time under it, at 10 minutes a block.
    The wallet's **Policy** shows the same list.
    **Script type** picks `tr` (default) or `wsh` and is hidden for a descriptor, which names its own.
- **Keys in.** **Use Saffron** asks the extension (`getMiniscriptKey`), or a member pastes a key with its origin, `[fingerprint/path]xpub`, from any wallet or signer that exports one (Bitcoin Core, for one), or **Use a Ledger** reads it from the device (see **Ledger** below).
  The paste field also takes a BSMS key record (BIP129, unencrypted, token `00`), pasted, typed (Shift+Enter for each new line, since Enter adds the key) or opened from a `.bsms` file, as signers export it: five lines, the key with its origin, and a legacy signed message over the first four lines that must come from the key's own public key (`readKeyRecord` in `packages/miniscript/src/bsms.ts`, checked with `verifyLegacyMessage` in core); the slot then says the key came from a signed key record.
  Like every key's source, that is the posting member's word: the record and its signature stay in their browser, so the signature only shows the key wasn't mistyped, not whose it is.
  The portal writes the key one way (lowercase fingerprint, `'` for hardened steps, no `/<0;1>/*` ending, at most 256 characters), the engine adds the ending when compiling and checks the rest.
  The account's list remembers the keys it added, so every browser it signs in on says so if another member's key reached that slot first.
  A filled slot shows only its name and key.
  A key whose xpub already fills a slot is refused by that slot's name before the engine compiles it with the other keys (`checkSlotKey`); one from **Use Saffron** also says Saffron shares one key per recovery phrase and points a Ledger to **Use a Ledger**, since a seed offers the same key until a wallet using it is added.
- **Members.** The relay hands on each message with its author, a name for the account in that wallet that only the relay can work out, and tells each portal that joins its own account's author (**Relay**, below), so members tell posts apart without seeing each other's account.
  An author becomes a member by posting `member {slot, signature}`: a legacy signed message over `memberStatement` (the portal's origin, the wallet ID, the author and the slot; every member's portal writes it again for itself, with its own origin, `portalOrigin` in `apps/portal/src/config.ts`) by the slot key's own account-level key, the xpub's public key, checked with `verifyMemberProof` in core in the setup's network (`provenMembers` in `apps/portal/src/events/wallet-events.ts`).
  So a proof made for one portal proves nothing at another, and Saffron proves a key only for a statement that names the portal asking (section 11, Portals): a site the user signed in to as a portal can't have Saffron sign for a wallet at another portal and post the proof there as its own author's claim on that member's slot.
  Known low: a signer that shows the statement only as a hash, as a Ledger does for a message this long, signs whatever statement the page driving it hands over, so the portal's name protects that member only when they sign at the wallet's own portal.
  Every member of a wallet signed in at its relay's `PORTAL_ORIGIN` (**Relay**, below), so all of them write the same origin; a portal opened at another name, such as `localhost:5174` for the local one, can't sign in there.
  A wallet that signs only PSBTs posts `member {slot, proof}` instead (`packages/core/src/messages/slot-proof.ts`): the portal hands out a PSBT (**Download proof PSBT**, `proofPsbtFile` in `apps/portal/src/signers/file-signer.ts`) that spends BIP322's `to_spend`, a coin that can't exist, whose input commits to the statement and whose output pays the wallet's first receive address, and sends nothing to `OP_RETURN`; the engine fills it along the first path the key signs, so the member's wallet takes it for one of its own and signs with the key at receive index 0.
  **Add signed proof** keeps only that one signature, with the script or leaf it signs in (at most 16,384 characters), and every member checks it against the slot key's child at `/0/0`: SegWit v0 with SIGHASH_ALL, Taproot's internal key on the key path with the output key tweaked from it, or a Taproot leaf (`verifySlotProof`).
  Only the key's holder can sign it, and the signature spends nothing real.
  It is offered once the wallet is built, since the member's wallet needs the whole wallet to sign.
  A proof counts once its slot holds the key that signed it, whenever that key came; one by another author, for another slot, by another key or for another portal counts for nothing, and only an author's first claim on a filled slot is checked, once per page (`provesSlot`, which the portal also runs before posting a proof), so junk claims cost each member one check apiece.
  One author may prove several slots, and one slot may have several authors, such as one person signed in two ways.
  Proposals and signatures count only from members, and a cancel only from the proposal's author (`foldProposals`), whenever the proof came, so a proof also counts the member's earlier posts; the portal won't post them for an account that isn't a member yet (`notMemberMessage` in `use-event-log.ts`).
  Setup and keys need no proof, so while slots are empty anyone signed in with the link can fill one, as at setup.
  When a wallet is shared from Saffron through an open handoff (**Share in portal** or **Back up on chain** on the details of a wallet that isn't at a portal yet, Send's **Continue in portal** for one, or the portal's own **Share in portal**), the portal asks Saffron to sign that statement for the wallet's opening key once the relay names the account's author (`proveMiniscriptHandoff`), checks it with `provesSlot`, and posts the `member` event alongside `setup` and `key`, so the member lands on the wallet already confirmed with no second approval window.
  The wallet page shows **Confirm key** once every slot has a key, or as soon as this account added one, until the account is a member (`proofOffer` in `apps/portal/src/events/proof-offer.ts`; `apps/portal/src/ui/components/member-proof.tsx`): a select of the filled slots when there are several, starting from a key it added from Saffron or a Ledger, then any it added, then **Confirm with Saffron** (`proveMiniscriptKey`, which signs only with a BIP87 key one of its seeds holds, after showing the key and the statement) or **Confirm with Ledger** (`signWithLedgerKey` in `apps/portal/src/ledger/ledger-wallet.ts`, which checks the device's fingerprint against the key's origin, then signs the statement at the key's path) (each signer's `prove`, in `apps/portal/src/signers`).
  Then the wallet's page marks those keys in burnished gold with **you** (`SignerKeyword`) and **(you)** in plain-text statuses and signer summaries (`keyLabelsOf` / `ownKeyPositions` in `apps/portal/src/ui/wallet/wallet-scope.ts`), and the start page counts what waits on those slots.
  While any slot has no name, a member sees **Name unnamed keys**, above the setup steps too while keys are still collected, so a slot can be named before a cosigner picks it and its key, once posted, stays there (`apps/portal/src/ui/components/key-names-card.tsx`): a field for each, with the key's last 16 characters and theirs marked, checked together before any is posted; **Not now** hides it for that wallet in this browser (`dismissed-cards.ts`).
  A member who holds another key proves it on that key's own row under **Keys** (**Claim key**), so the card asks nothing more of them.
  Known lows: the proof PSBT is tested with a software signer; Bitcoin Core and other wallets are untested.
  A person who signs in another way is another account, and proves again.
  Someone with the link who signs in as many accounts can post a junk claim per slot from each, which every member checks once per page load.

### The wallet page and backups

- **The wallet page.** Each wallet has its own address, `/wallets/<wallet ID>`, presenting workspace tabs (**Overview**, **Proposals**, **Receive**, **Vault**) once set up (`apps/portal/src/ui/routes.ts`): **Proposals** (`/proposals`), the proposal form (`/proposals/new`, `/proposals/refresh` and a proposal's `/replace`), **Receive** (`/receive`), and **Vault** (`/settings`; legacy `/keys`, `/policy` and `/backup` URLs resolve to it).
  Compose pages (**New proposal**, **Refresh**, **Replace proposal**) are headed by their title and a **Back** arrow to the wallet's page or the proposal being replaced (`PageTitle` in `ui/wallet/page-title.tsx`).
  A proposal's address, `/proposals/<txid>/<path index>`, opens it in a right-hand inspector drawer on desktop or centered modal on narrow screens over the wallet's page, or over **Proposals** when it was picked there (`ProposalSheet` in `ui/wallet/proposal-sheet.tsx`); its **Close** button, Escape or a press on the page behind it gives that page back, where it was scrolled to and in the sheet's history entry, so Back doesn't open the sheet again (`navigate`'s `sheetOver` in `ui/navigation.ts`).
  Links open in place, and back and forward work (`apps/portal/src/ui/navigation.ts`, `Link` in `ui/components/link.tsx`); the host serves the app for every path.
  The secret stays out of these addresses: an invite link, `/#<secret>` (or `/?draft=<handoff>#<secret>` from Saffron's Send), gives way at once to its wallet's page (`history.replaceState`), so the secret leaves the address bar and back and forward, though the browser's history list keeps the first load.
  The page finds the secret again from the account's list, the invite links Saffron keeps, or a wallet opened in that tab, which the tab's `sessionStorage` keeps through a reload until sign-out or **Forget** (`walletSecret` in `apps/portal/src/account/wallet-secrets.ts`, with the wallet ID from `walletIdOf`); a wallet this browser doesn't know says to open its invite link or backup.
  While slots are still being filled (and immediately after the final key lands in the current session), the wallet shows its setup in place of its page, with a 3-step horizontal progress bar over three step cards (`SetupFlow` in `apps/portal/src/ui/wallet/setup-flow.tsx`): **Keys**, **Verify first addresses** (or **First addresses** for a single-key vault) and **Save a backup**, a step still to come muted and one that is done showing a tick for its number.
  The second step shows in the render the last key lands in, so the wallet's page never shows for a frame on the way and takes a click meant for the step.
  A wallet set up again from its backup posts its keys to an open page one by one too, and skips the steps for an account whose list kept the wallet's copy before the last key landed, once the keys build that copy (`useKeptCheck`): its members have nothing left to check or save.
  A restore keeps the copy before it posts anything (`restoreWallet` in `setup/restore.ts`).
  What a key's event says of where the key came from skips nothing, as whoever fills a slot writes it.
  Who can spend heads the setup steps in a spend policy card.
  **Keys** counts the keys that are in (**2 of 3**) and has the invite link, a row for each slot (`KeySlots`, as **Vault** has them) and, behind **Policy** with its script type tag (**Taproot** or **SegWit v0**), the policy and its spend paths (`PolicySection`); it stays in sight under the later steps for reference.
  For multi-key wallets, the second step asks cosigners to match addresses across their own wallets to confirm no key was swapped, with **Done**, and shows the receive addresses, with the warning that a path's block or date has already passed when one has (`OpenedLockNotice` in `ui/wallet/wallet-panels.tsx`, as the wallet's page shows it); single-key vaults show the first addresses without that cosigner prompt.
  The third has backup files (**Download backup**, **Download BSMS**) above a divider and, where available, wallet/device actions (**Save to Saffron**, **Register on Ledger**); **Continue to wallet** ends the list.
  When the keys build no wallet, as when the chain's tip can't be read, the setup says why above the list, with **Try again**, and the invite link, the keys and the policy, opened, stay in sight under it.
  Adding a key via **Use Saffron** passes the slot's member statement to `getMiniscriptKey`, sharing and proving membership in a single Saffron approval, for an account that signed in with Saffron, which is what makes Saffron trust the portal (`signedInWithSaffron`); an account that signed in another way shares the key alone and proves it after.
  Saffron checks that it still trusts the portal before returning a membership proof, a wallet backup or a payment draft, even if it trusted the portal when it started the work.
  Known low: the portal goes by how its account signed in, not by what Saffron trusts now, so an account still signed in with Saffron at a portal the user has since taken off Saffron's list (**Remove**) has **Use Saffron** refused with "Sign in with Saffron on this portal first" until it signs in again.
  The proof follows its key before the relay sends the key back, so the portal checks it against the key it just sent, and holds it until the log has that key in its slot (`proofPosting` in `events/wallet-events.ts`, `heldProofs` in `use-event-log.ts`): another member's key may reach the slot first, and a proof of the key that lost would be the account's one claim on that slot that is ever checked (**Members**).
  With another key there first the held proof is dropped, and the slot says that key reached it first.
  Every post is checked against the log as it is then, not as the page last drew it.
  Unproven slots can also be claimed inline via **Claim key** under **Keys**.
  Where this browser reaches no signer and the wallet isn't built yet, so no proof PSBT can be made, the panel says to confirm once every key is in, as the card does (`proofWaitsMessage` in `signers/signers.ts`).
  On a proposal a member can still sign, one signer leads, Saffron when the browser has it, and is the one filled button (**Sign with Saffron**); the other signers wait in the **⋯** menu beside it, with **Download PSBT**, **Add signed PSBT**, **Replace** and **Cancel proposal** (`signerChoices` in `signers/signers.ts`).
  A proposal ready to broadcast leads with **Broadcast** and keeps the rest in that menu.
  With no signer to lead, in a browser that reaches none or for a reader who is no member, **Download PSBT** is a button of its own, and the menu shows only when there is more.
  On the wallet's page, an account that has not yet confirmed a key still sees **New proposal** disabled with a one-line explanation, and **Proposals** offers filters (**All**, **Needs signature**, **Ready**, **History**).
  `/new` starts from a template (**Setup text** above).
  `/` is one list of the wallets already in the portal, a row each with its name, what it waits on as a tag (**2 of 3 keys**, **Needs your signature**, **Ready to broadcast**; `WalletStatus` in `ui/components/wallet-status.tsx`) and what it holds at the row's end, with a field that finds one by name from eight wallets; a wallet read before keeps what that read found, and so its place, until the next read lands (`useWalletSummaries`); Saffron's wallets that aren't here yet follow under **Only in Saffron**, each with **Share in portal** (`HomePage`).
  One connection to the relay, one build and one read of the chain (`useSpending` in `ui/wallet/use-spending.ts`) serve the wallet's page and every page under it, and a new proposal being written stays while other pages show, a refresh or a replacement finished meanwhile too, until it's posted or cancelled (`ui/wallet/wallet-view.tsx`).
  **Check again** is an icon at the top of the wallet's page, of each page under it that shows what a read found, and of a proposal's sheet (`CheckAgain` in `ui/wallet/check-again.tsx`).
  - **Overview** opens with a two-tier balance card (`WalletBalance` in `ui/components/wallet-balances.tsx`): the total with how many coins and inscriptions and **New proposal** beside it, over an inset **Available**, **Protected** and **Pending** sub-band while some of the total isn't available.
    Under it sits the **Spend policy** card (`PolicyLines` in `ui/wallet/policy-lines.tsx`), each path showing its quorum tag, signer keywords and exact consensus timing before approximate subtext, clicking through to **Vault**.
    Then any refresh notice (exact unlock block height and block count first, approximate time as subtext) with **Refresh**, and the proposals section with the filters the **Proposals** tab has (**All**, **Needs signature**, **Ready**, **History**; `filterChoices` in `ui/wallet/proposals-section.tsx`): by default the ones waiting on a key this member proved (`waitingOn` in `spend/wallet-summary.ts`), then the latest five of the rest, with a link to all of them when there are more (**All 12**).
    Each proposal row shows its action icon, trimmed amount, destination, live signer keyword track and one status tag: **Needs your signature** when it waits on this member, and its status otherwise (`proposalTag` in `format/proposal-status.ts`).
  - **Proposals** lists every proposal, newest first, in the same rows with full filter controls and **New proposal**.
  - A proposal's inspector drawer is headed by its type eyebrow, trimmed amount and status badge in full, then a visual flow strip from the wallet keyword to its destination, a live **Signatures** checklist with each signer keyword and status, and a structured facts card: **To**, **Change**, **Fee** (exact SATS and sat/vB), **Spend path** (exact consensus wait over approximate subtext when relevant) and **Transaction** (`ProposalHead` and `ProposalDetails` in `ui/wallet/proposal-details.tsx`).
    A pinned bottom bar holds the next filled action (**Broadcast**, or **Sign with Saffron**) and the rest in the **⋯** menu beside it.
    **New proposal**, **Refresh** and **Replace** each open the proposal form on its own page; posting opens the new proposal's drawer, and **Cancel** goes back to the wallet's page.
  - **Receive** mirrors Saffron's Receive screen inside a centered card: a segmented **Bitcoin** / **Protected** switch (`Tabs`) over one short description, one QR code (`QrCode`), the grouped address (`AddressText`) and **Copy address**; setup's verification step shows both addresses as one-line `CopyValue` rows (`WalletAddresses`).
  - **Vault** frames **Keys**, **Policy** (with its script type tag, **Taproot** or **SegWit v0**, aligned on the right), **Wallets & devices** (when Saffron or WebHID is available: **Save to Saffron** and **Register on Ledger**, noting that Ledger registration isn't a backup), and **Backup** (**Files** with **Download backup** and **Download BSMS**, and **On chain**) as structured cards with hairline-divided rows.
    **Keys** lists each key first — its signer keyword (`SignerKeyword`), **Rename** for a member, and the key on one line with its middle trimmed where it doesn't fit and its last 16 characters always shown so narrow viewports wrap actions cleanly onto the next line (hovering shows the whole key and a click copies it) — followed by the private **Invite link** with **Copy link** so cosigners can open the wallet here and cosign.
    **Policy** has the miniscript with each key written as its name (`namedScript`; from stand-in keys until every key is in), shown by `ScriptText` in `packages/ui`: the keys bright, the numbers in the accent colour, the rest dimmed, with room after each comma and a line break allowed there.
    Once the wallet is built, **Show descriptor** and **Copy descriptor** sit beneath the script (revealing the raw output descriptor and its checksum together when opened), followed by **Spend paths**.
    **Backup** keeps recovery files (**Download backup**, **Download BSMS**) and **On chain** (below) apart from signer actions.
- **Wallet out.** Once every slot holds a key, each member's portal compiles the wallet on its own; **Receive** shows the ordinals address (receive 0) and the first payment address (receive 1), and **Files** under **Backup** warns, in one line, that other wallets don't know receive 0 holds inscriptions.
  **Save to Saffron** (under **Wallets & devices**, beside **Register on Ledger**) hands the backup file, with its key names, and the invite link to `addMiniscriptWallet`, and Saffron opens it with its seeds; for a wallet Saffron already has, such as one added from its descriptor or set up again from its backup, the window (**Keep this wallet's invite link and key names**) keeps the invite link, replacing any it had, and the portal's key names, and the portal says Saffron opens the page from that wallet now; **Download backup** and **Download BSMS** sit under **Backup → Files**, and the descriptor is under **Policy**.
  Either message ends with "Back it up there to see its addresses." until Saffron counts the wallet's backup as saved, which its answer says (`backedUp`; `savedToSaffronMessage` in `setup/to-saffron.ts`).
  A Saffron from before its answer said so sends no `backedUp`: the reminder then follows a wallet it added, which it still has to back up, and not one it already had.
  The BSMS file is BIP129's descriptor record, unencrypted: `BSMS 1.0`, the descriptor without its checksum and with `/**` for each key's `/<0;1>/*`, the path restrictions `/0/*,/1/*`, and the first address (receive 0, the ordinals address), which a signer that reads it checks against its own derivation.
  Anyone with the link can fill an empty slot and write any fingerprint in a key's origin, so before anyone sends coins, each member finds their own key among the slots (whole on hover or when copied) and compares all of it, outside the portal, with the xpub their own wallet exports (fingerprint case and `h` or `'` don't matter; Saffron checks its own key when the wallet is added); if none matches, they stop.
  Comparing a few characters at the start or end isn't enough: whoever knows a key can choose a chain code that makes another key's last five or so characters match it in about 2^32 hashes.
  The last 16 that each row shows are far beyond that.
  Then all members compare the two addresses and who can spend with each other and with their own wallets.
  For multi-key wallets assembled in the portal, setup's second step asks cosigners to match addresses across their own wallets to confirm no key was swapped (`keyCheckHint`, `useKeyCheck`), until this account presses **Done** in this browser; single-key wallets, **Receive**, and **Vault → Keys** stay clear of repeated reminders.
  Only a page that watched the wallet's last key arrive shows setup's steps, so a member who opens the wallet later goes straight to its page and is asked for neither check.
  The descriptor checksum isn't part of that: a member who swaps a key can keep it the same (**Backup** in section 9).
  Saffron also refuses a wallet with a key that claims one of its seeds' fingerprints but isn't that seed's key, whichever of its seeds holds another of the wallet's keys (section 9, Import).
  Whoever sets the wallet up writes its heights, so each member's portal reads the tip from its own Esplora and builds no wallet when the setup claims a height above the tip (the member's portal shows the error with **Try again**).
  A path whose `after` block or date has passed (a date against the tip's median time past) can spend at once: who can spend marks it **Can spend now**, or shows the wait each coin still has when the path also has an `older`, and a warning says so before anyone funds the wallet, in the same terms: such a path "can spend now", or "can spend each coin once that coin's own wait is over" (`openedLockWarning`, which tells of a path with no `older` first).
  Both are held to the tip of the page's latest read of the chain, and to the tip the wallet was built at until that read lands (`tipOf` in `apps/portal/src/ui/wallet/wallet-scope.ts`), so on a page left open **Check again** shows a block or date that passed meanwhile; a read that fails says so at setup's second step as on the wallet's page (`ReadProblem`), and takes nothing back, since a block that passed has passed: they stay at the tip of the last read that worked (`tip` of `useSpending`).
  That is also how an inheritance path opens in time, so the wallet keeps working afterwards.
  Each `after` path at a height still to come shows roughly how long until it opens, at 10 minutes a block; one at a date shows the date in UTC.
- **Backup on chain.** **On chain** under **Backup**, below **Files**, inscribes the backup file's text for good, so a member who lost the file finds the wallet from their recovery phrase alone.
  The portal builds it and Saffron pays (`backUpOnChain` in `apps/portal/src/onchain/onchain-backup.ts`, the transactions in `packages/core/src/inscriptions`): the portal asks Saffron to connect, checks Saffron is on the wallet's network, and `sendBitcoin`s the commit, at Esplora's middle rate, which the reveal pays too, to a Taproot address whose one leaf is `<reveal key> OP_CHECKSIG` and an ord envelope: content type `text/plain;charset=utf-8`, metaprotocol `saffron`, metadata a CBOR array of one lookup tag per key that opens the backup (`taggedHash("saffron-backup/key", x-only key)`, Taproot's unspendable key left out), and the text as the body.
  The reveal key is new for each backup; it and the exact text wait in the browser's storage until the reveal is in a block, so a page closed after Saffron paid goes on with the backup when the row shows again (`finishBackup`), and the portal waits up to 30 seconds for Esplora to see Saffron's payment.
  A backup counts once a block holds its reveal, and not before.
  A reveal in the mempool is dropped when its fee falls under what the mempool keeps, and goes with the payment it spends when that one is replaced: Saffron's **Speed up** pays the commit's address the same amount in another transaction, and **Cancel send** pays it nothing.
  Only the reveal key spends a commit, the replaced one's as the first one's.
  So a finder passes over a reveal that isn't in a block (`findBackups`), in the portal's row and in Saffron alike, and the key is kept until this browser reads the reveal in one.
  A wallet keeps a list of waiting backups (`pending-reveals.ts`), each stored before Saffron is asked, since the page can go away while Saffron's window is open.
  A refusal drops the key only when the portal knows the payment didn't go out.
  It keeps the key on `-1005`, an internal error or `4100` from `sendBitcoin`, since Saffron can lose the broadcast response, stop or withhold a reply after the portal's origin becomes an ord server.
  All wallets share one entry in `localStorage`, so `changeReveals` holds a Web Lock across its read and write and releases it before asking Saffron or a server.
  A late payment answer records only the payment's txid, leaving another tab's reveal intact.
  A tab whose reveal attempt has since been replaced or whose key is gone asks the user to reload.
  While one waits, the row says what this browser knows of it (`waitingBackup`) and offers **Check again**, which looks as the row does when it opens: Saffron was asked and the page hasn't heard its answer, with **Back up on chain** beside it; Saffron paid, naming the payment's txid, with **Pay again** for a payment that never arrives; or the reveal is out and waits for a block to confirm it, with nothing to pay.
  `backUpOnChain` starts another over one that waits only from those buttons, after looking once more for the one that waits, and starts none when that look reveals it; `finishBackup` reveals each commit Esplora shows, so a payment that turns up late is revealed and filed too.
  The reveal follows from the record and the commit coin, so its inscription ID is known before its broadcast; the record keeps it then (`attemptedInscriptionId`), apart from the ID of a reveal the last look found out (`inscriptionId`), which alone makes the stage the last one.
  If an older record holds only the broadcast reveal's `inscriptionId`, the portal uses that ID to check for confirmation and finish filing the backup.
  So a reveal that may have gone out (**Lost broadcasts** in section 7), or whose page closed before the broadcast's answer, is found again: a look that no longer finds the commit coin asks Esplora for that reveal, and files it if Esplora knows it.
  One that didn't go out is broadcast again by the next look, since its coin is still there, and while Esplora shows neither the coin nor the reveal, the backup waits as before.
  A reveal that is out is read the same way at every look: the reveal first, and the commit's address only when Esplora doesn't know it.
  One Esplora knows is filed, at every look, which keeps its place in the index, and once a block holds it the record and its key are forgotten and the row shows the inscription.
  One Esplora no longer knows isn't out, whatever the record said, so the backup falls back to a paid one: a look that finds the commit coin listed again, or the coin of a payment that replaced it, reveals that coin, under a new inscription ID when the coin is another, and with no coin listed the row says what it said before the reveal went out and offers to pay again.
  Where several coins of the commit's amount sit at its address, the reveal spends the payment Saffron answered with, and any of them only once Esplora no longer lists that one, as after a fee bump (`reveal`).
  One backup takes one reveal: while Esplora knows it, another coin of that amount at the address, whoever paid it, is left there, where only the reveal key spends it.
  Known low: a fee bump gives the wallet's payment another ID, so with somebody else's coin of the amount at the address too, the reveal may spend theirs and leave the wallet's there for good once the key is forgotten; the backup is kept all the same, for the one payment it always costs.
  Known lows: the waiting backups are this browser's, not an account's, and each keeps its reveal key unsealed, so they outlast a sign-out: another account that opens the same wallet here sees them and can finish them, and whoever reads this browser's storage can spend a commit that waits with its key alone, which is the commit address's Taproot internal key, and so take the payment and leave no backup made, the most that key is good for; a backup counts as kept whatever block it says the wallet was made at, so one written by somebody else who knows the keys, naming a later block, reads as kept and restores a wallet that looks for its coins from that block; a backup Saffron was asked for and never paid, as when the page closed with Saffron's window open, stays on the list for good, since nothing tells it from one paid and not yet seen, and costs one Esplora read whenever the row opens; a reveal that keeps failing, at its broadcast or its filing, ends every look with its error, so the row reads nothing after it, the index included, and offers only **Check again** until a look ends; a member whose browser doesn't keep the record, another cosigner or the same one in another browser, is offered **Back up on chain** while the reveal waits for its block, and paying then inscribes a second backup; a reveal the mempool dropped pays the fee its commit fixed, so it is refused again until the mempool takes that fee; and one block counts as for good, so a reorganisation that drops a reveal after its key was forgotten isn't looked for.
  The reveal spends the commit whole to BIP341's unspendable key with no script tree: 330 SATS nobody can spend, so no wallet holds the inscription or spends it by mistake.
  Not to OP_RETURN: Bitcoin Core's `sendrawtransaction`, which every Esplora's broadcast calls, refuses to burn SATS there (`maxburnamount`).
  So an inscription whose sat reaches the commit is lost for good, on that key or in the fee.
  Saffron pays the commit as any site's `sendBitcoin`, which takes a payment coin carrying an inscription when plain bitcoin falls short (`preferCleanCoins`, section 8), and its window can't know what a site's payment is for, so it says only that the inscription may end up with the recipient.
  The row says the rest wherever it offers to pay (**Back up on chain** or **Pay again**): if Saffron's window warns that the payment spends an inscription, reject it, since the backup would destroy the inscription.
  The portal broadcasts the reveal and files it with the relay's backup index (**Relay**, below).
  The row looks the wallet up there by its keys' tags and shows the inscription, linked to ord, when a backup found, so one in a block, keeps the wallet for every member (`keptBackup` in `packages/miniscript`); otherwise **Back up on chain**, with Saffron in the browser.
  It looks once the member presses **Look for a backup**, or by itself when this browser has a backup under way to finish (`AskedOnChainBackup` in `ui/wallet/backup-section.tsx`): **Vault** is also where a member copies the invite link or reads the policy, and a look tells the index which keys belong together.
  When what this browser keeps of backups under way can't be read, the row shows that error in place of the button, and the rest of the page stays (`backupStart`).
  It does when each of the wallet's keys, Taproot's unspendable one aside, restores the wallet from it as Saffron restores one from a backup (`restoresFrom`): the index files it under that key's tag, and its reveal carries the tag and is in a block (`findBackups`), the key alone opens it to this descriptor on this network with a name for each key as `checkKeyNames` asks, and it names the key's path unless that is one of BIP138's common paths.
  Anyone who knows the wallet's keys can write a backup and file it, so a cosigner's backup that only their own key opens, or that Saffron couldn't restore the wallet from, leaves **Back up on chain** offered to everyone.
  It isn't the backup step, which still wants the file: anyone who learns one member's xpub can find the backup and read the whole wallet from it, which the row warns about, and the index learns which tags a seed asks for together.
  Saffron's details show the same, from the index of the wallet's portal, or the default portal's for a wallet that isn't at a portal yet, so a wallet that moved to a portal that didn't inscribe its backup shows none there (`walletBackupOnChain` in `background/services/backups-on-chain.ts`), with **Back up on chain** opening the wallet in the portal.
  On **Restore from chain**, **Find backups on chain** checks the default portal's index for every BIP87 account below the seed's next account number and 10 more, using each account's tag.
  To search another portal, make it the default.
  The index's limit per tag also bounds the search, a refusal shows the HTTP status, and a connection error names the portal Saffron couldn't reach.
  The search offers **Restore \<name\>** once for each wallet Saffron lacks that one of those keys can restore (`restoresFrom`).
  It skips copies that key can't restore and backups whose descriptors the engine refuses, so a bad copy filed first still leaves the wallet's own backup to be found.
  Any other engine failure stops the search.
  A backup's key comes from its wallet's public keys alone, so anyone who knows one of them, a cosigner or a site given `getMiniscriptKey`, can write and file one that the seed opens, with the user's key beside keys of their own and the name of a wallet the user had.
  So **Restore \<name\>** first shows what the wallet is, as a site's window shows one (`reviewImport` and `walletReview` in `background/services/wallet-review.ts`, `WalletReviewSections` in the popup and the window): its keys with the seed's own marked, who can spend with the keys Saffron holds marked **(yours)**, which keys it doesn't hold spend alone, what this Saffron completes alone and the two addresses to compare with the cosigners' wallets, under a warning that anyone with one of its keys can file a backup under the wallet's name, and that only the two addresses show it is the user's.
  It shows no checksum, which a filed twin can match.
  **Restore wallet** there adds it under the backup's own name, as **Add wallet** on the same screen adds pasted text (section 9, Import), and is off for a wallet Saffron would refuse, with the reason.
- **Opening a wallet from its backup.** A wallet can outlive what the relay keeps for it, on a relay that dropped the events an earlier version kept (**Relay** below) or one that started fresh, so **Open backup**, on the start page and in the menu of the account's wallets, sets the wallet up again under a new secret (`restoreWallet` and `restoredWallet` in `apps/portal/src/setup/restore.ts`).
  Choosing another file, dismissing the selection or ending the session discards a pending file read and any error it returns (`pickBackup`).
  The portal holds no keys, so it reads the file's header, then asks for one of the wallet's keys: pasted as `[fingerprint/path]xpub` (a Saffron user copies theirs from the wallet's details), or **Use a Ledger**, which reads the device's key at BIP138's common paths for the network (accounts 0 to 9 of BIP87, BIP48's two scripts, BIP86, BIP84, BIP49 and BIP44, BIP87's first) and then at each path the file names, until one opens it; a file naming more paths than a Saffron wallet has keys is refused (`openWithKey` and `openWithLedger` in `apps/portal/src/setup/open-backup.ts`); a key that doesn't open it is refused.
  Saffron's **Share in portal** does the same with the backup and key Saffron hands over (`apps/portal/src/ui/pages/open-page.tsx`), unless the account's list already has the wallet, which it opens as listed instead.
  The key that opened the file is this account's, so the list remembers its slot as one this account added, and the proof card starts there; a wallet Saffron hands over has that key confirmed as it is set up, so no card shows (**Setup, keys and members** above).
  The engine reads the backup's descriptor; the setup text is a descriptor, the wallet's BIP388 template with Taproot's unspendable key written out, and each other key goes in one slot with source `backup`, even when two Taproot leaves use it, named as the backup names it.
  Before posting, the portal compiles that setup and its slots and refuses the file unless they give the backup's own descriptor.
  The account's list keeps the copy under that descriptor as the engine writes it, not as the file does, say without its checksum: the list knows its wallet by the descriptor the events build (`isKeptWallet`).
  It posts them one at a time and stops unless the relay sends them all back as posted within 30 seconds of connecting (`createWallet`); a new wallet's setup, from **New wallet**, is posted the same way.
  That covers the posts; a relay that later replays the events differently leaves a slot empty or builds another wallet, which members catch by comparing its addresses with their own wallets', as at setup.
  The wallet starts again with no proposals: each member reads its coins again.
  Everyone checks the restored wallet as at setup.
  A wallet the relay has nothing for and the list keeps no copy of says to open its backup.
- **Reading the wallet.** Each member's portal reads the wallet itself: it scans receive and change together with a gap of 20, asking about each window in bulk as Saffron does (`usedAddresses` in the chain client), deriving addresses in the engine worker a step at a time as the scan reaches them, up to the same ceiling as Saffron's own scan (`maximumAddressIndex` in core, 20,000; past it the read fails with an error), reads each used address's coins and transactions together from Esplora, 6 addresses at a time (up to 12 requests in flight, as in Saffron's own sync), and asks ord about every confirmed coin, as Saffron does.
  It shows the total with its coin and inscription counts and, as Saffron's Home does, what is available, pending (unconfirmed or not yet indexed by ord) and protected (`balancesOf` in core).
  Coins follow the extension's rules: confirmed only, receive 0 and inscribed coins protected, coinbase maturity.
  **Check again** reads everything again, and so does a new proposal; signatures and cancels only view the proposals again against the last read (`spendingLoader`).
  Esplora's fee estimates are asked for while the wallet is read, and what the read throws is the error shown when both fail (`readChain` in `apps/portal/src/spend/spending.ts`); the build reads Esplora's tip the same way, while the engine compiles and derives (`buildWallet`).
  A read that fails says which server failed it, since Esplora and ord fail apart.

### Proposals and signing

- **Transaction events.** Small, and without PSBTs:
  - `proposal {transaction, path}`: the unsigned transaction as hex and the spend path, read field by field into the engine's path shape (`parseSpendPath`), so a path nested deeper than a real one is skipped instead of breaking the fold.
    A proposal is the transaction along its path, and the first one for each pair is the wallet's, so nobody can take an honest proposal's place by posting the same transaction along another path, before or after it.
    Each member reads the change index from the transaction against their own read.
  - `signatures {txid, signatures}`: raw signatures, from 1 to 1,000, for every proposal of that transaction already posted.
    A proposal posted later starts without them; signing it again posts them for it.
  - `cancel {txid}`, for every proposal of that transaction its author already posted, which counts only while no signatures event for that txid adds a signature that verifies, whenever that event came, so nobody can withdraw a proposal others have signed (a signer whose window was open when the cancel came still signed it), and junk signatures can't keep one from being withdrawn.
  Members fold them the same way, in the relay's order: one proposal per transaction and path with its coins, its author, its signatures events (with their place among the events) and whether its author cancelled it.
  Only members' proposals and signatures count (**Members** above).
  A proposal along a path that isn't one of the wallet's is left out, so posting one transaction along many made-up paths can't make each signatures event count many times.
  Signatures for an unknown proposal are ignored.
  Which proposals replace which, and whether any signature verifies, need chain reads, so they are each member's own view.
  The portal shows nothing of the wallet until the relay's replay ends, then folds once, and again on each new event; each proposal's transaction is read once.
- **Status.** Read from Esplora each time, so the events store nothing about the chain.
  Each proposal is first viewed on its own, 6 at a time.
  `viewProposals` indexes the wallet's coins by outpoint once for the whole set of proposals.
  It checks conflicts against that read alone and includes coins spent by mempool proposals when checking replacements.
  Checks that need no reads come first, so a hostile proposal costs each member at most two reads before it shows as invalid:
  - invalid when its path isn't one the engine can finalize (`signablePaths`), or an output has no address;
  - confirmed or in the mempool when Esplora has the transaction and every input was at one of the wallet's addresses, and invalid when Esplora has it but it spends other coins.
    A transaction in the mempool that spends only the wallet's coins took the wallet's keys to sign, so only then are the coins it spends read, from their funding transactions, since Esplora no longer lists them (`coinsSpentInMempool` in `packages/chain`).
    Those coins count as the wallet's for every other proposal, and the proposal is checked as the wallet was before it went out, its own change address taken as unused.
    That check gives its fee, and its rate at the size Esplora reports for it, witness included, since a copy along a path with a smaller witness pays more per vB than this copy's estimate; it also offers **Replace**.
    It holds the change index it pays (the first, for one paying two, which only signers who skip the check make), even when the wallet was read before it went out or it fails its check;
  - replaced, when it would otherwise be collecting, cancelled or conflicted, once a proposal that spends every one of its coins and ranks above it is in the mempool or confirmed, or is open with a signature that verifies; and when it would otherwise be ready, only once that proposal is in the mempool, confirmed or ready itself (`isComplete`).
    A ready proposal's signers can broadcast it whatever the list says, so one member's key, signing a replacement that pays more, doesn't take **Broadcast** from what the others completed: both stay open until the replacement has every signature it needs.
    One spending only some of them leaves the rest free for another transaction that could confirm beside it, so both stay as they are.
    Proposals rank by what Bitcoin's own replacement rule looks at first: one in a block first, then the higher fee, so a replacement that pays more ranks above one in the mempool, and only between transactions that pay the same, the one first proposed earlier.
    Copies of one transaction pay the same fee whatever their paths, so they rank together.
    A member without a key can't change what a signed transaction pays, and an honest replacement pays more, so a copy posted early or late along another path changes nothing.
    One nobody has signed doesn't replace, so a member without a key can't take a signed proposal off the list; until the replacement has a signature, or every signature it needs when the one it replaces is ready, both stay open, and at most one of them can confirm anyway.
    One replaced in turn doesn't count, since an honest replacement spends every coin of the one it replaces.
    Copies of one transaction along different paths never replace each other: they are the same transaction, so both stay open and either finalizes it.
    A replacement is how a fee bump works, before a proposal is broadcast or after, and the only way to drop a signed proposal.
    Every proposal is viewed on its own first, then in rank order, and each coin remembers the two best transactions spending it that replace, so a wallet full of proposals sharing coins is ranked in one pass;
  - conflicted when it spends some coins but not all of a proposal in the mempool, or of one proposed before it that can still confirm with a signature that verifies, since that one would be dropped and its other coins go free, and a proposal that one replaced could then confirm beside it.
    A ready proposal is held back this way only by one in the mempool or ready itself, for the reason it is replaced only by one (`isComplete`): otherwise a member could sign an older proposal of their own that spends more than its coins, cancelled until then, and take **Broadcast** from it.
    A member's own proposals share coins with an open one only to replace it, so this holds back only one built elsewhere; and when the first of its coins missing from the member's read went to another transaction, unless a proposal in the mempool spends it and this one passes the check with the coins that one spends, as a bump of it does.
    A replacement drafted while the one it replaces was open shares that one's change, so once that one goes out it fails the check and shows as conflicted, or as replaced when that one spends every coin of it.
    A conflicted proposal that passes the check with a signature that verifies keeps holding its change, since it can still confirm in place of what it conflicts with; one conflicting with a transaction nobody proposed fails the check and holds nothing;
  - invalid when the same `planFromTransaction` check Saffron runs refuses it against the member's own read of the wallet;
  - cancelled when someone cancelled it and no signature verifies.
    It still offers signing while it passes the check and no other proposal that can still confirm and spends other coins pays its change, and a signature that verifies reopens it, so a correct copy someone posted and cancelled first doesn't block the honest proposal;
  - invalid when another proposal that can still confirm (open, or replaced but signed) and spends other coins pays the same change address and comes first, since both could confirm: one in the mempool keeps it, then one that is ready, then the one whose first signature that verifies came earliest, then ones nobody has signed in the events' order, so a proposal coming back, or signed late, can't take a signed one's change, and one member's signature can't take a ready one's;
  - otherwise collecting signatures, or ready once the engine could finalize.
    A collecting proposal says who still has to sign, from its path's signer groups, such as "Needs 1 more: Bob or Carol" (`describeMissingSigners` in `packages/ui`), and lists who signed.
  Each `wsh` coin's funding transaction of an open proposal is read and checked once per view, the same way (`checkPreviousTransactions`), and kept aside: only a PSBT leaving for another signer (**Sign with Ledger**, **Download PSBT**) carries it, in each input, so views stay small whatever the funding transactions weigh.
  A proposal's signatures events go to `collectSignatures` together, as events, against the member's own rebuild, so each counts alone: one with a signature that doesn't fit or verify (such as one for the same transaction along another path) is left out and counted, the rest are combined.
  An engine that stops or runs out of time fails the whole read with its error.
  Outputs to the wallet's own change are marked whatever the status.
- **Proposing.** Send bitcoin (an amount or everything the path can spend) or send an inscription, to one recipient, at a slow, normal or fast fee.
  With **Max** on, the Amount is disabled and shows what the recipient would get at the chosen fee along the chosen path, and **Maximum** until the recipient is an address.
  The page works it out as the one output of the proposal **Propose** would post (`maximumAmount`, which calls `draftProposal`, in `spend/new-proposal.ts`), so a replacement's maximum counts the coins it keeps, and it follows the recipient, the fee, the path and each new read.
  A maximum **Propose** would refuse, such as coins that don't cover the fee or a replacement that pays too little, says why under the field.
  The path list shows the signable paths with what each has ready.
  The portal builds the transaction with core's own coin selection and runs the same check every member runs before posting it.
  Coins that another proposal which can still confirm spends (open, in the mempool, or signed) stay out, even on a read from before it went out, so a proposal never replaces one by accident, and an inscription such a proposal sends can't be proposed again.
  An inscription send moves its coin whole, so the form offers coins, each by its first inscription, and warns when the chosen coin carries more than one.
  When a newer read takes the picked coin away, the form says so and waits for a new pick instead of switching coins.
  A draft from Saffron's Send (`?draft=<handoff>`, section 9, Paths with cosigners) fills the form once: the portal asks Saffron for it with `openMiniscriptDraft`, which answers once, so a form that opens again meanwhile waits on the same answer (`redeemDraftHandoff` in `spend/handoff-draft.ts`).
  The page asks as soon as it has built the wallet, without waiting for the read of the chain the form opens after: a handoff lasts five minutes, and that read may take longer, or fail (`ComposeSection` in `ui/wallet/compose-section.tsx`).
  Saffron answers only the portal the wallet is at when asked (`walletForPortal`), so a draft made before the wallet's invite link moved to another portal is refused.
  The portal names the wallet its page built, by network and descriptor, and Saffron hands the draft to no other: an invite link can come to hold another wallet, whose coins and paths the draft's path, amount and locked coins say nothing of (`openDraftHandoff`).
  When Saffron refuses, the page shows why in place of the form, and **Start an empty proposal** opens one that has nothing of the payment, the coins locked in Saffron included (`ComposeForm` in `ui/wallet/compose-section.tsx`).
  That proposal is the member's own, so its history entry is an ordinary form's from then on, which going back to from another page opens as they left it (`startEmptyProposal` in `ui/navigation.ts`).
  The form stays open, unseen, while the member looks at another page, but closes whenever a read of the chain fails, so the draft, why Saffron refused one, and what the member changed the form to are kept outside it (`draftRefusalFor`, `keepDraftFields` in `spend/handoff-draft.ts`): the form that opens next shows the refusal until it is dismissed, or the payment as the member left it, never a recipient or an amount they replaced.
  The draft lasts while the wallet's page stays open; posting, **Cancel** or leaving the page drops it with all of that, and a form opened later starts empty (`walletLeft` in `ui/routes.ts`, as `ui/navigation.ts` moves between pages).
  Known low: only the form asks Saffron for the draft, so a payment handed to a wallet whose keys are still arriving, as while a cosigner sets it up again from a backup, waits behind the setup steps, where **Continue to wallet** opens the wallet's page; the member opens **New proposal** from there, and if the handoff's five minutes ran out meanwhile finds Saffron's refusal in place of the form, with **Start an empty proposal**.
  The history entry a payment's form opens in outlives the payment, so it is marked as one (`paymentEntry`), and opened again with nothing of the payment kept, by a reload or by going back to it from another page, it shows the wallet's page (`withoutLostPayment`).
  A tab that goes to another site leaves the page too, though the browser may keep the page as it was and show it again on Back: the payment is dropped as the page is hidden (`pagehide`), and a page shown again from that cache reads its entry as a reload would (`startRouting`).
  An empty form there would stand where the member last saw their payment, or why Saffron refused it, and knows none of the coins locked in Saffron: starting one is the member's own step, with **New proposal**.
  The page is the wallet's whatever it shows, and the pages under it count as that one page, so an invite the account answers **Not now** drops the handoff too, and so does leaving before the account's list was read, when the page had drawn nothing of the wallet yet.
  Dropping it also drops the answer Saffron still owes, which would otherwise fill a form opened later (`clearProposalDraft`).
  It names an inscription by the one the user picked in Saffron, whether or not it is its coin's first, with the coin Send showed it on (`outpoint`), whose postage and other inscriptions the user saw (`fieldsOfHandoff` in `spend/proposal-fields.ts`).
  Every pick, from Saffron or made in the form, is held as the inscription and the coin that carried it (`InscriptionPick`), and stands only while a coin free to send is still both (`pickedCoin`): once a read finds the inscription on another coin, the portal's first read after Send's included, or gone from this one while its others stay, the form has no pick and asks for one, and proposes nothing in its place.
  It also names the coins locked in that Saffron, which the form leaves out of what each path has ready, of **Max**, of the coins a proposal picks and of the inscriptions it offers, whatever the member changes in the form (`lockedOutpoints` of `DraftContext`, `freeCoins`, `freeInscriptionCoins`); a proposal made without a draft knows no locks, and neither does the check every member runs (`spendContext` in `spend/wallet-read.ts`).
  An inscription the draft names stays offered when the coin Send showed it on is locked, as the user picked it (`draftLocks`), and Saffron refuses to sign for it until the coin is unlocked (section 8); a locked coin the inscription has moved to since is left alone like any other.
  That leave is to send the inscription: while the portal's read doesn't find it on that coin, the coin stays locked like the rest, so no bitcoin the form is changed to send spends it.
  While that locked coin is the one picked, the form says it was locked when Send handed the payment over and that Saffron signs only once it is unlocked there, before the proposal is posted and a cosigner signs it (`isLockedDraftCoin`, `lockedPickMessage` in `spend/new-proposal.ts`).
  The notice is as of the handoff: the portal reads none of Saffron's locks afterwards, so it stays after the coin is unlocked.
  The draft and its handoff go with the session that held them (`onSessionEnd`), so the next account in the tab reads neither, and finds the wallet's page where the payment's form was.
  The card of every proposal still taking signatures says which inscriptions it moves.
  Change takes the first index past the wallet's last used one that no proposal that can still confirm holds (`freeChangeIndex` in core), within the gap of 20.
  An open proposal holds its change index, and so does one in the mempool.
  A replaced proposal holds its change index while its check passes and a signature verifies, because it can still confirm.
  A claim in an invalid, cancelled or unsigned replaced proposal holds nothing.
  A transaction already proposed along the same path is refused with a message, since the fold keeps the first proposal per pair; when that one was cancelled, the message says to sign it, which reopens it.
  A replacement is predictable (the same payment at one of three fees), so a member without a key can post it first: along another path it is a proposal of its own that ranks by what it pays, so it changes nothing, and posted and cancelled it gets signed instead.
  **Replace** opens the form on an open proposal, or one in the mempool, with the same recipient and amount, at the first fee choice that outbids the old one on its own, or Fast.
  Members rank proposals sharing a coin by what they pay, and nodes take a replacement for a transaction they hold only when it pays a higher rate and at least 1 sat/vB of its own size more in fee (`outbids` in core; Saffron's own bumps pay the least fee that does, `replacementFee`).
  Any member can broadcast a signed proposal, so every replacement pays that: the form uses at least the rate of each proposal it replaces plus 1 sat/vB, rounded up to a tenth (`replacementFeeRate`), and says so when no fee choice reaches it, as when estimates haven't moved since the old one went out; it refuses a replacement that pays less than any of them.
  Only the proposals the replacement keeps coins of count, so an unsigned copy of it along another path changes nothing.
  The replacement spends every coin the old one spends, an inscription send's included, and every coin of each proposal in the mempool or signed that spends one of the coins it keeps, and so on, such as a signed bump of the old one that added a coin, and may add coins; the form refuses one that leaves any out, since a bump of a bump that dropped a coin of the first could confirm beside it.
  One nobody signed is left out, so a member without a key can't steer a replacement into another proposal's coins or fee; once it gets signed, even after the replacement, the replacement, which was posted later, is held back for spending only some of its coins and has to be replaced again.
  Coins of a signed proposal that can't be signed now, such as one held back for spending only some coins of another, stay held too, since every member holds back a proposal spending only some of them.
  It keeps the old change index when it pays change, except for one in the mempool, which has used its change address, so its replacement takes a fresh one.
  The old proposal stays open until the replacement has a signature, or, once the old one is ready, every signature it needs.
  The form closes when that proposal is neither open nor in the mempool.
  A payment without change might have been a send of everything or one whose change was too small to keep, so a sweep needs Max picked again.
- **Signing.** **Sign with Saffron** calls `signMiniscriptTransaction` and posts the signatures it returns.
  **Sign with Ledger** is below.
  **Download PSBT** saves the member's own rebuilt PSBT, with every signature collected so far and each `wsh` coin's funding transaction, as a binary `.psbt` file for any other wallet; **Add signed PSBT** takes one back (binary or base64), keeps only the signatures `collectSignatures` accepts, and posts those the wallet doesn't have yet.
  A file is refused whole when it has no new signature, when a signature from one of the path's keys doesn't verify, or when a wallet already finalized it (`hasFinalizedInputs` in core), since the signatures then sit in the witness and can't be read back by key.
- **Ledger.** Chrome and Edge only (WebHID); other browsers don't offer it.
  The libraries load on first use, from `packages/ledger`, which the extension uses too.
  In every browser build, `@bitcoinerlab/descriptors` is replaced by a stub (`packages/ledger/build/without-third-party-descriptors.ts`, through `ledgerAliases`): `@ledgerhq/ledger-bitcoin` uses it only to derive the device's addresses a second time, and it would add a second descriptor, miniscript and curve library to the bundle, while the portal compares address 0 with its own engine anyway.
  The client warns in the console each time it skips that check.
  `@bitcoinerlab/secp256k1` is stubbed too (`without-third-party-curves.ts`): only that descriptor library imports it.
  - **Connecting.** Each action opens the Ledger (the browser asks which one the first time, then reuses it), checks it runs the network's app (**Bitcoin** on mainnet, **Bitcoin Test** on regtest, whose addresses are testnet's, so addresses are compared by script) at version 2.5.0 or later, the first that exports a BIP87 key without showing it, runs, and closes it.
    A Nano S can't run 2.5.0, so it can't be used; the outdated-app message says so.
    Device errors say what happened or what to do: no device picked, a locked device, the wrong app or none open, an outdated app, a request declined on the device, a Ledger that holds none of the wallet's keys, one whose key isn't on the proposal's path or has signed already, or a policy the app won't register.
  - **Keys.** **Use a Ledger** reads the BIP87 account key `m/87'/c'/a'` with its origin (account field, default 0; one account per wallet, so one key isn't in two wallets) and posts it with source `ledger`, through the same checks as a pasted key.
    It always shows Chrome's picker, since the key stays in the wallet for good, so a member with two Ledgers picks the one they mean; registering and signing use the allowed device when there is one.
  - **Registering.** The device signs only for a BIP388 policy it registered.
    The portal sends the engine's template and keys with the wallet's name fit to the device (1 to 64 printable ASCII characters, `ledgerWalletName`), after checking one of the wallet's keys has the device's fingerprint.
    The device shows the name, the policy (for simple multisig a plain description instead of the template, for many Taproot policies the description before the template) and every key, and the member checks the keys against the slots.
    Its HMAC is kept in this browser (`localStorage`, by the device's fingerprint and the policy's ID; it only lets that seed skip registering the same policy again, so it isn't secret).
    **Register on Ledger**, under the wallet in any browser with WebHID, registers and then shows address 0 on the device, which must pay the script of the engine's address 0.
  - **Signing.** **Sign with Ledger** first checks that the device holds one of the path's keys that hasn't signed yet (`checkLedgerCanSign`), since only the path's signatures count, then registers if this browser hasn't, without showing address 0, then sends the member's own rebuilt PSBT, with the change output's key origins and each `wsh` coin's funding transaction, to `signPsbt`.
    The device shows every output except the change, and the fee.
    Its signatures go into that PSBT (`withLedgerSignatures`) and through the same check as a signed PSBT file before they're posted.
  - **Tests.** Unit tests put Ledger-shaped signatures through that check (`partialSig` in `wsh`, `tapScriptSig` on a Taproot leaf, `tapKeySig` on the key path), and cover the app version check, wallet names, error messages, `checkLedgerCanSign` and the address 0 comparison across testnet and regtest encodings.
    `pnpm test:ledger` builds Ledger's Bitcoin Test app from a pinned commit in Docker (once, into the gitignored `.cache/ledger`), runs it in Speculos on a Nano S Plus with Speculos's test seed, and drives it through Speculos's REST API: key export, registering a `wsh` and a `tr` 2-of-3, address 0, the saved registration, a signature that a software cosigner completes into a transaction the engine finalizes, a member proof signed at the key's `m/87'/1'/0'` path (and refused for a key of another device), and a sign-in signed by the first payment address.
    `infra/ledger/lib.sh` names the app's release tag (`LEDGER_APP_TAG`) and the commit of `LedgerHQ/app-bitcoin` it points at (`LEDGER_APP_COMMIT`), since a tag can be moved.
    `build-app.sh` clones the tag and stops, naming both commits, when the checkout in the cache, new or kept from an earlier run, is at any other commit.
    To build another release, change both: `git ls-remote https://github.com/LedgerHQ/app-bitcoin.git 'refs/tags/<tag>*'` prints the tag's commit, on the line that ends in `^{}` when the tag is annotated.
    In Node, `@ledgerhq/ledger-bitcoin` keeps its own address check.
  - **Checking on a device.** Before a release: on a Ledger with a test seed, open **Bitcoin Test**, and in the tests' builds of the portal and Saffron (`pnpm --filter @saffron/portal build:e2e`, `pnpm --filter @saffron/extension build:e2e`) set up a 2-of-3 `tr` wallet with the Ledger in one slot (**Use a Ledger**) and Saffron in another; **Register on Ledger**, compare the keys on the device with the slots, and check the portal reports that address 0 matches (the device writes regtest addresses as testnet ones, `tb1…`, so they can't be compared by eye); fund the wallet, propose a send with change, **Sign with Ledger** and check that the device shows the recipient and fee but not the change; then sign with Saffron and broadcast.
    Repeat with `wsh`.
  - **Known lows.** **Sign with Ledger** is offered in every browser with WebHID, since no slot proves where its key lives, and a member whose Ledger isn't in the wallet gets an error.
    A registration kept in another browser, or a cleared one, means registering again.
    The device's reading of the policy is checked only at address 0 and by whether its signatures verify.
    The app refuses some wallets the engine takes: more than 15 keys (in Taproot the unspendable key counts), or, in a descriptor, one key in two Taproot leaves; **Use a Ledger** doesn't know that yet, so such a wallet is found out only at **Register on Ledger**.
    No test checks that the device hides the change; the device check above does.
- **Broadcasting.** Anyone with the link can broadcast a ready proposal, member or not.
  Ready counts signatures only, so on a path with hash locks the broadcaster types each secret in the proposal's card.
  The secrets stay in that browser: they are never posted, and the engine checks them as it finalizes.
  The engine finalizes along the path; the result must have the proposal's txid and be no larger than the fee estimate.
  A transaction Esplora already knows counts as sent, so the second member to broadcast succeeds too.
- **Refresh.** The wallet's page shows the same warning from the member's own read, and its **Refresh** opens the proposal form as a refresh (`/proposals/refresh`) along the wallet's first refresh path (section 9, Timelocks and Refresh): everything the path can spend goes to the next free change address, which the portal then holds like any proposal's change, and a refresh is replaced by another refresh to the same address (a fresh one when it is in the mempool).
  The members check and sign it like any proposal.
  Coins with inscriptions, or on the ordinals address, are left out, and Refresh isn't offered when every coin that opens soon is one of them; each inscription is refreshed with an inscription send to the ordinals address.
  Known low: Refresh stays offered while a refresh proposal waits for signatures, and a second one finds no free coins.
- **Known lows.** Invalid and conflicted proposals stay in the list.
  A member can post unsigned proposals that hold coins until they cancel them or another proposal replaces them.
  A proposal replaced by one the change rule then refuses stays replaced.
  Dropping a signed proposal takes a replacement that pays more, even after fees fall, and dropping a ready one takes a replacement signed in full.
  A new proposal may spend a cancelled one's coins, so signing the cancelled one back open, which a signer whose window was open when the cancel came may do, drops the new one when the cancelled one pays more, or holds it back when the cancelled one also spends other coins, unless the new one is ready by then.
  A cancelled proposal holds no change index either, so while one signer's window is open on it, another member may propose and sign a transaction paying that index; a member holding keys on both can then complete them both, and one change address is paid twice.
  The form leaves out inscription coins the check would refuse whatever the path (unconfirmed or not yet indexed: `inscriptionCoinProblem` in core), but offers one still locked on the path picked, which the check then refuses with its message.
  With every change index in the gap held, the form refuses every send, sweeps included, until a proposal confirms or is replaced.
  Saffron's own sends from a wallet one seed can spend alone don't know the portal's proposals, so one can take the change index of a signed proposal nobody has broadcast yet.
  Anyone who knows the descriptor can pay dust to a signed proposal's change address, which makes that address used, so every member's check (and Saffron's) refuses the proposal and it has to be proposed and signed again.
  A member flooding the wallet with proposals costs every member, on every load, up to two reads per invalid proposal, and for one that passes the check a read plus one per funding transaction on a `wsh` wallet, and engine work, plus CPU per proposal that grows with the wallet's coins.
  While events keep coming faster than a view takes, the last finished view stays on screen.
  A proposal made while a fresh read is still loading uses the previous read.
  Statuses change on new events and **Check again**, not on new blocks.
  A new proposal reads the wallet again; a signatures or cancel event only views the proposals again against the last read.
  One load (a wallet read when needed, then a view) runs at a time: calls coming meanwhile wait for it, and only the latest runs, so a burst of events costs every member at most two reads and two views.
  Each view rebuilds every proposal that passes the check through the engine and checks its signatures events in one more engine call, which rebuilds it again, plus a signature check for each signature not posted before.
  Each engine call also parses the wallet and works out its paths again, a fixed cost that a wallet flooded with small proposals multiplies.
  **Sign with Ledger** and **Download PSBT** copy each `wsh` coin's funding transaction into its input, so on a proposal spending many coins of one large transaction they take long and make a large PSBT, as the format asks.
  Each call derives every key of the wallet once for each coin, so a proposal spending hundreds of coins of a wallet with many keys takes seconds to view, and one near the size nodes relay longer; broadcasting that one takes seconds more, since rust-miniscript's interpreter checks each signature against a fresh sighash pass.
  Sign with Saffron stays offered after this member has signed.
  A wallet's events are capped at 8,388,608 characters, so anyone with the link can fill them with junk and stop all posting; the members then set the wallet up again under a new secret with the same template and keys, which builds the same wallet.
  A body shorter than 256 characters counts as 256 (`minimumCountedLength` in the protocol), so the cap also bounds how many events a wallet keeps and a join replays, 32,768, however short the junk.
  An event takes at most 1,000 signatures, so a proposal spending more than about 1,000 coins (fewer when a member holds several keys on the path) can't take its signatures; such a transaction is near the standard size limit anyway.
  **Replace** is offered only on a proposal with one recipient, since a proposal built elsewhere may pay several and the form keeps one.
  A proposal in the mempool whose own check fails ranks below every proposal sharing its coins, so a signed one that pays less shows as open until a node refuses it at broadcast.
  A proposal whose check fails while a proposal in the mempool spends one of its coins shows as replaced by that one, whatever failed.
  The check holds a transaction to 100,000 vB by its estimate, which counts the dearest signers, so one near the limit that would relay as signed is refused: a proposal in the mempool that big can't be replaced from the form, and on a wallet with that many coins Refresh, which spends everything the path can, fails with the message.
  Its check also takes every change address it pays as unused, so one that pays an address a confirmed transaction used still shows as valid.
  The form holds a replacement to the fee of each proposal it replaces, not to their sum, so one replacing two in the mempool (through an open proposal spending coins of both) can be refused at broadcast; a bump of a bump posted from outside the form may pay a higher fee at a lower rate than one in the mempool behind it, and be refused at broadcast too.
  The events' order decides which of two signed proposals sharing only some coins stays open, so signing an older cancelled one back open holds back a later signed one whatever it pays; **Replace** on the older one then spends every coin of both.
  A proposal held back by one that a third, which spends every coin of it, replaces shows as conflicted rather than replaced.
  **Replace** on a signed bitcoin send that a later signed inscription send shares a coin with must also spend that inscription's coin, which the check refuses as a plain input, so the send can't be bumped from the form.
  A signed proposal that the change rule refuses still holds its coins, and **Replace** isn't offered on it, so they stay out of new proposals until the proposal keeping that change confirms or is replaced.
  A proposal in the mempool is priced from Esplora's amounts, not checked against its funding transactions, so a lying Esplora skews only its shown fee, its rank among proposals sharing its coins and the rate **Replace** starts from; whatever replaces it is checked when viewed.
  A proposal in the mempool costs every member, on every view, a read of the spender and the funding transaction (as JSON, and as hex on a `wsh` wallet) of each coin it spends, again on each signatures or cancel event, and each copy of it along another path one more transaction read.
  Proposals sharing its coins also read the spender of the first one again.

### Relay and hosting

- **Relay** (`apps/relay`): a Cloudflare Worker that serves the portal too.
  It runs first on the relay's paths (`relayPaths` in `src/paths.ts`: `/events/`, `/accounts/` and `/backups/`, held to `run_worker_first` in `wrangler.jsonc` by `test/worker.test.ts`); any other path is the portal's build (Workers Static Assets), and one that isn't a file gets the portal's page, so `/wallets/<wallet ID>` loads the app.
  On its paths it routes `GET /events/<wallet ID>` WebSocket upgrades to the wallet's Durable Object (`WalletEvents`, by `getByName`) and `/accounts/<account>/…` to the account API (below), answers any other method or path with 404, and a `GET` without an upgrade with 426.
  The object keeps an ordered log in SQLite and uses the WebSocket Hibernation API.
  The portal sends `ping` every 30 seconds while a wallet is open, which the runtime answers with `pong` without waking the object (`keepAlive` in the protocol), so a member waiting for cosigners keeps the connection.
  A portal listener that throws ends the connection with its error, so the wallet doesn't go silent.
  Protocol (`apps/relay/src/protocol.ts`, imported by the portal): the client sends `join {token, after, account, session}`, which the wallet's object checks with the account's object, and gets every stored `message {sequence, author, body}` after `after`, then `ready {author}` with its own account's author; `post {body}` stores the body with its author and sends it to each joined socket with a live session.
  The author is the first 16 bytes of HMAC-SHA256 over the account under a secret of 32 random bytes the wallet's object makes at its first join and keeps (`walletAuthor`), base64url: the same for an account throughout a wallet, and unlinkable across wallets, so members never see each other's account.
  The portal learns its own author from `ready` and works out none: no member can test a guessed account against an author, such as an address that paid the wallet, which an address account's ID holds.
  The first join claims the wallet by storing SHA-256 of the token; a join without a live session of its account, with any other token, a post before joining, a message it can't read, a body over 262,144 characters or a wallet's events over 8,388,608 characters in all, a body counting as 256 at the least, gets `error {message}` and the socket closes.
  Known low: the relay can't tell a token from the one a wallet's secret gives, so whoever knows the ID of a wallet nobody has joined, which only its secret gives, can claim it with another token and keep the link's holders out; a wallet is joined as it is created, and one a relay lost is set up again at a new link.
  Each joined socket keeps its account and the hash of its session in its attachment.
  Before accepting a post or delivering it, the relay checks each distinct joined session with its account and closes sockets whose sessions expired or ended.
  If a session check fails to answer, the relay tells the sender that it didn't save the post and closes the sender's socket.
  Joins, posts and expiry run in order so each new member receives a concurrent post once, either in the history or live, and expiry can't delete the claim during a post.
  A wallet with a message is kept for good.
  A connection to a wallet with none sets an alarm `EMPTY_WALLET_SECONDS` (1 day) ahead unless one is set, and the first post clears it; when it fires on a wallet still empty, the object closes its sockets with `This link expired` and deletes its claim, so a wallet nobody posts in goes.
  The account API answers at the same origin over HTTP, with CORS for `PORTAL_ORIGIN` alone: `POST /accounts/<account>/sessions` signs in (`{text, signature}`, answered with `{session, expiresAt}`), `DELETE` there signs out, and `GET` and `PUT /accounts/<account>/wallets` read and write the sealed list (`{version, body}`; a `PUT` over a stale version gets 409 with the current list), each with `Authorization: Bearer <session>`.
  The relay disables per-request invocation logs (`invocation_logs` is off in `wrangler.jsonc`), caps HTTP request bodies on sign-in, wallet-list writes and backup registration before parsing (413 past the limit) and caps each incoming WebSocket text message by UTF-16 length (`maximumClientMessageLength`) before parsing JSON, and sets `Cache-Control: no-store`, `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`, `Referrer-Policy: no-referrer` and `X-Content-Type-Options: nosniff` on its HTTP answers (shared with the collections API through `readRequestBody` and `withSecurityHeaders` in `packages/chain/src/http.ts`); the portal's account requests ask for `no-store` and follow no redirects (`apps/portal/src/account/account-api.ts`).
  One `Account` Durable Object per account keeps SHA-256 of each session, the nonces it took (until their texts expire) and the list, and an alarm drops expired rows, set at each sign-in for when its nonce expires if none comes sooner.
  `exports` in `wrangler.jsonc` declares the three classes, each with SQLite storage, and a deploy sets them against the classes Cloudflare keeps for the Worker, so a first deploy creates them (`test/worker.test.ts` holds each binding to a declared class).
  The backup index answers at the same host, with CORS for any origin, since what it keeps is on chain (`packages/chain/src/backup-index.ts`, `apps/relay/src/backups.ts`): `POST /backups/<network>` with `{inscriptionId}`, a reveal's `i0`, reads the reveal from the relay's Esplora (Saffron's default for the network; tests set `ESPLORA_URLS`), refuses one that isn't a burned Saffron backup or carries more tags than a wallet has keys, and files the ID under each tag; `GET /backups/<network>?tags=<hex>,…`, 1 to 64 tags, answers `{filed}`, the IDs it files under each tag asked (`BackupLookup`).
  A finder refuses an answer that doesn't list exactly the tags it asked, or lists more IDs under one than a tag keeps (`parseBackupLookup`).
  One `BackupTag` Durable Object per network and tag keeps up to 64 IDs, and a lookup that finds none writes nothing.
  A reveal in a block is filed for good.
  One still in the mempool is filed too, since the portal files right after it broadcasts, and again at each look until it reads the reveal in a block, and kept while its tag has room.
  Once a tag is full, the oldest one filed that way gives way to a new filing, unless the relay's Esplora has it in a block by then, which keeps it for good as well (`withRoom` in `backup-tag.ts`, one read for each such backup, once); filing one again keeps its place, and a tag takes one filing at a time, so two at once can't each store over the other.
  A reveal in the mempool costs next to nothing to replace by another, so 64 of them carrying one key's tag would otherwise shut that key's real backup out for good; and a real backup, which nobody files again once its portal has read it in a block, must not go for having been filed early.
  A relay that kept backups before this rule checks each of those the same way before it gives way.
  Known low: 64 backups in blocks, each a paid inscription, fill a key's tag for good, so that seed doesn't find a backup filed later, which the row says when it files one, and the wallet doesn't read as backed up on chain from it; the filing is refused, and stays filed under the backup's other tags.
  An index that started fresh lists no backup filed before it; filing the backups already on chain again is planned.
  A finder asks for up to 64 tags at a time, learns from the answer which of them file each backup, and reads each reveal and opens it itself (`findBackups`), skipping one Esplora doesn't have, or has only in its mempool: what the index files there isn't a backup yet (**Backup on chain**, above).
  It keeps only the tags the reveal itself carries, and a reveal that carries none of those the answer files it under holds no backup it asked for, so it's passed over too.
  So the index vouches for nothing it lists: it can leave a backup out, but it can't file one under a tag the reveal lacks, nor change what the reveal holds.
- **Content Security Policy.** The portal's build writes `_headers`, which the Worker applies to the portal's files: scripts and workers only from the portal itself (plus WASM), connections only to its own origin, where the relay answers (`'self'` covers its WebSockets too), and the build's Esplora and ord servers, no frames, forms or base URL, no referrer and `nosniff`.
  `Cross-Origin-Opener-Policy: same-origin` goes with it, so a page that opened the portal's tab keeps no handle to send it on to an invite link.
  `Strict-Transport-Security: max-age=31536000` goes on every file and every HTTP answer of the relay but the `101` that opens a wallet's WebSocket, as on the homepage's files and the collections API's answers, so a browser that reached one over HTTPS asks for it over nothing else for a year.
  The Worker doesn't turn a plain HTTP request away itself, and its files are served without running it: Cloudflare's **Always Use HTTPS**, a setting of the domain's zone, sends each such request to HTTPS before it reaches the Worker (`docs/self-hosting.md`).
  The same file has a browser keep each file under `assets/` for a year without asking for it again (`Cache-Control: public, max-age=31536000, immutable`), since Vite names every file there by its contents: the scripts, the worker, the engine's module, the stylesheet and the fonts.
  Each of those files has a rule of its own (`portalHeaders` in `apps/portal/content-security-policy.ts`): the Worker's rules go by path, and it answers a path with no file with the portal's page, which one rule for the folder would have a browser keep too, at the address of a file another build wrote.
  The page itself, at every other path, is asked for again on each visit, as the Worker serves a file with no such rule.
  Known low: `_headers` holds 100 rules and Wrangler drops the rest with a warning, so past that many files the others are asked for again on each visit.
- **Hosting.** One Cloudflare Worker with Durable Objects serves the portal and the relay, so anyone can run their own (`docs/self-hosting.md`).
  `pnpm --filter @saffron/relay deploy:worker` builds the mainnet portal and deploys it with `PORTAL_ORIGIN`, the origin the Worker answers at, which every sign-in text names (`apps/relay/scripts/deploy.sh`).
  Locally `pnpm --filter @saffron/relay dev` runs it on 8787, behind the portal's dev server, and `dev:worker` runs it on 8788 as a portal of one's own would run, with the portal's last build, its own storage and `PORTAL_ORIGIN` set to that address.
  Saffron's own portal is that Worker at portal.saffron.money: `pnpm --filter @saffron/relay deploy:saffron` deploys it with that origin and has Wrangler attach the domain (`--domain`), leaving saffron.money for the homepage and the docs (below).
  A release build (`wxt build`) opens that portal and takes it alone as Saffron's own (`hostedPortalUrl`, `ownPortalUrl` and `isOwnPortal` in `apps/extension/src/config/portal.ts`).
  Every other build, the dev server's and the tests', takes the local portal on `127.0.0.1:5174` instead, at either loopback name (`localPortalUrl`; `pnpm --filter @saffron/portal dev`, or `preview` after a build; `vite.config.ts` pins the address), which runs mainnet as Saffron does, so whatever serves that address on a developer's computer is a trusted portal with no sign-in there.
  A release build reads no invite link at the local portal, so a wallet that a release build from before the hosted portal set up there is at no portal (section 5, Data model).
  Known low: a development build on the same browser profile keeps its wallets' links at the local portal only until a release build next saves the wallet state; signed in after that, the local portal lists such a wallet twice, as the account's list has it and under **Only in Saffron**, until **Share in portal** opens it again as the list has it.
  Saffron works with a portal of one's own once the user signs in there (**Portals**, under Provider below).
  Pointing a portal at its own Esplora and ord is planned, and so are limits for a portal open to the internet: no sign-in, events or index request is rate limited yet.
- **saffron.money.** The homepage and the docs are a second Worker, of files alone with no code (`apps/site/wrangler.jsonc`: Workers Static Assets on the custom domain saffron.money).
  The homepage is HTML and CSS in `apps/site/home` and one script, bundled from the TypeScript in `apps/site/src`, with `_headers` that set `nosniff`, no framing and no referrer on every file.
  Its popup is a drawing of the extension's, not the extension: the page's own HTML (`src/popup`) in the extension's tones, which `home/popup.css` copies from `packages/ui` and from the popup's own stylesheet (`apps/extension/src/ui/styles/app.css`), over sample wallets (`src/sample`).
  It works as a wallet does on that sample alone: it asks no server and keeps nothing, a send spends the sample's coins until the page is loaded again, and **Copy** shows its reply and writes nothing to the clipboard.
  Every address, key and transaction on the page is made up and fails its checksum (`src/sample/made-up.ts`), and the code on its **Receive** is noise that scans to nothing (`code`); the inscriptions are real ones, with their pictures in `home/assets/inscriptions`.
  The docs are VitePress over `docs/` itself, under `/docs`: `publishedPages` in `apps/site/.vitepress/config.ts` names the pages it publishes and their order in the sidebar (`index.md`, `developers.md`, `provider-api.md`, `self-hosting.md` and `recover.md`), and no other file under `docs/` reaches the build.
  A link from a published page to a doc that isn't published goes to that file in the repository (`linkToRepository`).
  `pnpm --filter @saffron/site build` copies the homepage into `apps/site/dist`, bundles its script as `index.js` and its stylesheets (`base.css`, `index.css` and `popup.css`) as one minified `styles.css` (esbuild), and builds the docs into `dist/docs` (sharing `/assets/instrument-sans.woff2` with the homepage), stopping at a page VitePress can't compile or a dead link; the package's `test` is that build, so `pnpm test` runs it.
  The docs' build ends by adding an exact per-file rule to `dist/_headers` for each file under `assets/` (`public, max-age=604800`) and under `docs/assets/`, which VitePress names by its contents (`public, max-age=31536000, immutable`; `buildEnd` in `.vitepress/config.ts`), each by a rule of its own as the portal's files are (**Content Security Policy** above), since this Worker answers a path with no file with its 404 page.
  The HTML pages, `index.js` and `styles.css`, which have plain names, stay uncached past revalidation so deploys take effect on the next visit.
  `preview` serves the build as the Worker does on `127.0.0.1:5230`, `dev` serves the docs alone with reloads on `127.0.0.1:5209/docs/`, and `deploy:worker` builds and deploys.
  The homepage's **Add to Chrome** is marked **Soon** and does nothing until Saffron is in the Chrome Web Store (planned), and its **Source** link and the docs' links into the repository answer only once the repository is public (planned).
- **Untrusted by design.** Neither the portal nor the relay is trusted with funds: each member's wallet reviews and signs on its own.
  Every event and wallet list the relay keeps is sealed under keys it is never sent: it sees which account joins which wallet and posts which body, the bodies' sizes and the sealed wallet lists, never what's in them.
  The same Worker serves the portal's code, though, so whoever runs it, or breaks into it, could serve a portal that reads the invite secret, the list key and the session of anyone who loads it: the privacy of what's in a wallet rests on whoever serves the portal, which is why anyone can run their own (`docs/self-hosting.md`).
  Through what it keeps and passes on, the relay could name the wrong author, to the members or to a portal about its own, or refuse service, and no more, since members check what they read themselves: a post it pins on a member is still checked like that member's own, and a member's cancel only withdraws a proposal nobody has signed.
  Known low: a portal told the wrong author for its own account has its member sign a proof for that author, so a relay can have another account read as holding that member's slot, with no signature that spends.
  Anyone signed in with the link can fill an empty slot with a key of their own and then prove it, so the members' check below is what decides whose wallet it is; a member can post any proposal or signature; each member's portal checks proposals and signatures against its own reads, and Saffron checks a transaction against its own read of the wallet before its window shows it.
  Saffron's approval window derives the addresses again from the wallet it is given, and the members' check outside the portal (each compares their own whole key, and all compare both addresses with their own wallets) is what catches a wrong key.

## 11. Provider

Built in milestone 5; connections, reads, events, messages, PSBTs, broadcasting and sends in Phase 3.
The methods and their rules are in [provider-spec.md](provider-spec.md), and those a portal calls in [portal-api.md](portal-api.md).
For dApp developers, [provider-api.md](provider-api.md) is the short reference and [developers.md](developers.md) the guide.
The common methods are the ones whose names and arguments ordinals sites already call on browser wallets (`requestAccounts`, `signPsbt` and the rest), and WBIP's `request` is the other way to call Saffron.

Connected recovery-phrase wallets can prove their protected and stable payment addresses together, then sign checked Ord.net listing and purchase packages.
Funding pages check confirmed receive and change coins for inscriptions and exclude known rune balances when ord provides them.
Wallet review traces unpublished parents from verified chain roots, requires indexed proof for listed inscriptions, and warns about known runes or assets ord cannot identify.
The serialized address update claims fresh payouts and change before signatures leave the wallet.
[Marketplace identity and packages](provider-spec.md#marketplace-identity-and-packages) owns the protocol.
The checks are `reviewMarketPackage` in `packages/core/src/transactions/market-package.ts`, and the methods are `marketHandlers` in the extension's `background/provider/market-handlers.ts`.

- **Page side.** `provider.content.ts` runs in the page's MAIN world at `document_start`, in the top frame only, on `https` pages and on `http://localhost` and `127.0.0.1`, and only in HTML documents.
  It defines a frozen, non-writable `window.saffron` that posts each call to the same window.
  `bridge.content.ts`, in the ISOLATED world, takes those messages and opens a port of its own (`saffron-provider`) to the service worker for each call.
  A page Chrome prerenders isn't the tab's top frame until the user opens it, so its calls wait for that (`prerenderingchange`).
  The port stays open while the user decides; the answer goes back to the page with the call's ID.
  If the port closes first, the page gets `-32603`.
- **Service worker.** It takes the origin from Chrome's sender data for the port, never from the page: the sender must be this extension's content script in a tab's top frame, on `https` or a local `http` origin.
  A page on an ord server Saffron reads gets `4100` from every method (**Page boundary** in section 12).
  Each method checks what it can without the wallet (network, parameters, the descriptor itself, a backup's header) before a window opens.
  The engine reads the descriptor or backup only once the site holds its one waiting slot, so a site can't keep the engine busy, and nothing about a descriptor a site sent is cached.
  A backup opens with Saffron's seeds, so only once the window has unlocked Saffron.
  The checks that need the unlocked wallet (which seed holds a key, whether it's already added) show in the window as a problem with Approve off; one that leaves nothing to show, such as a backup no seed opens, shows its reason alone, with Reject and its pause menu.
  A backup's descriptor the engine refuses shows Saffron's own reason, not the engine's, which repeats the site's text.
  Closing or rejecting such a window answers a trusted portal `-32602` with that problem, and any other site `4001` (section 11); only such a refusal reaches even a trusted portal (`RequestProblem` in `approvals.ts`; while a backup opens that is every error but a lock, Saffron's own, such as a damaged stored seed, included), and any other error in building the window's view, such as Saffron locking meanwhile, answers `4001`.
  Each request says who hears why it was refused, or failed once approved (`reasonsFor` on the approval in `approvals.ts`): any site, for a request about the wallet it's connected to, or only a trusted portal, for `requestAccounts`, `getMiniscriptKey`, `addMiniscriptWallet`, `signMiniscriptTransaction` and the portal's own methods.
  Any page may ask for those with no connection, and their refusals say what Saffron holds (what kind of wallet is active and whether its backup is saved, whether it has a seed, which keys and wallets, which coins), so any other site hears only `4001` with the message the user's own rejection gives, and the windows the user closes teach a page nothing.
  Before a window opens, a backup naming more paths than a Saffron wallet has keys (20), or holding more secrets than such a wallet's keys fill (`secretSlots`, 20), is refused, so a file a site wrote bounds what each seed tries.
  Known low: the view works through Saffron's seeds one by one, so a site timing the service worker's answers to its other calls while the window is open can tell roughly how many recovery phrases Saffron holds.
  A request from a page that left before it was read opens no window.
  One request per origin waits at a time; another gets `-32002`.
  A request's check before its window opens, and a window's view, keep that slot while they read, even once the page has left or the window closed, so a page that reloads itself can't stack reviews or keep the engine busy; a site asking meanwhile hears `-32002`, that Saffron is still reading.
  The view of a request whose site hears no reasons (`reasonsFor` above, asked by a site that isn't a trusted portal) keeps no slot: it reads what Saffron holds, so how long Saffron answered `-32002` after the page left would tell the site what the view found, such as whether a wallet here has the spend path `signMiniscriptTransaction` named.
  Those views run one after another for the site instead, the ones of a request its page left included (`afterHiddenReads` in `approvals.ts`), so they can't be stacked either, and the site asking again gets its window at once.
  The approval window (`approve.html?request=<id>`, a 380 × 640 popup) moves itself to the top right of the last focused browser window, under the toolbar, kept on its own screen: Chrome refuses to open a window mostly off screen, and the service worker can't see the screen.
  It unlocks the wallet first if needed, shows the requesting origin in full, wrapped rather than cut short, since the end of a long name such as `market.example.secure-wallet-verification-portal.com` is the domain that owns it, and lets the user pick the seed.
  Once the review is ready and its end is in view, the user can click **Approve** immediately, even if the pointer was already over it while the review loaded (`useApprovalPress` in `ui/pages/approve/approval-press.ts`).
  The review records the window position and size when approval becomes available (`windowPlacement` in `ui/window-placement.ts`).
  A primary pointer press must begin and end on the loaded button at that placement.
  If the window moves or resizes before or during the press, the review discards that click and any continuation of its double-click, records the new placement and asks for a fresh click.
  A fresh Enter or Space activates the focused button.
  Repeated key events from a held key are ignored.
  Assistive technology can activate the button through its native action.
  Another extension can close the window, which Saffron counts as the user dismissing it.
  Approve also acts only while the end of the request is on screen, measured as it is pressed (the scrolling area's `scrollTop` and `clientHeight` reach its `scrollHeight` to within 2 px): Saffron signs only what the review showed, a part never on screen wasn't shown, and no order fits every request on one screen, a listing of 20 coins for one; a request that fits needs no scroll.
  Nothing is kept: scrolling back, content that grows (**Show all**) or a smaller window closes it again.
  Nothing in a request scrolls on its own, since the measure reads only the request's one scrolling area: a message to sign is drawn whole, however long, where a box of its own would keep its end off screen with Approve none the wiser.
  The gate says the end was on screen, not that the request was read: a key or the scrollbar jumps there.
  Until then Approve is `aria-disabled` and the footer says **Scroll to the end to approve.**, both kept current as it scrolls and as its area or content resizes (`ResizeObserver`), but only the measure taken at the press decides (`useReviewEnd` in `ui/hooks/review-end.ts`, which Send's Review in the popup uses too, section 12).
  A resize is measured in the frame after it: the footer's line takes room from the request, so a measure made as the resize is handed over would resize what is watched, which Chrome reports as an error of the page (**ResizeObserver loop completed with undelivered notifications.**).
  The same checks apply to **Sign on Ledger** before the device starts.
  **Reject** and **Reject, and pause this site for a minute** remain available while the review loads and while the user reads it.
  A Connect window for a site already connected, which opens only to unlock Saffron, approves by itself, since it asks nothing new.
  A locked approval window's unlock screen offers no reset.
  The user can reset Saffron from the popup (**Confirming a removal**, section 12).
  While a view loads, which can take seconds when it reads the chain, `LoadingApproval` matches the incoming shell via the shared `ApprovalHeader` (pinning the active wallet's mark, name from `appState` and quiet badge such as **Listing**, **Purchase** or **No coins move** over the left-aligned full origin from the service worker), draws quiet `placeholderClass` skeleton cards matching the request with screen-reader status text, keeps **Reject** in the left cell it holds once the view loads, and reserves the right cell with a steady soft-accent placeholder.
  A direct listing shows its inscription before its payout. A batch of listing PSBTs starts with rows for the **Lists in all** summary.
  A lock while the window is open drops the view it showed, even one still loading, and unlocking, in the window or the popup, loads it again.
  The service worker loads a request's views one after another, so the one the window shows last is also the one approving acts on; Approve is refused while one still loads, one asked for while an approval runs loads only once it ends, and a reject while one loads answers `4001`, not an earlier load's problem.
  The Send, Sign message, Sign PSBT, Market and Broadcast windows pin the active wallet's mark and name in a top bar over the request title and full origin (`ApprovalLayout`).
  A request's problem and an approval's error show above the buttons, where a long view can't push them out of sight.
  They scroll in an area of their own, so however long they are, they can't push the buttons out either.
  Approving runs the action and checks the network again (and, for a key, that it's still the key the window showed), then closes the window, so a refusal shows in the window; if the user closed the window, or the site's tab went away, while it ran, the request ends with the refusal (its own code, such as `4901`, `-1003` for a failed read, or `-32603`; `4001` for a site that may not hear why) and the window closes.
  Rejecting is refused while the action runs.
  Rejecting or closing the window answers `4001`; the site's tab closing or navigating away drops a request that isn't running and closes the window.
  An approval whose broadcast may have gone out (**Lost broadcasts** in section 7) changes that for good (`broadcastUnknownOf` in `approvals.ts`): approving again sends the same transaction and answers its txid, and otherwise the request ends with `-1005` and Saffron's message, never `4001`, however it ends, a pause included.
  Every site hears it, whatever `reasonsFor` says: a site told the user rejected a payment that went out would ask for it again, and the message tells it nothing of the wallet, only that the user approved what it asked, as a txid would.
  A view loaded again after it, as after a lock, shows only that message, with nothing to approve, since a send's would build another transaction and pay twice.
  Approving again shows it too when the request has gone stale, where a stale request otherwise says to ask the site again (**Lost broadcasts** in section 7).
  A miniscript send keeps the path first broadcast, since another path can spend different coins.
  The window disables other paths while sending and keeps them disabled after a `broadcast-unknown` response from the service worker.
  The window holds a port of its own and sends on it every 20 seconds, so Chrome doesn't stop the service worker while the user reads.
- **Pausing a site.** Every approval window's **Reject** button carries a dropdown menu with **Reject, and pause this site for a minute**, while loading too (`RejectButton` in `ui/pages/approve/reject-button.tsx`).
  While paused, its requests answer `4001` without opening a window.
  The pause lives in session storage, since the service worker may sleep within the minute, so a lock ends it.
- **Connections** (Phase 3).
  The origins connected to a wallet on a network sit in that wallet's encrypted account state (`connectedSites`, read as none from states before Phase 3), so they lock with the vault and go with the wallet (`connections.ts`).
  Every wallet kind connects: a Ledger or miniscript wallet only on its own network, and a miniscript wallet only once its backup is saved (`connectProblem`), with a refused view (`RequestProblem` with `4100`) otherwise, whose reason only a trusted portal hears: any other site gets `4001`.
  `getWalletInfo()` tells a connected site which kind it is, and a miniscript wallet's BIP388 template without its keys (`wallet-info-handlers.ts`).
  Saffron runs one network, so `switchNetwork` and `switchChain` open no window: a switch to that network answers at once, and one to any other answers `4901` (`network-handlers.ts`).
  A miniscript wallet's coins spend along a path, so it gives sites no key (`publicKey: ''`) and no coins to sign: the methods that would answer `4200` (`scriptWalletError` before a window, `siteKeyWallet` in one).
  Its sends are built along each path the seed completes alone, from one read (`reviewSiteSends`); a path that can't make the send drops out, and if none can, the window shows why the plainest can't.
  The window lists the paths (`SpendPathChoices`, which Send's picker uses too) and asks for the chosen path's secrets, which approving checks (`sendForSite`) before the seed signs as Send's Confirm does.
  A method that needs a connection answers `4100` without one, and `-1004` while locked, so no site can open a window except by asking to connect or to sign.
  Each window's view saves the wallet it showed, and approving refuses once another wallet is active (`requireActiveSite`).
  Disconnecting from the site removes it from every wallet.
  In Settings, **Disconnect** removes the site only from the wallet shown under **Connected sites**.
  The list clears when the active wallet changes.
  If the wallet was switched or removed before the grant update, **Disconnect** returns `wallet-changed` without sending site events.
- **Portals.** The portal's methods (portal-api.md) answer a trusted portal alone (`apps/extension/src/background/services/trusted-portals.ts`): Saffron's own, always, and each origin the user approved `signInToPortal` from, kept in Settings (`trustedPortals`) in the clear like the endpoints, so a request is checked before any window unlocks Saffron.
  Any https site may ask to sign in, and in a development build an http one on localhost or 127.0.0.1 too (`canTrustPortal` in `config/portal.ts`).
  **Review sign-in** shows the full portal address, the wallet under **Sign in as**, and the miniscript wallets the portal will see for that choice.
  When several wallets can sign in, choosing another updates the list before approval.
  Before handing over the sign-in, Saffron checks the chosen seed's wallet IDs and names against that list and refuses if Saffron locked while signing in.
  Only a window that warned about trusting a new portal can add one to Settings, so a sign-in for an already trusted portal cannot put it back after removal.
  Above the buttons, the window explains that signing in opens the account where cosigners set up shared wallets and review payments.
  For a portal Saffron does not yet trust, the title is **Sign in to a new portal** and the window warns that signing in trusts it.
  Settings change one at a time, each over what the change before it wrote (`changeSettings`), so taking a portal off the list as another setting changes leaves it off.
  Settings drop a stored portal the build may not trust, such as a local one a development build trusted, and one that is the build's own, such as the hosted portal an earlier build trusted by a sign-in (`withBuildPortals` in `services/settings.ts`).
  Known low: the stored settings are read as Saffron wrote them, so a list of trusted portals that is no list there fails every operation, a reset included, since each reads the settings for the auto-lock time, until the extension's storage is put right by hand.
  A wallet's invite link at a portal the build may not trust reads as none (section 5, Data model).
  A portal sees the seed's miniscript wallets that are at that portal or at none yet, those at it as their backups keep them (`signInSeeds`, `signInToPortal` in `services/portal-signing.ts`), takes and hands back an invite link only to its own origin, redeems only the handoffs made for it, and has a key proved only over a member statement that names its own origin (`statementOf` in `provider/portal-params.ts`), since the proof counts at that portal alone (section 10, **Members**).
  Known low: a sign-in reads the seed's wallets before it signs, so a wallet whose invite link moves to another portal in that moment is still named to the portal signing in, with the link it had there.
  Settings → **Portals** lists them, Saffron's own first, picks the **default** that opens a wallet that isn't at a portal yet (`defaultPortal`, Saffron's own unless set), and removes one; removing the default makes Saffron's own the default again, and the wallets that are at that portal still open there.
  Saffron asks no host permission for a portal: it only reads a portal's backup index, which answers any origin.
- **Reads for sites** (Phase 3).
  `getAddresses`, the balances, inscriptions and coins answer from the last sync when it is at most 30 seconds old (`browsingSyncMilliseconds`, Home's interval), and sync otherwise.
  When the chosen protected address is beyond the first 20, each account read checks its supporting history, even while the site is using the first address.
  The check follows confirmed payments until it proves both the chosen address and the saved Receive window, or finds a full gap.
  If remembered addresses provide no next confirmation, it checks the other addresses in that gap for new payments.
  Saffron requires a fresh mainnet tip and discards the check if the user changes chain servers while it runs.
  If overlapping reads disagree on the last reachable confirmed payment, Saffron rechecks the protected addresses through the farther index before updating Receive.
  Account, address and wallet information reads check the grant again before returning their result.
  Reviews and sends keep their 15 seconds.
  `getBitcoinUtxos` lists the coins `spendableCoins` gives a send at the minimum fee rate, less those carrying inscriptions (plain bitcoin only), so it excludes protected coins and coins whose inscriptions a site’s PSBT could move.
- **Events** (Phase 3).
  Operations that change who is connected where (adding a wallet, from the popup or a site's `addMiniscriptWallet`, selecting or removing one), or the account a connected site may have (making a protected address the primary on Receive's page of them, or removing one), run inside `announcingChanges` (`site-events.ts`): it takes the connected origins and account before, runs the change, then sends `accountsChanged([address])` to sites connected after it and `accountsChanged([])` to sites only connected before, in the background, so a page that is gone delays nothing.
  If the new primary needs a history check, its sites hear `accountsChanged([])` before the read so they clear the old address.
  Session storage keeps the wallet ID until the verified account is announced.
  If a sync finishes while the account check is running, it resumes the announcement after that check ends only if the wallet ID is still pending.
  A change that leaves the wallet, the network and the account as they were sends nothing.
  Account reads and message signing use the wallet’s primary protected address.
  After `checkedPrimary` verifies the recovery window, the event reads the current site documents and rechecks their grants before dispatch.
  Selecting a different address to view on Receive leaves that account unchanged.
  Reads of coins, balances and inscriptions cover the whole wallet, every protected address among them, and a PSBT's inputs are signed by the coin, whichever address holds it.
- **WBIP** (Phase 3).
  `window.saffron.request(method, params)` and `addListener` come from `provider/wbip-page.ts`, which also pushes Saffron's WBIP004 entry into `window.wbip_providers` and `window.btc_providers`.
  A call goes over the same bridge as the internal method `wbip`, with `{ method, params }`; `provider-port.ts` hands it to `wbipHandlers` (`wbip-handlers.ts`, `wbip-signing.ts`), each of which calls the handler of the common method that does the same and reshapes its answer, so WBIP adds no window and no rule of its own.
  The page turns the answer into a JSON-RPC response, mapping the code with `wbipCodeOf` (`packages/provider/src/wbip.ts`), and turns `accountsChanged` and `disconnect` into WBIP's events.
  A site can listen for `networkChange` too, which never comes, since Saffron runs one network (section 14).
  A WBIP `signPsbt` with `broadcast` refuses in its view a PSBT Saffron doesn't complete (`completesTransaction` in core), and broadcasts the completed transaction as part of the signing approval.
- **Messages** (Phase 3).
  `signMessage` and `multiSignMessage` validate each message before opening the window. The window shows every message and the protected address that signs it. Approval checks the primary again, including its confirmed history beyond the first 20 addresses. Before releasing signatures, Saffron checks that the grant, wallet, primary and vault session still match the approval.
  Connect's approval checks the account it showed the same way.
  A text holding a Unicode directional control (`Bidi_Control`: the overrides, embeddings, isolates and marks, such as U+202E) answers `-32602` before a window opens (`directionalControls` in `message-handlers.ts`): the window would draw the characters after it in another order than the signature covers, so the text it shows could read as something the signed text doesn't say.
  A portal takes a message an address signed as that address's sign-in (`verifySignIn`), so a text that reads as a sign-in (`parseSignInText`) for another origin than the calling site's answers `-32602` before a window opens: signed, it would sign that site in to the other portal as the user.
  So does one that reads as a member statement (`parseMemberStatement`), whatever portal it names, since only `proveMiniscriptKey` signs those.
  A six-line marketplace challenge naming another host or port also answers `-32602` before a window opens.
  These checks run in `messageOf` (`message-handlers.ts`), which WBIP's `signMessage` and `signMultipleMessages` read their messages with too.
  WBIP's `signMessage` names the address to sign with, and the window's refusal of any other quotes it, so an `address` that isn't one of Saffron's network (`parseAddress`) answers `-32602` before a window opens, and the window quotes it as Saffron writes it (`addressOf` in `provider-params.ts`).
  `services/message-signing.ts` signs with that address's key (`addressKey`), wiped after.
- **PSBTs** (Phase 3).
  `signPsbt` and `signPsbts` check each PSBT's encoding, size, parse and `toSignInputs` before a window opens (`psbt-params.ts`), where an `address` must be one of Saffron's network and a `publicKey` 33 bytes, or 32, in hex, since the window's refusal of an input quotes them; the view reviews every one against a read at most 15 seconds old (`services/psbt-signing.ts`, Approval-time review in section 12), and a refused request shows its reason alone, with `-1003` for a failed read, `-1004` for a lock during the read, or `-32602` for an invalid request (`psbt-views.ts`).
  An inscription at risk gets a signing warning.
  A request to sign and broadcast can return `-1002` for that risk.
  A request whose every asked signature is a listing (`SINGLE|ANYONECANPAY`), from a recovery-phrase, private-key or Ledger wallet and not to be broadcast, is reviewed against its own inputs alone, with no sync, once a sync has scanned the account for the addresses it used (`listingOutpoints` in `services/psbt-signing.ts`, and `AccountState.scanned`).
  While the wallet holds a sync under 15 seconds old it is reviewed against that, with nothing read (`freshSyncResult` in `services/sync.ts`).
  Saffron reads every input of it, the ones it leaves unsigned too, so a coin of the wallet among those is still named: each input's funding transaction and its spender, with the tip, then the inscriptions of the wallet's coins from `ord` (`readListingCoins` in `services/listing-coins.ts`, with the coins from `unspentWalletCoins` in `packages/chain/src/spent-coins.ts`).
  An input is the wallet's when its funding transaction pays it to an address the account knows as its own (`ownAddressesForAccount`) and nothing spends it, in a block or the mempool.
  A coin found at a receive address no sync knew paid marks that address used (`recordPaidReceiveIndexes`), so Receive shows the next one.
  The snapshot may not hold such a coin's inscriptions, so `ord` is asked for the numbers of every wallet input's, the unsigned ones' too.
  A read that fails stops the rest from starting and holds the site's slot until the ones under way end (`withFundingReads`), as a whole signature's funding reads do.
  A request that spends outputs of more than `maximumOtherTransactions` funding transactions is reviewed against a sync instead.
  Known lows: a coin of the wallet at an address past those the account knows, paid since the last sync by another wallet of the same recovery phrase, isn't told apart among the inputs Saffron leaves unsigned; and a coin left out as pending is given back only by a sync, so one whose spend someone else's transaction replaced stays out of a listing until the next sync (`releaseReplacedSpends`, **Pending spends** in section 7).
  A child can sign a wallet output when a selected signature on its parent commits to the whole transaction.
  The review verifies the parent’s final txid and derives the coin’s amount, script and inscriptions from that reviewed parent before applying the ordinary wallet input checks.
  A co-signer input can use the reviewed parent or a full funding transaction supplied by the child.
  Either proof links the payments shown in the approval.
  Each PSBT is decoded once: `sitePsbtOf` passes the decoded transaction through `reviewChainedPsbts`, `parseSitePsbt`, `readSitePsbt` and `reviewSitePsbt`.
  The batch shares one lookup of the wallet's available coins by outpoint and looks up outputs of earlier PSBTs as their reviews make them available.
  The review marks PSBTs whose signatures commit to the same input, including inputs with a previous signature.
  A site sizes its PSBTs, up to 20 of 1,000,000 characters each, so Saffron decodes them only once the site holds its one slot (`check` in `signPsbtsForSite`): a site that isn't connected, is paused or has a request waiting is turned away with none read, and can't keep the service worker decoding.
  The site sizes each PSBT's inputs, `toSignInputs` and each entry's `sighashTypes` too, and every entry is read there, so more than 2,500 transaction inputs (`maximumPsbtInputs` in `psbt-params.ts`), more than 2,500 `toSignInputs` entries (`maximumToSignInputs`), cumulatively across all PSBTs in `signPsbts` (`sitePsbtsOf`), or more than 16 types (`maximumSighashTypes`) answers `-32602` as soon as the limit is crossed.
  WBIP's `signInputs` groups indexes by address, so Saffron applies the same limit to both the number of address groups (including empty ones) and the total number of indexes before reading any index.
  While Saffron is locked it can't tell whether the site is connected, so the PSBTs of any site that holds its slot are decoded, and one it can't read answers `-32602` with no window, as while unlocked.
  `pushTx` and `pushPsbt` likewise decode their one transaction, up to 1,000,000 characters, once the site holds its slot (`check` in `pushForSite`).
  A Legacy coin gets its funding transaction for the review (`withLegacyPreviousTransactions`), since the sync doesn't keep it and the coin's input can't be written without it.
  Approving checks the connection and the coins' locks again, takes each coin's key (`coinKeys`, as Send does), signs what the window showed and wipes the keys.
  The final connection check uses the same wallet state to check the locks on the inputs the signatures commit to, including before a combined sign-and-broadcast request goes out.
  A signing-only request returns the signed PSBT in the site's encoding.
  For a combined sign-and-broadcast request or a separate `pushPsbt`, `finalTransactionOf` in `provider/psbt-handlers.ts` extracts the raw transaction from the finalized PSBT.
  Saffron keeps only the wallet address reservations needed to avoid reuse (section 6).
  Signing a whole transaction or a partial payment drops the cached read so the next send checks for a spend the site broadcast elsewhere.
  A listing goes out only once someone buys it, so signing one keeps the read.
- **Broadcasting** (Phase 3).
  `pushTx` and `pushPsbt` each open a Broadcast window, including for a transaction Saffron just signed.
  The window shows the txid and the outputs, labels the wallet's own addresses, shows the full script for an output with no address (**Outputs** in section 12), and warns when the transaction spends the wallet's coins (`services/site-broadcast.ts`).
  The window takes a fresh wallet read and calls `reviewInscriptionDestinations`, which signing also uses to trace wallet inscriptions from verified input amounts to their destinations.
  A carrier that goes whole to someone else shows its inscriptions and the recipient address.
  A carrier that lands on an unprotected payment address of the wallet gets the same warning as in the signing window (section 8).
  When a carrier splits, pays a script without an address, or goes to fees, the warning names its inscriptions and gives the total count.
  Both the fee and the inscription trace use amounts from verified funding transactions, including for wallet inputs.
  A wallet amount that disagrees with its funding transaction stops the review.
  An Esplora 404 leaves the input amount unknown, and the window names the known wallet inscriptions whose destination depends on that amount.
  A failed read or invalid funding transaction stops the review.
  When every value is known, the window shows the fee and its rate at the final transaction’s virtual size.
  If the fee is unknown or ord has yet to index a wallet input, approval refreshes the wallet and compares the new Broadcast view to the one shown.
  A change requires the site to request approval again.
  The window reads the chain while the site holds its one slot.
  A review that fails shows its reason in the window (`broadcastOrRefused` in `psbt-views.ts`).
  The site hears `-1003` for a failed read or `-1004` for a lock during the read.
  Broadcasting records the wallet's coins it spends as pending, with its txid, and drops the sync, so the next read sees it.
  The read leaves coins spent in the mempool out, so a transaction spending a coin another transaction spent, whether Esplora lists that spender (`outputSpenders`) or it is a broadcast of Saffron's Esplora may not list yet (pending under another txid), is refused when it's reviewed and again just before it goes out, rather than shown as spending none of the wallet's coins and then replacing that transaction, perhaps the user's own send.
  Asking Esplora keeps this after a lock, a restart or the end of the pending record.
  The same transaction pushed again isn't refused.
  A broadcast that may have gone out (**Lost broadcasts** in section 7) answers `-1005` once the Broadcast window closes.
- **Sends** (Phase 3).
  `sendBitcoin` and `sendInscription` build the send with Send's own planners (`services/send-plans.ts`), with no picked coins, along no spend path (a miniscript wallet's along each path its seed completes alone, Connections above), against a sync at most 15 seconds old, at the site's rate or Esplora's middle one (`services/site-send.ts`).
  The plan stays with its window, not as the popup's review, so a site can't replace a send the user is reviewing.
  The window shows Send's Review (`ui/components/send-review.tsx`) and needs **I checked this address** where Review does.
  Approving checks what Send's confirm checks (`confirmableWallet`: the plan's 10 minutes, the active wallet, no coin another send spent meanwhile, no coin locked since the plan was built, the next change index, the parent a child pays for still waiting, the recipient check), then rechecks the site’s grant after loading its signing keys and before submitting the transaction (`confirmPlan`).
  A stale plan's refusal ends by saying to reject the window and ask the site again, where Review's says to review it again (`ReviewPlace`).
  A send Saffron won't build shows its reason alone, with its code (`siteProblemOf`): `-1001` for too little to spend, `-1002` for an inscription at risk, `-1003` for a read that failed, `-1004` for a lock during it, `-32602` for anything else.
  A send whose broadcast may have gone out answers `-1005` once its window ends (Service worker, above).

## 12. Security

- **Rendering inscriptions.**
  - Every inscription the popup shows (gallery tiles, the detail view, Send inscription's tile, coin rows' squares) renders in `inscription.html`, a manifest `sandbox` page, framed with `sandbox="allow-scripts"`.
    The page has an opaque origin and no `chrome.*` APIs, so the inscription can't reach the extension's origin, its pages or its storage, and an opaque origin has no cookies, localStorage or IndexedDB of its own.
  - An inscription is framed once its place comes within 250 px of what its page shows, in the window or in a list that scrolls inside it (`useNearView` and `nearViewMargin` in `ui/hooks/near-view.ts`, sharing one `IntersectionObserver` across tiles), so a long list loads the tiles a user can see and the row or two after them.
    A frame made is kept when its place leaves the view, since one that left while its SVG drew could never answer (below).
    Home stays on the page, hidden, behind the screens opened from it (**Screens**, section 4), and the frames of it that have drawn stay with it, so Back shows its inscriptions without loading them again.
    A frame of it still loading is removed as Home is hidden, none is made while it is hidden, as a change of theme in Settings would, and the inscription is framed again once Home is back in front and its tile is near what Home shows: a hidden frame has no size, and an SVG drawn in one would be drawn at none.
    Behind a send, and behind whatever a send opens, Home holds no frame at all (`NearSandboxFrame` in `ui/components/inscription-media.tsx`, by `ScreenPlace` in `ui/stores/navigation.ts`).
    A tile whose frame went while Home was hidden is watched again once Home is back in front (`lookAgain` of `useNearView`), and framed once it is near what Home shows, so a list that was scrolled through frames the tiles it shows then, not every tile it had framed.
    A tile or a coin row's square whose content didn't load, neither of which offers **Try again**, asks for it again then too (`useLoadFailure`).
  - As soon as a tile is framed, the popup starts fetching the content from ord's `/content` (host access covers custom servers too) in parallel with the iframe loading, and posts the bytes to it once both are ready, with `*` as the target since an opaque origin has no name.
    The fetch follows no redirect (**No redirects** in section 7): a redirect fails it.
    Only public inscription data crosses.
    Known, and accepted: Chrome's HTTP cache keeps that content on disk, since ord serves `/content` as immutable for 14 days and this fetch, unlike a chain request (**No HTTP caching** in section 7), doesn't ask for `no-store`.
    So whoever reads the browser profile can tell which inscriptions the popup showed, where the snapshots Saffron keeps are encrypted.
    The content is public, and the cache is what keeps the popup from fetching every tile again each time it opens.
    The page takes a message only from the window that framed it, and once it has finished with the content it answers with one fixed message that carries nothing else (`sandboxFinished`).
    The popup takes that answer only from the frame's own window and only as that exact string, reading no message from any other window, using it to fade the frame in and to advance the SVG draw queue (below).
    The content goes to the page as soon as it is read, an SVG's too, so none of it waits in the popup: an SVG's page keeps it until the popup tells it to draw (`sandboxDraw`).
    The popup's theme and palette come in the page's address, since the page can't read the popup's storage.
    A fetch that fails shows the content type instead, and the detail view says the content didn't load and offers **Try again**, which loads a new frame.
    The popup reads no further than a view shows (`readContent`): text up to four bytes for each character it shows (480 bytes for a tile, 16,000 for the detail view), the rest cut, and an image up to 4 MiB, more than any inscription's body.
    A larger image fails like a fetch, since ord passes an inscription's own `content-encoding` through, and a few hundred bytes of brotli can unpack to gigabytes.
    Either way the rest is never read.
  - The page draws three kinds itself (`contentRendering` in `src/sandbox/content.ts`): raster images in an `<img>` from a `blob:` address, so GIF, APNG and WebP animate; SVGs, drawn once (below); and text, Markdown, JSON and code (JavaScript, CSS, YAML, Python) as plain text.
    An image is told by its type before any parameters, in any case: `image/svg+xml` is an SVG, and any other `image/` type a raster image.
    The page types each blob by what the popup asked it to draw, never by the inscription's label: a raster image goes in a blob typed `application/octet-stream`, which Chrome decodes as PNG, JPEG, GIF or WebP but never parses as SVG, and an SVG in one typed `image/svg+xml`.
    So a label Chrome would read as SVG and `contentRendering` doesn't, such as `image/svg+xml,`, shows nothing rather than a live SVG.
    PDFs, fonts and 3D models show only their content type: ord's previews of them name no default source, and those of PDFs and models load scripts from other hosts, so Chrome refuses them under `previewPolicy` (below).
    An inscription whose details Saffron hasn't read yet (a sync reads at most 200 new inscriptions' details), or one with no content type, shows only its ID, since it could be any of those; the detail view says which.
    Everything else (HTML, video, audio, and types ord doesn't know) is ord's `/preview` page, framed inside the sandbox page with `sandbox="allow-scripts"`, in the detail view only.
    The detail view warns that the content is untrusted code that can read what the user types into it and change what they copy, and asks ord for the preview (`HEAD`) before framing it, so one ord can't answer says the content didn't load instead of showing Chrome's error page.
    Gallery tiles and Send inscription's tile show only the content type of those kinds, so an inscription's own code runs only once the user opens it.
    Tiles and coin squares are `inert`, so they take no focus, not even a dialog's as it opens, and no clicks, and run no inscription code that could take focus; the detail view's frame takes both, and the inscription's code can move focus into itself as it loads, with no click.
    A preview left running beside a send would take every key typed for it, since a frame's code can take the focus (`window.focus()`): a recipient's paste would go to the inscription, which could then swap the clipboard before the next paste, and a hash lock's secret would be typed into it.
    So a send is never drawn over the detail view: **Send inscription** is a screen of its own (**Screens**, section 4), which takes the detail view's place, and its preview's frame goes with it.
    The preview is framed anew once the user comes back to the detail view, and a popup that opens again on the send frames none either.
  - **SVGs are drawn once**, in every view (`drawSvg` in `src/sandbox/draw-svg.ts`).
    The page loads the bytes into an image that is never in the page, draws it into an `OffscreenCanvas` the frame's size in device pixels with a software 2D context (`willReadFrequently`), shows the bitmap through a `bitmaprenderer` canvas, drops the image and revokes its address, and only then answers.
    So an SVG runs no scripts, loads nothing, and leaves nothing to animate or draw again, and the whole cost of drawing it is paid before the page answers.
    It sits whole and centred, as `object-fit` places an image, covering the square in a coin row (`fitPlacement`).
    One that doesn't load shows nothing, and the page answers all the same.
  - **An SVG that draws too long is blamed, and the page's frames start over.**
    A page's sandbox frames share one renderer, so one SVG that draws for too long holds up every inscription in the page.
    Each Saffron page draws its SVGs one at a time, each within 2 seconds of its page being told to draw (`svgDrawDeadline` and `createSvgDraws` in `ui/stores/svg-draws.ts`).
    The one that misses is to blame: Saffron removes every sandbox frame in the page and marks it (`ui/stores/sandbox-frames.ts`).
    A frame made while a stalled one is still in the page lands in its renderer and never loads, and the stalled renderer can outlive its frames: Chrome 156 on macOS gave a fresh frame a new renderer 0.1 to 1.2 seconds after the old frames went, and ended the stalled one up to 12 seconds after; with a debugger attached, as under Playwright, it kept the stalled one for about 7 seconds and gave a fresh frame no other meanwhile.
    Each Saffron page has a renderer of its own for its sandbox frames, so a stall in the popup leaves the side panel's tiles drawing.
    So no frame is made again until a built-in SVG has drawn in a fresh one, within 2 seconds of its frame being made, and one that misses is replaced by another, up to 8 times (`rendererCheckLimit`).
    Once one draws, Saffron frames again, in the new renderer, the inscriptions it had framed, images and text included, those of a Home kept behind another screen once it is back in front and they are near what it shows; if none does, it frames them again all the same, marks nothing more, and draws no SVG until the page closes.
    A page that has stalled 3 times (`svgStallLimit`) draws no more SVGs either, since each stall costs seconds and fetches every framed tile again, and anyone can send the wallet many SVGs that stall.
    A frame that leaves the page while its SVG draws, as when the user opens another screen, can never answer, so the built-in SVG draws in its place at once, in a frame made before the other is gone and so in the same renderer: if it draws, nothing is blamed, and if it misses the deadline, the SVG whose frame left is.
    A change of theme or palette frames every framed inscription anew, so the page never loads again in a frame whose SVG is being drawn.
  - A marked inscription isn't framed: its tile shows its content type and its coin square the kind of content, and the detail view says **Saffron stopped drawing this SVG because it took too long.** with **Draw again**, which clears the mark and draws it once more under the same deadline.
    In a page that has stopped drawing SVGs, every SVG shows the same way, and the detail view says **Saffron stopped drawing SVGs in this window. Close it and open it again to draw them.**
    The marks are kept for each wallet and network in the encrypted wallet state (`AccountState.stalledInscriptions`), so they last through a lock and a Chrome restart, and Saffron writes nothing about the wallet's inscriptions to disk in the clear (section 13); Chrome's HTTP cache does keep their content (above).
    The page asks the service worker to save each mark and each **Draw again** (`setInscriptionStalled` in `background/services/stalled-inscriptions.ts`), which applies them one at a time to the active wallet on the network Saffron is on, and refuses an ID that isn't an inscription's.
    A page commits the marks from `app.state` together with the cached snapshot it reads from session storage, so it frames no SVG before it has read them (`ui/stores/stalled-inscriptions.ts`).
    A mark holds in the page that made it at once, before it is saved, and until that page closes or **Draw again** clears it there, so neither a failed save nor a state read before the save landed has the page frame the SVG again.
    Once it is saved the page reads the state again as it does when it comes back into focus (`followActiveWallet`), since it saves a mark on its own and another window may have switched wallets meanwhile.
    If saving fails, the page says why above the screen until the screen changes.
    A lock or a switch of wallets in another window meanwhile shows no such notice: the page is back at its unlock screen, or at Home.
    Only the newest 500 are kept (`stalledInscriptionLimit`), since anyone can send the wallet thousands of SVGs that stall.
    Known lows:
    - An SVG shows its first frame only.
    - An SVG with neither a size nor a `viewBox` is scaled to fit the frame, so it can show larger or smaller than in a browser.
    - A drawn SVG keeps the size it was drawn at, so it blurs if its frame grows or the window moves to a sharper screen.
    - Many SVGs that each draw just under the deadline still open slowly, one after another.
    - One SVG can leave gigabytes held in the page's sandbox renderer until the page closes.
    - The deadline counts whatever else the shared renderer is doing, so a slow honest SVG can be marked, as can the SVG drawn after one that answered in time and left work behind; **Draw again** draws it once more.
    - A stall costs the page about 2 seconds plus the time Chrome takes to start a new renderer, and every framed tile is fetched from ord again; a wallet sent many stalling SVGs stalls 3 times in each page it opens until all are marked.
    - A mark that gives way to newer ones costs that SVG one more stall before it is marked again.
    - The marks belong to one wallet on one network, so an SVG marked in one wallet stalls once more in another of Saffron's wallets it is sent to, in any page but the one that marked it.
    - A page keeps a mark it made until it closes, so **Draw again** in another page doesn't draw the SVG in that one until it is clicked there too.
    - A Saffron page that is already open learns of a mark another page made only when it next reads Saffron's state, as when it comes back into focus, so it can stall once on the same SVG.
    - A mark whose save fails, as when another window switched wallets meanwhile, holds only in the page that made it, so the SVG stalls once more in the next page that shows it.
    - An HTML inscription open in the detail view can post messages without end to the popup's window and to the sandbox page that frames it; neither reads them, but they can delay an answer past the deadline.
    - Raster images still animate in an `<img>`, so an animated GIF of 16,000 by 16,000 pixels keeps a core busy while it shows.
  - The sandbox page's CSP (`sandboxPagePolicy` in `src/config/content-security-policy.ts`) is `sandbox allow-scripts` (no same-origin access, top navigation, popups, forms or modals), `default-src 'none'`, scripts and styles only from the extension, images only from `blob:`, frames only from the built-in ord endpoints' `/preview/` paths, and `base-uri 'none'` and `form-action 'none'`.
    So the page itself reaches no host.
    ord's preview is a separate document with ord's own policy; the frame's `csp` attribute (`previewPolicy`) makes Chrome refuse a preview that doesn't carry a policy at least that strict.
    ord's policy for HTML is that strict, and lets the inscription load and fetch only from ord.
    But opening a preview runs the inscription's own code, and CSP covers neither WebRTC nor `<link rel="preconnect">`, so an HTML inscription anyone sends to the ordinals address can reach an outside STUN server, or open a connection to any host, once the user opens it, and learn the user's IP address.
    It can also do what any web page can after a click or key press in it: once it has focus, the next key the user presses lets it write the system clipboard (`execCommand('copy')`, which no frame policy turns off), so an address copied earlier can be swapped before it is pasted into Send.
    That takes a key pressed while the detail view is in front: no preview runs while a send is in front, so none gets a key typed into Send.
    It can also read `location.ancestorOrigins`, which names Saffron's extension origin, and so tell it is open in Saffron.
    Saffron keeps previews for what ordinals are and accepts all three; the warning names the typing and copying risk.
    The CSP is fixed at build time, so with a custom ord server those other types show only their content type.
  - The extension pages' CSP allows scripts only from the extension itself (plus WASM), frames only the extension's own pages, and blocks objects, base tags and native form submissions (`extensionPagesPolicy`).
    None of these requests sends a referrer.
- **Page boundary.**
  - The MAIN-world script exposes only the frozen `window.saffron` object.
  - Any script in the page can post to the bridge, so the bridge trusts nothing a message says about who sent it.
    The service worker reads the origin from Chrome's sender data for the bridge's port.
    `getMiniscriptKey`, `addMiniscriptWallet`, `signMiniscriptTransaction`, `proveMiniscriptKey` and `openMiniscriptDraft` name the network they expect (`requestedNetwork`); every other method acts on the one network Saffron runs, which no window names.
  - `window.saffron` isn't defined in iframes or in XML and PDF documents.
    A script in an XML document's top frame can still post to the bridge, and gets the same origin check as any page.
    Only a tab's top frame can open a port.
    One list (`config/provider.ts`) sets both where the scripts run and which origins the service worker answers.
  - No page on an ord server Saffron reads is answered.
    ord serves an inscription's own HTML from the server's origin (`/content`), with scripts allowed and no sandbox, so a page there can be any inscription's code, opened from a link on any site.
    Its Connect and Sign windows would name the server, Saffron's own built-in one included, and one approved connection would serve every inscription there.
    So the service worker answers every call from such a page with `4100` (`ordServerFailure`), opens it no window, and records no document for it.
    It checks the current servers again before saving a connection or returning a reply (`requireSiteOrigin` in `background/provider/site-documents.ts`).
    Events use the same check (`isOrdServerPage`), so even a page connected before its server was saved hears none.
    That holds for the build's built-in ord server and the custom one saved in its place (`ordServerUrls` in `config/network.ts`).
    A page is on a server when its scheme, host and port are the server's (`isServerOrigin` in `config/provider.ts`).
    A name with a dot after it is the same host, though another origin, and `localhost`, `127.0.0.1` and `[::1]` count as one host, since a server at one loopback name answers at each.
    The manifest can't name a custom server, so the scripts still run on these pages: `window.saffron` is defined there, and the refusal tells the page that Saffron reads the server it is on.
    An Esplora server at another host or port than the ord server's is answered, since it serves no inscription's code.
    Known, and accepted: an ord server Saffron doesn't read, such as ordinals.com for a wallet on the built-in one, is a site like any other, and its windows name it.
    So is a server on this computer that Saffron reads at a name that isn't a loopback one, when a page opens it at `localhost` or `127.0.0.1`.
    An existing connection to a custom ord server stays in **Connected sites** until the user removes it, and answers again once Saffron reads another ord server.
  - Neither storage area answers a content script.
    A content script runs in its page's renderer, so code that takes that renderer over can call whatever Chrome lets the content script call, and the bridge is in every page.
    Chrome opens `chrome.storage.local` to content scripts unless told otherwise, and it holds the sealed vault, wallet state, derived addresses and snapshots, and the settings in the clear (the servers, the trusted portals, the auto-lock time), which Saffron uses as it reads them.
    So the service worker closes it to them as it starts, and `chrome.storage.session` too, which Chrome closes by default (`setAccessLevel('TRUSTED_CONTEXTS')` in `entrypoints/background.ts`).
- **Approval-time review** (Phase 3; `signMiniscriptTransaction` is reviewed as section 9 says).
  Saffron decodes a site's PSBT locally (`site-psbt.ts` in core) and trusts nothing it says about the wallet's coins:
  - **Own inputs.** An input is the wallet's when its outpoint is a coin of the latest sync, or for a listing alone, a coin of its own read (**PSBTs** in section 11), and its explicit selection allows a plain dust input under Send's rules for picked coins (`spendProblem`, `inscriptionCoinProblem`).
    Pending or protected coins get a signing warning.
    User locks are checked on each parsed PSBT before scheduling funding reads (`assertUnlockedSiteInputs`) and enforced again on approval (`requireUnlockedCoins`).
    Saffron writes those inputs' fields itself from the coin and its checked funding transaction (`inputUpdate`, `prepareSiteCoinPreviousTransactions`, which batches and deduplicates across all PSBTs in a request and reuses verified outputs of confirmed coins from the current unlocked session while rechecking unconfirmed parents), every one before it signs, preserving opaque records, sequence, PSBTv2 lock times and the requested sighash, and refuses an input whose `witnessUtxo` claims another coin.
    It checks each parent’s outputs as the parent arrives and keeps its raw transaction only when a Legacy or Ledger input needs it attached.
  - **Outputs.** An output has an address only when its script is, byte for byte, the script that address writes (`addressOfScript` in core).
    btc-signer reads a push however it is written, so `00 4c 14 <hash>` decodes to the same P2WPKH address as `00 14 <hash>`, though by consensus it is no witness program and anyone can spend it.
    Such an output shows its script and counts toward wallet spend. The approval warns if a wallet inscription or a listing payment lands there.
    The signature covers every byte of that script and the chain keeps them, so the review carries the script whole (`bareScriptOf` in core, `script` in `ReviewedOutput`) and the Sign PSBT window shows it under **No address**, in hex so nothing in it is drawn as text: **Writes this data on chain (OP_RETURN)** for one that starts with `OP_RETURN`, **Pays this script** for any other (`OutputAddress` in `ui/pages/approve/output-address.tsx`).
    The Broadcast window reads outputs the same way and draws them with the same component, since a transaction a site pushes puts its scripts on chain as a signed one does (`script` in `BroadcastReview`).
  - **Sighash.** `sighash.ts` identifies the inputs and outputs each signature commits to.
    Mixed and partial signatures are reviewed with a description of each sighash and what the site can still change.
    Each signature that fixes all inputs must be able to fund its own committed outputs, even if the site discards the other signatures.
    The review matches every proposed input against the active wallet’s coins, synced or, for a listing alone, read for it, including inputs with an earlier wallet signature.
    When a signature allows other inputs to change, those coins’ inscriptions are named from the wallet snapshot and their destinations describe the proposed transaction.
    A missing input amount leaves subsequent carriers’ destinations unknown.
    For each `ALL|ANYONECANPAY` signature, an input value above the sum of the fixed outputs gives a minimum fee for any transaction using that signature.
    A mixed PSBT shows each listing with its paired payout alongside the proposed transaction, since the site can use the listing signature on its own.
    Only outputs covered by a signature reserve receive addresses.
  - **A listing** commits only to its input and the output at its index.
    The review shows the listed coin, its amount and inscriptions, and the paired payment and recipient.
    The approval warns when the payment goes to someone else, pays less than the coin holds, or has no address. It shows the script for an addressless payment.
    btc-signer reads every input's coin for a Taproot signature, whatever its sighash, so a Taproot listing beside an input that doesn't carry its coin is refused.
  - **A whole signature** fixes the transaction.
    Saffron reads each distinct funding transaction for the inputs it doesn't sign once across all PSBTs in the request, checks its txid and uses the same decoded outputs for all its referenced outputs (`readPreviousOutputs`, running `esplora.transactionStatus` at `statsConcurrency` for both cached and uncached parents independently of `esplora.decodedTransaction`, overlapping `esplora.outputSpenders` for market roots, skipping `/hex` for confirmed cached outputs, and enforcing each PSBT's own `suppliedParents`).
    Wallet inputs and external inputs share six full transaction downloads at a time, including cached parents whose status is unconfirmed, and share one in-flight download per txid when both spend outputs of the same parent (`readingSharedParentsOnce`).
    Status checks keep their own concurrency (`statsConcurrency`), so `ord` asset reads start as soon as the small status calls finish instead of waiting behind later waves of hex downloads on multi-item listings.
    A spent market root fails the review as soon as Esplora returns its spenders.
    On failure the review stops starting requests and holds the site's approval slot until its active funding reads finish.
    A marketplace listing (`reviewForMarket`) spends only its roots, so once a sync has scanned the account it is reviewed with no sync: its coins are its verified roots, with the tip, built by `readMarketListingCoins` (`services/listing-coins.ts`, reading the session snapshot alongside account setup and the roots, so a failed snapshot cancels active reads and keeps the tip request from starting if setup is still pending), and a root carries whether its transaction is a coinbase (`isCoinbaseTransaction` in core) so a coinbase coin's confirmations count its maturity.
    Alongside, `recordPaidQuotes` (`provider/market-account.ts`) asks Esplora in one read which addresses of the quote window a payment reached since the last sync, and records each as used without a scan (`recordPaidReceiveIndexes` in `services/address-discovery.ts`), so the review refuses a package that pays one and the next quote skips it.
    `unspentWalletCoins` (`packages/chain/src/spent-coins.ts`) starts `ord` asset reads as soon as funding transactions resolve without waiting for the tip height read first, and `readListingCoins` reads the session snapshot alongside the chain calls.
    The view and the approval each run that read, `marketAccount` and `readPreviousOutputs` at once.
    Approval reuses verified inscription names from the shown view, and `signReviewedMarket` passes the reviewed `addresses` into `commitDestinations` so a protected primary address at index 20 or above isn't rechecked twice.
    Standard receive addresses on one network have the same length, so `localPayouts` derives just one when all payouts have a different length.
    It compares the full address for every possible match, checks output types before long miniscript searches and yields while deriving addresses.
    Standard `p2wpkh` payouts skip the miniscript WASM engine.
    It gets those coins’ inscriptions from ord. For an unpublished parent supplied as `nonWitnessUtxo`, signing checks the complete parent against its txid and warns that its inscriptions are unknown.
    The review shows the fee and its rate, every output and its owner, where each inscription lands (section 8), and what leaves the wallet.
    Outputs worth more than the verified inputs are refused.
    A fee rate above `maximumFeeRate` gets a danger warning for signing alone, and finalized `Broadcast` transactions above `maximumFeeRate` show `highFeeWarning` with exact-rate wording too.
    Transaction-level BIP68 relative age locks and future `nLockTime` delays (not already reached at the current tip, so routine anti-fee-sniping stays quiet) get warnings via `transactionTimelockWarnings` (`market-warnings.ts`).
    Approving a request whose coins ord hadn't indexed, or that spends an earlier PSBT's output, reviews it again (`recheckIncompleteAssets` in `psbt-views.ts`) at the tip the window was reviewed at (`tip` in `ReviewedPsbt`), so a block that reaches a lock time while the window is open doesn't refuse the approval as changed.
    When a wallet output receives inscriptions from two or more separate inputs, `reviewSitePsbt` warns that it combines them into one coin.
    High-severity `dangerNotices` (`SIGHASH_NONE` / `SIGHASH_NONE|ANYONECANPAY`, wallet inscription carriers at risk, listings paying someone else, paying less than the coin holds or paying an addressless script, and fee rates above `maximumFeeRate`) render in danger tone (`role="alert"`) rather than amber caution tone.
    In the popup's `ReviewScreen`, `SendReview` also runs `relativeFeeWarning` against already-prefetched live Esplora estimates (`estimated: true`, using `packageFeeRate` on bumps), flagging rates above 10× `fast` (and at least 50 sat/vB, up to `maximumFeeRate`) as danger and rates below half of `slow` as warning.
    The step before Review hands it the rates it read (`recentFeeOptions`, at most a minute old) in Review's place on the screen stack (`feeOptions` of the `review` screen), which popup memory keeps, so the warning stays while the user reads, however long that takes, and in a popup that opens again on Review.
    For the rate, `leastVirtualSize` uses the output scripts and the smallest possible size for unknown inputs, including P2SH, so the estimate errs high.
    An input at a wallet address (`ownAddressesForAccount`) counts toward wallet spend even if the site leaves it unsigned, and the user sees a warning about an earlier signature the site might use.
    A previous listing can pay the wallet its own sale price while the coin goes elsewhere, including when a pending spend has taken the original coin out of the wallet’s current read.
    Every coin a read holds sits at an address the lookup knows (each lane up to a gap past its last used index, a seed's or a Ledger's ordinals lane among them, and the one ordinals address of any other wallet), and used indexes only grow, so a coin Saffron listed is known by its address after it leaves the read.
    A coin that pays an address of another of Saffron's wallets that signs a site's PSBTs on this network (a seed, private-key or Ledger wallet; a miniscript wallet signs only the sends Saffron builds, so it lists nothing) gets a warning among the wallet's own instead, one for each such wallet, naming it and the input, or how many inputs when a site adds several, since a listing that wallet signed holds the same way (`otherWalletName` in `SitePsbtCheck`, from `otherWalletsOf` in `services/psbt-signing.ts`).
    The same lookup uses each wallet’s current account state, including addresses reserved since its last sync, without asking a server or deriving keys from a secret.
    For unsigned inputs and marketplace sellers, `otherWalletsOf` skips address types that cannot match the funding outputs or known wallet coins.
    It checks each matching lane to its usual limit even on a match, so finding a particular coin does not shorten the scan a site can time.
    It warns rather than refuses because a site hears the reason for every refusal but a failed read's (`siteProblemOf`), so a refusal would let a site connected to one wallet test whether a coin is another's in the same Saffron; the warning stays in the window, and approving or rejecting answers the site as for any other PSBT.
    Known low: a listing another app made with the seed of this wallet or another of Saffron's, for a coin at an address Saffron never reads, isn't caught; the review counts its price as leaving unless that listing pays an address of this wallet.
    The signing window warns when a wallet inscription carrier splits, goes to fees, or lands in an output without an address. Sign-and-broadcast refuses those risks with `AssetAtRiskError` (`-1002`).
    One that lands at one of the wallet's own payment addresses, a change address included, gets a warning too, that it **goes to one of your payment addresses, where it can go out with a payment** (`unprotectedInscriptions` in `SitePsbtReview`).
    A wallet with lanes protects a coin by its address alone (section 8), so there a later payment can spend it, and Send has the user check that address before it moves an inscription there (**Checking the recipient**, below); without the warning a site's PSBT made the same move with only its fee shown leaving.
    A single-address wallet's one address protects a coin by what it carries, so it gets none.
    One that stays in the wallet gets a warning too when the PSBT has an input Saffron doesn't sign (`possibleParents` in `SitePsbtReview`).
    ord makes a new inscription the child of the one it names as its parent, if its transaction spends that one as an input, and reads the new one from an input's witness.
    No signature covers another input's witness, and the review reads none, whether or not the PSBT already holds it.
    So whoever signs that input could inscribe children of the wallet's inscription, which is how a collection admits its members, in a transaction whose sat flow shows the inscription going nowhere.
    The warning says the inscription **can get child inscriptions from the inputs you don't sign**, and names it as it names one that leaves.
    Saffron can't tell a site minting a child the user asked for from any other, so both get the warning; a PSBT whose every input Saffron signs gets none.
    Known low: such an input can also put a new inscription on any sat of the outputs (ord's pointer), the sat of the wallet's inscription included, and the warning's words name only children.
    Another's that would be lost to the fee, split or land in an output with no address gets a notice naming its input, and once several would, they share one notice for each of those outcomes; the coins ord hasn't indexed share one too, however many a site adds.
  - **Naming an inscription.** A listing, each output of a whole transaction, a site's **Send inscription** and the window of `signMiniscriptTransaction` name every inscription they list by its whole continuous ID (`InscriptionIdText`), and by its number, as the gallery does, where the wallet takes it in, lists it or holds it (`InscriptionNames` in `packages/ui`, and `ApprovalInscriptionCard` / `ApprovalInscriptionList` in `ui/pages/approve/approval-inscriptions.tsx`, which add a sandboxed `InscriptionIcon` thumbnail in a `MarkTile` when `ord` answered its content URL and type, plus an inline copy button); another's that lands with someone else shows its ID alone.
    Someone else chose the inscription, and anyone can make one whose ID starts as another's does, about 2^32 tries for eight characters, and send it to the wallet: a site asking to list that one could then hand over a PSBT that lists the other, and the first characters of an ID wouldn't tell them apart.
    The numbers come from the read the review used, and ord is asked for any it lacks among those the wallet takes in, lists or signs away, so an inscription a transaction brings in has its number too (`readInscriptionNamer`; the wallet's own from `inscriptionNamer` in Send's review).
    ord is asked about 200 at once (`maximumDetailFetches`), and a site decides the order, so a review with more than that to name is refused (`UnnamedInscriptionsError`), not shown with some unnumbered.
    No part of the ID stands out, as an address's ends do: nothing behind it catches a lookalike made to match them.
    The portal reads no numbers, so its proposal form names each coin it offers by its first inscription's whole ID (`inscriptionCoinLabel`) and lists the picked coin's inscriptions with `InscriptionNames`, as the proposal's page does.
    An output makes a coin, so it lists the first 20 inscriptions that land on it, as a coin of the read keeps its first 20, and says how many more there are (`maximumInscriptionsPerCoin`, `inscriptionCount` in `ReviewedOutput`): however many coins land on it, holding thousands each, one output's row stays as short.
    A site orders the inputs, so another's coin of 20 inscriptions ahead of the wallet's, landing on the same output, fills that list and leaves the wallet's own out of it.
    So the wallet's own inscriptions that land with someone else are named apart from the outputs, beside the warning: under **Yours, going to someone else**, by input, each coin's inscriptions as the read keeps them, with how many more it holds (`leavingInscriptions` in `SitePsbtReview`, `OwnInscriptionLists` in `psbt-approval.tsx`).
    Those that go to one of the wallet's payment addresses, and those that stay in the wallet but can get children (above), are named the same way, under **Yours, going to one of your payment addresses** and **Yours, that can get child inscriptions**: the row of the output they land on fills and folds as any other (`unprotectedInscriptions`, `possibleParents`, `OwnInscriptionLists` in `psbt-approval.tsx`).
    **Your inscriptions at risk** identifies the wallet’s carriers that could split, go to fees or pay a script without an address (`atRiskInscriptions`).
    A window of several PSBTs groups these lists by PSBT and input after the warnings.
    The portal's page of a proposal names what it moves the same way, by ID alone, for the members who didn't make it.
    Send's notices about the coins of a fee bump keep the short form (`describeInscriptions`), since no site chose those.
  - **The window.** Warnings about the user's coins come first.
    A single input can have multiple warnings, including when it spends a protected coin whose inscriptions are unknown.
    Notices about other coins are grouped by outcome (`ownNotices` and `otherNotices` in `SitePsbtReview`).
    A listing shows its warnings before the coins it lists, and a whole transaction shows its cost, warnings and affected wallet inscriptions before the outputs.
    A site can supply thousands of outputs, so each PSBT draws its first 10 outputs and expands in steps of 50 (`firstOutputCount` and `outputBatchSize` in `ui/hooks/first-rows.tsx`), showing **Show all N** when one batch shows the rest.
    A request holds up to 20 PSBTs.
    When every PSBT signs a whole transaction and none share inputs, the opening summary totals the outgoing payments.
    Otherwise it lists the payments by PSBT number, marks amounts covered by partial signatures as proposed and identifies unknown amounts.
    Warnings and listings identify their PSBT in the opening summary.
    A listing that pays the wallet's own address at least what its coin holds warns of nothing, however little it asks for an inscription, so the opening names each one rather than leaving it to its PSBT's block: its PSBT, the coin by its first inscription in full or by what a plain coin holds, the price and who is paid.
    A site sizes those rows too, by listing a coin in several PSBTs, so they come after the warnings and draw their first 100 (`firstRowCount`).
    A Ledger wallet's window says once, before the PSBTs, that its nondefault signatures need **Sighash types** (section 5), and the blocks are told apart by their place, since two PSBTs can have the same txid.
    **Sign** acts only while the end of the request is on screen (the approval window, section 11), so a request taller than the window, such as a listing of 20 coins, is signed only from its end, past everything the window draws for it.
    The order puts what it costs and its warnings where they are read first: only the window's header and the wallet's name come before the total and the warnings, and before a PSBT's own cost or listing come only that opening, the Ledger's line and the PSBTs ahead of it, each drawn to at most 10 outputs of at most 20 inscriptions each, or one listing for each coin it signs.
    An output with no address shows its full script, bounded by the provider’s request size limit.
    What stays without a bound is the wallet's own: the warnings and listings grow with the coins of the wallet a site asks it to sign, in each of up to 20 PSBTs, and a site adds coins only by paying bitcoin to the wallet.
    The Broadcast window of `pushTx` and `pushPsbt` and the window of `signMiniscriptTransaction` keep the same order and the same fold: a broadcast says it spends the wallet's coins before what it pays, and a miniscript transaction shows its cost and warnings before what it sends (`broadcast-approval.tsx`, `transaction-approval.tsx`).
    The window of `addMiniscriptWallet` and the popup's review of pasted text or a backup found on chain say which keys Saffron doesn't hold can each spend alone, and what this Saffron completes alone, before the keys and the paths, up to 20 and 32, whose number whoever wrote the wallet picks (`WalletReviewSections`).
  - **Coins spent meanwhile.** Approving either kind refuses coins another of Saffron's broadcasts spent while the window was open (`spentElsewhere`), as a site's Send does.
  - **Finalizing.** btc-signer won't finalize a listing (more outputs than inputs), so Saffron puts its key-path signatures in each input's final witness or script itself.
- **A copied recovery phrase.** The phrase screen keeps its Copy button, and a copy also asks the service worker to clear the clipboard: 60 seconds later through a `chrome.alarms` alarm, since the popup closes as soon as the user switches apps to paste, or at once if Saffron locks first.
  The service worker has no clipboard, so it opens an offscreen page (the `offscreen` permission, reason `CLIPBOARD`) that blanks it, which needs `clipboardWrite`.
  Neither permission shows an install warning.
  Saffron blanks whatever the clipboard holds by then, because checking it first would need `clipboardRead`, which does warn.
  Clipboard history tools keep their own copy, and a clipboard synced between devices carries it to the others, so the warning under the words says a copied phrase clears after 60 seconds but clipboard history and sync can keep it (`PhraseWarning`).
  An end-to-end test copies the phrase, locks, and reads a blank clipboard.
- **Checking the recipient.** Review leads with one finding about the recipient, from the wallet's own addresses and history, with no server asked (`checkRecipient` in `background/services/recipient-check.ts`).
  In this order:
  - **The wallet's own address,** by lane.
    When Send checks a recipient after a deep recovery, it derives addresses only on paths with a matching script type.
    A long search for a matching address yields between groups of derivations so the worker can answer other requests.
    Bitcoin to the ordinals address warns that Send never spends it there; an inscription to a payment address warns that it can go out with a payment.
    The other way round, it is a plain note.
    If a saved contact's Bitcoin address belongs to the active wallet after import, choosing that contact in Send shows the wallet's own address in Review.
    The user can confirm the self-payment and pay the network fee.
    Along a path with a relative lock, any of the wallet's own addresses warns instead that the coins wait out that lock again (`waitsAgain` in `packages/ui`), since an heir recovering into the wallet would be locked out once more; the portal's proposal form and Saffron's signing window warn the same way.
    A send along such a path that pays change warns the same of its change (`changeWaitsAgainMessage`), in Review, the signing window and the proposal form, which knows only that a send of everything pays none.
    Refresh's paths have no such lock.
  - **A lookalike.** A different address of the same type whose three characters after the type's prefix and last three match a past recipient's, one of the wallet's used addresses, or an ordinals address it lists (`isLookalike` in core).
    A listed ordinals address counts before anything pays it: Receive shows it, and connected sites are given the primary.
    Length isn't compared: one type has addresses of several lengths, a `bc1q` one 42 characters or 62, and a shortened address shows only its ends.
    That is the pattern address poisoning sets up with small payments, and a random pair matches about once in a billion.
    Review shows both addresses.
    It comes before sent-before, since a lookalike paid once by mistake is still one.
  - **A saved contact.** **Settings → Address book** adds, edits and removes external contacts.
    Each network holds up to 200 contacts, each with a name of up to 64 characters and a Bitcoin address, a protected address, or both.
    Saving rejects duplicate addresses and known addresses of any local wallet, including a wallet waiting for backup, and asks for confirmation if an address resembles another contact or a wallet address, including earlier unpaid Bitcoin addresses still available in Receive.
    **Choose contact** fills only the recipient in the open draft, showing Bitcoin addresses for bitcoin and protected addresses for inscriptions.
    The recipient and contact chooser stay fixed while Review or a portal handoff is being prepared.
    Review checks the actual address, including pasted addresses, and shows the contact's name and lane.
    For a recipient outside the sending wallet, Review and portal signing ask the user to correct an exact contact match that now belongs to another wallet, even if another address looks similar.
    When a draft uses a saved contact, the portal handoff refuses its address if the signing wallet now owns it.
    Local ownership and lookalike warnings take precedence, and sending to a contact's opposite lane requires **I checked this address**, including before a portal opens a cosigned draft.
    The portal confirmation stays open when a sync refreshes the same spend path and fee choice.
  - **Sent here before,** or **not sent here recently.**
    Past recipients are the outside addresses the wallet paid in the history each sync reads (each address's newest transactions).

  A lookalike, bitcoin to the ordinals address, an inscription to a payment address and the wallet's own address along a path with a relative lock need **I checked this address** before **Confirm and send** (**Sign on Ledger** for a Ledger wallet) turns on.
  The pending send records that it needs it, and confirming refuses without it, so the check belongs to that one reviewed plan.
- **What Review shows first.** Review, in the popup and in a site's Send window alike (`SendReview` in `ui/components/send-review.tsx`), shows what the send does to inscriptions and timelocked change right after the recipient, or a bump's outputs, and before the table of what it costs.
  In a site's Send window that table, with the recipient, fills the window, so a warning after it would start below the fold.
  In the popup, the fee and its rate share a row.
  The table always shows the inputs and total, with change, inscription postage and the spend path when applicable.
  A site's Send window also shows transaction size and gives the fee rate its own row.
  No order fits every send on one screen, since a long recipient finding or several warnings push the end down, so **Confirm and send** (**Sign on Ledger** for a Ledger wallet) acts only while the end of the review is on screen, measured as it is pressed, as an approval window's Approve does (section 11; `useReviewEnd`, given the scrolling area of `Screen`).
  Until then the button is `aria-disabled` and the footer says **Scroll to the end to send.** (**Scroll to the end to sign.** for a Ledger wallet), except while a send is under way; **Cancel** always acts.
  Every Review goes through this: a send's, a refresh's and a bump's (Speed up, Cancel, a child, Combine coins).
  Review takes the place of the step before it, its **Confirm and send** where that step's **Review** stood, and a review that fits needs no scroll, so the second click of a double-click on **Review** would confirm a send nobody read.
  In the popup, **Confirm and send** acts only on a press that began once Review had been in view for 500 ms with no click or key (`useSettledWindow`), and is `aria-disabled` until then.
  The wait starts again when the window gets its focus back, so in the side panel the click that brings the focus back confirms nothing.
- **Confirming a removal.** **Reset Saffron**, from Settings or from the unlock screen's **Forgot your password?**, and **Remove wallet** ask first in one sheet (`ConfirmSheet` in `ui/components/confirm-sheet.tsx`).
  The reset sheet explains that wallets can be restored and saved contacts are permanently deleted.
  Any other extension can open one of Saffron's pages in a window of its own (`chrome.windows.create`, `chrome.tabs.create`) with no permission, so with no install warning: a page that isn't web accessible is closed to web pages and to frames, not to another extension's API.
  That extension picks where the window opens and when, and can move it after, so one working with a site could put a locked Saffron's unlock screen under a lured double-click, the first click on **Forgot your password?** and the second on **Reset**, and remove every wallet.
  The sheet's **Reset** or **Remove** is `aria-disabled` until the sheet has been open for 500 ms with no click or key in a window that kept its position and size (`useSettledWindow`).
  Only a press begun after that wait can confirm.
  A click never focuses it, and **Cancel** doesn't wait.
  The click that opens the sheet waits for nothing, since it removes nothing.
  Chrome can report a move just after the press, too late for the sheet to detect it.
- **Signatures from a Ledger.** They go into the plan Saffron reviewed, not into a PSBT the page returns, and each must verify against that plan's own sighash with SIGHASH_ALL or SIGHASH_DEFAULT (section 5, Ledger wallets).
  The page can't send anything other than what the Ledger showed and signed, and no signature leaves part of the transaction open to change.
  A compromised extension page could still write its own pending send into session storage, as it could read a seed wallet's session; against that, the device's screen is the check.
  Ledger's libraries (`@ledgerhq/ledger-bitcoin`, `@ledgerhq/hw-transport-webhid`) run in those pages, not in the service worker; they are pinned to exact versions, bundled, and loaded only when someone uses a Ledger.
- **What Review totals.** **Total leaving wallet** is the inputs less change and less any output to the wallet's own addresses (`amountLeaving` in core, which the cosign window uses too), so an inscription sent to the wallet's own ordinals address leaves only its fee.
  The fee rate shown is the fee paid over the transaction's virtual size (`formatFeeRate` in `packages/ui`), which can sit a little above the rate picked.
  Large postage is warned about only when it goes to someone else.
- **Addresses people compare.** Addresses show in groups of four, with the two groups at each end emphasized and the middle dimmed.
  Malware can swap an address on the clipboard, so a pasted address is checked against those ends on Receive, which stays as it was after **Copy address**: the button says **Copied** for a moment (`CopyButton`), and no line is added under it.
  A row of the header's copy menu always shows the address's last eight characters, whatever its width trims from the middle (`CopyValue`), and they stand out for the moment a copied row replies.
  Open the menu again to compare a pasted address with its row.
  The portal's address rows show the address plain, as members compare it with their own wallets (Wallet out).
- **Collection names and values.** A collection's name comes from the collections API, which takes it from a list anyone may propose a change to.
  The protocol's check (`isCollectionName` in `packages/chain/src/collections.ts`) refuses a name over 128 characters or with a control character or one that reorders text, and the popup draws it as text on one line, cut short where it doesn't fit.
  A name is a label, not proof: nothing in Saffron decides by a collection, and a send's review names inscriptions by number and ID as before.
  A value is an estimate at what sellers ask, shown apart from the balance and never counted into it, an amount to send or a fee (section 7, **Collections and floor values**).
- **Build and test hygiene.**
  - A pinned manifest key, so the extension ID never changes.
    A build, the dev server's included, stops when it has no key, with the build before it left in place (`requireManifestKey` in `apps/extension/scripts/manifest-key.ts`, at `build:before` in `wxt.config.ts`): Chrome gives an unpacked extension without one an ID from the folder it is loaded from, and under a new ID Saffron finds neither its vault nor its passkeys (section 5).
    Reproducible builds are planned (roadmap, Ongoing work).
  - A release build leaves out the design gallery, a page for whoever works on Saffron's look (`entrypoints:resolved` in `wxt.config.ts`, which asks `isReleaseBuild`).
    The dev server and the tests' builds keep it, at `design.html`, where an end-to-end test reads it.
  - An end-to-end test creates a wallet, imports a private key, spends from both, locks and unlocks, then scans heap snapshots of the popup and the service worker for the recovery phrase, the private key and the password.
  - Every end-to-end test fails if the extension contacts a host outside the configured endpoints.
    It fails too if a page of Saffron's raises an error that nothing handles, a script's, a promise's rejection or a resize whose handling resized what it watched, since Chrome lists those on its extensions page (`launchProfile` in `apps/extension/e2e/fixtures.ts`, checked by `e2e/page-errors.spec.ts`).
  - An end-to-end test reads, writes and clears `chrome.storage.local`, and reads `chrome.storage.session`, from the bridge's world in a site's page, and checks that Chrome refuses each.
  - An end-to-end test inscribes an HTML page that tries storage, the frames around it and an outside host, and checks in the gallery and the detail view that each is blocked and its origin is opaque.
    It inscribes another that takes the focus again and again, opens **Send inscription** from its detail view, and checks that no frame is left and that what is typed lands in **Recipient**, in a popup opened again on the send too.
- **No code from other wallets.** Saffron is MIT licensed and written from scratch.
  It takes ideas from existing wallets (see the [Rabby](research/rabby.md) and [UniSat](research/unisat.md) research notes) but no code, whatever their license.
  General-purpose libraries such as `@scure`, `@noble`, rust-miniscript and `hash-wasm` are dependencies, not wallet code, and are fine to use.

## 13. Performance budget

| Metric | Target |
|---|---|
| Popup first paint, from the cached snapshot | under 100 ms |
| Popup becomes interactive | under 200 ms |
| Popup JavaScript, gzipped | under 60 KB; about 48 KB now for initial popup load, with non-initial screens lazy-loaded on demand (`lazyScreen` in `ui/components/lazy-screen.tsx`, which draws a load that failed as a page of its own, so Back leaves it). A send's steps load together (`alongside`): a page that prepares a send has loaded Review, and one that confirms it has loaded the page that says it was sent, so no broadcast ends on a page that failed to load. Back on a Review that failed to load after a restore from popup memory cancels the send, as Review's own Back does (`cancelSend` in `ui/stores/send-cancel.ts`). The screens one click from Home (Receive, Send, an inscription, a collection, Wallets, a wallet's details, Settings, Combine coins and a refresh) load their code conditionally once the page is idle (`loadWhenIdle` in `PopupApp`: skipped while locked, onboarding screens before a wallet exists, and inscription or miniscript screens only when the active wallet uses them), so each shows as it is opened, with no empty page before it |
| A wallet page's first script | under 10 KB, about 6 KB now: what the popup, the side panel, the approval window and the Ledger page run before their app's scripts load (`startPage`, below). Each of those pages names its app's scripts (`appPreloadPlugin` in `apps/extension/scripts/app-preloads.ts`), so Chrome fetches them beside the first script, not once it has run, and none loads Vite's script that preloads modules in browsers that can't |
| Approval window ready | under 300 ms |
| Service worker cold start (no WASM, no QR libraries) | under 150 ms |
| Miniscript engine | 2.1 MB, 530 KB gzipped; loaded only in the service worker, the first time a miniscript wallet needs it |
| Unlock with password | about 400 ms, the deliberate cost of the KDF |
| Unlock with biometric or passkey | OS prompt time only; no KDF cost |
| Send's fee rates | Rates read in the last minute from the same Esplora (kept in memory and in `chrome.storage.session` under `sessionKeys.feeEstimates`, cleared on lock) show at once while fresh ones load. Home reads them ahead when it opens, and again after a sync, or as it comes back in front of another screen (section 4, **Screens**), once they are 15 seconds old (`prefetchFees` in `ui/stores/fee-estimates.ts`), so Send opens with rates however long Home has been open. One read answers every screen that asks while it is under way. Home prefetches collections too when the wallet holds inscriptions. |
| Inscription grid | Each tile is a sandbox page frame, whose `/content` fetch starts as soon as it is framed (overlapping with iframe load). Chrome doesn't lazy-load extension frames, so Saffron frames a tile only once it comes near what its page shows (`useNearView` with a shared `IntersectionObserver`, section 12), and the gallery shows its first rows until the user asks for all (`useFirstRows`). SVGs then draw one at a time, each within 2 seconds (section 12). The page loads once for each tile, so its script stays under 10 KB (~4 KB now) and its standalone stylesheet (`src/sandbox/inscription.css`) stays under 4 KB (~1.3 KB now). It imports `previewPolicy` from `config/content-security-policy.ts`, which imports core, and the bundler leaves out the code the page doesn't use only while core calls nothing as it loads that the bundler can't drop |
| Long lists | Coins, Inscriptions and Send's coin list draw their first 100 rows, then expand in batches of 100 (or **Show all N** when one batch remains); site-sized approval lists draw 10 rows and expand in batches of 50. A list shown whole stays whole as rows join it (`useFirstRows`) |
| Back to Home | Home stays on the page, hidden, behind the screens opened from it (section 4, **Screens**), so Back makes none of it again: it shows where it was scrolled to, with the lists it showed whole and the tiles it had drawn. Hidden, it is neither laid out nor painted, its frames draw nothing, and it asks for no sync, though it still takes in each snapshot the screen in front syncs. After a send the tiles near what Home shows are framed again, their content from Chrome's HTTP cache, and the others as a scroll brings them near |

How the snapshot works:

- A seed or Ledger wallet's sync keeps the first 128 addresses the worker derived for that wallet and network, up to about 60 KB sealed (`maximumKeptAddresses` in `background/state/derived-addresses.ts`).
  This covers the three 20-address windows of a routine scan and leaves room for used addresses.
  The worker keeps one such copy for the last seed or Ledger account synced in `chrome.storage.local` under `localKeys.derivedAddresses`, separate from the snapshot.
  It writes it only when the account or the number of addresses kept changes.
  Since **Receive** and change use the same addresses, the vault's data key seals the wallet ID and network together with the addresses, public keys, scripts and paths.
  A lock clears the worker's seed and Ledger address maps and leaves the sealed copy in place.
  After an unlock, a browser restart or a worker restart, `restoreDerivedAddresses` authenticates and opens it alongside the wallet state, in time for the first screen's primary protected address and the first sync.
  If the format differs from `derivedAddressFormat`, the worker derives the addresses again, as it does for any missing ones.
  Every sync still checks the full scan windows against Esplora (section 6).
  Removing a wallet, changing chain servers or resetting Saffron drops the sealed copy.
- After each successful sync, the service worker writes a ready-to-render snapshot (balances, coins, inscriptions, recent activity, and what the collections API last answered, section 7) to `chrome.storage.session`.
  The service worker answers `app.state`, unlocks and wallet switches without the snapshot (`RemoteAppState`), so cached first paints and metadata refreshes never send the snapshot through runtime messaging (a subsequent `wallet.sync` still returns the synced snapshot).
  Once unlocked, a wallet page reads the active wallet's snapshot directly from `chrome.storage.session` (the approval window skips it and reads only metadata), then watches session storage for updates and removals (`storage.session.onChanged`, so the sealed snapshots written to local storage never reach it).
  A page asks for `app.state` as its first script runs (`startPage` in `ui/page-start.ts`), reading popup memory in parallel when the surface remembers drafts, so a service worker Chrome has stopped starts while the app's scripts load; `PopupApp` also peeks the remembered top screen (`peekAskedPopupMemory`) to preload its chunk (code only, applying nothing until unlocked and verified), and when the page uses snapshots and `app.state` answers unlocked, that early loader starts reading the active wallet's snapshot from session storage while watching `storage.session.onChanged` for a lock, unlock or snapshot change until the app takes the answer (`takeAskedAppState` and `takeAskedPopupMemory` in `ui/stores/early-state.ts`); every later read asks again.
  Once a request's `check` passes while Saffron is unlocked, `requestApproval` (`background/provider/approvals.ts`) starts loading the first view immediately in parallel with fetching the last focused window and opening the approval window; `approval.view` reuses that load within the same unlocked session (committing any refusal `problem` only once the window requests it, so closing earlier still answers `4001`), and discards it after a lock.
  The service worker opens the approval window directly at the focused browser window's top right when it fits inside that window's frame (`besideToolbar` in `shared/approval-window.ts`, falling back to unplaced creation only if Chrome rejects off-screen bounds) and passes non-authoritative `kind` and `hint` query parameters so `entrypoints/approve/app.tsx` preloads the request's lazy screen chunk before mounting and `LoadingApproval` mirrors the incoming wallet bar, badge and skeleton layout, while the approval window's first script (`entrypoints/approve/main.ts`) starts `approval.view` (`askForApprovalView` in `ui/pages/approve/early-view.ts`, invalidated via `storage.session.onChanged` on lock or unlock so a stale session's view is never shown) and clamps the window to its screen only when needed (`moveBesideToolbar`) before `./app` loads, so chain review and screen chunk loading overlap while the window takes its place.
  The first `eagerApprovalThumbnails` (4) visible inscription thumbnails in market and PSBT listing approvals bypass `IntersectionObserver` (`eager` on `InscriptionIcon`) so their content fetches and sandbox iframes start in the first layout effect, while later items stay lazy.
  The app takes the answer to `app.state` as it mounts, in a layout effect, where an effect would wait for the first paint (`PopupApp`, and `ApprovalApp` for its view as well), so a page whose answer came while its scripts loaded draws its screen with its first paint.
  What a screen starts as it opens starts the same way: Home's first sync (`usePeriodicSync`), the sent screen's, a lazy screen's code, Receive's and the copy menu's read of the addresses, the watch that frames an inscription near the view (`useNearView`) and that frame's fetch, and the focus a field takes (`useFocusOnMount` in `packages/ui`), so keys typed as the unlock screen shows land in the password.
  Known, and accepted: a wallet switch made in another window isn't pushed to an open page, and is discovered when the page regains focus (`watchFocus`) or when an active-wallet operation is refused as `wallet-changed`.
  The page then shows the answer it has until focus or its first active-wallet operation, which Home makes as it opens (a sync): the service worker refuses it as `wallet-changed`, and the page reads the state again; a lock is heard directly through `storage.session.onChanged` (`watchLock` and `early-state.ts`).
  The Ledger page opens on a screen that makes none and shows nothing of a wallet, so it shows that screen until the user acts.
  Locking or unlocking a coin patches the active wallet's snapshot in session storage right away (`applyLockToSnapshot` in `background/services/sync.ts`) before running the follow-up sync, and a snapshot already shown is skipped only when its wallet, network, sync time, collections read time and patched coin lock state all match (`isShown` in `ui/stores/app.ts`).
- Every wallet's last snapshot is kept, one per wallet and network, however many wallets there are, as long as together they stay under 3 MB of JSON (`keptSnapshotCharacters` in `background/state/snapshot-store.ts`); otherwise a sync keeps the most recently synced that fit beside its own, so a wallet with very many coins keeps only its own.
  That is about 200 wallets of 20 coins and 50 transactions each, at about 15 KB a wallet, or about 30 that each hold 100 inscriptions as well, at about 100 KB.
  The addresses' last reads share session storage with them, kept only while they encode to at most 1,000,000 characters, since Chrome counts the snapshots there at about three times their JSON (`keptReadCharacters`, section 7, **Address history**).
  Stores, restores and removals run one at a time, so two syncs finishing together can't each keep a different set.
  A sync that changed nothing but its sync time isn't sealed again, nor is a read of the collections API that changed nothing but when it was made, so the sealed copy may carry earlier times than the one in session storage; a store checks the other slots' byte count first (`storageBytesInUse`) and reads their snapshots only when together they exceed the budget, and of its own only what the collections API answered.
  Removing a wallet drops its snapshots, and changing a network's endpoints drops that network's.
- Each kept snapshot of 3 MB or less is also sealed at rest with the data key (`sealed-snapshot:<wallet>:<network>` in `chrome.storage.local`, sealed like the wallet state, with its wallet and network as the purpose).
  Chrome empties session storage when it quits, so the first `app.state` after unlocking fills it again from the sealed copies, without replacing a newer snapshot a sync stored meanwhile.
  Which snapshots session storage holds is asked without reading one, from the bytes Chrome counts for each key (`storedKeys` in `background/storage/extension-storage.ts`), so a service worker that starts with them there reads none of them for `app.state`.
  Home then shows the last balances, coins and inscriptions right after unlocking, while the first sync reads the chain afresh.
  A sealed snapshot records its format (`snapshotFormat` beside `WalletSnapshot`), so it survives a rebuild or an update, and one of another format is dropped unread, since its shape may differ.
  The format goes up whenever the snapshot's shape or meaning changes; a test pins the shape of its test wallet's snapshot, so a change there without a new format fails; that wallet holds no inscriptions, openings, refresh notice or collections, so a change inside those types needs the bump by hand.
- Locking removes the static set of non-surviving keys (`clearedOnLockKeys` in `shared/storage-keys.ts`) directly from session storage without reading kept snapshots, leaving snapshots, the Wallets list's totals, `siteDocuments` and `pendingAccountEvent` (section 5, Unlocked state).
  A page requests a snapshot from session storage only after `app.state`, an unlock or a wallet switch answers unlocked, and discards any in-flight read as soon as it observes a lock.
  Resetting Saffron clears both storage areas, once the writes under way have landed: a sync's state, then its snapshot, then its wallet's total, then a change to the settings (`resetVault` in `background/services/vault-reset.ts`), so none lands after the clear and leaves an erased wallet's balances behind, or Saffron's trusted portals and servers for the next vault to take.
  Known low: a setting changed after the reset has waited for settings writes can still land after the clear.
  The lock that ends a reset records the toolbar's state again (`shownLockState`, section 5), which says nothing of a wallet.
- The popup marks its first paint once it has drawn a screen (`saffron:first-render`, made by `PopupApp`).
  A popup that opens again on a draft shows nothing until that screen's code has loaded, so it marks the paint that draws the screen, not the empty one before it (`loadingScreens` in `ui/components/lazy-screen.tsx` counts the screens still loading).
- Five end-to-end checks hold part of the budget (`e2e/performance.spec.ts`): the popup's first paint and balance with the service worker running, its first paint with the service worker stopped, its first paint of a Send draft it opens again on, which must show Send by then, the size of the scripts the sandbox page and a wallet page start with, plus the sandbox page's stylesheet (`startingScriptBytes` and `startingStyleBytes` in `e2e/built-scripts.ts`, each of which fails for a page that names none), and that each wallet page names its app's scripts (`appScriptsLeftToFetch`, which fails for a page that imports none).
  On CI's shared runners, which draw about twice as slowly, the time budgets are three times as long (`runnerSlowdown`), so there they catch only a paint that got much slower.
  A test in core fails if loading it builds a taproot output (`packages/core/test/load-cost.test.ts`): that multiplies a curve point, which takes milliseconds in every page and keeps core's code in the sandbox page's script.
- At rest, besides the sealed snapshots and derived addresses, only address indexes (used, issued, reserved, the last receive index scanned, and the ordinals ones added and chosen), whether a sync has scanned the account yet, locks, coin labels, the connected sites, the sends Saffron built and the marks of SVGs that drew too long persist, in the encrypted wallet state.

## 14. Networks

Saffron runs on mainnet, and nothing in it names a network: Settings has no network picker, and no screen, window or portal page says which one it is on.
A build runs one network, which its mode decides (`networkForMode` in `packages/chain/src/default-endpoints.ts`, read by `buildNetwork` in the extension and `portalNetwork` in the portal): mainnet in `production` (`wxt build`, the portal's `vite build` and `vite preview`) and in `development` (`wxt`'s dev server and the portal's).
Regtest is for the tests alone: the modes `regtest`, for the builds Playwright loads (`build:e2e` in the extension and the portal), and `test`, for Vitest, run the local stack in `infra/regtest` and nothing else (`isTestBuild`).
The builds Playwright loads are written apart from a release's: the extension's to `.output/chrome-mv3-regtest`, and the portal's to `apps/portal/dist-regtest` (`build.outDir` in its `vite.config.ts`), which the tests' preview and their Worker serve (`dev:worker:e2e` in `apps/relay`), so a test run never writes `apps/portal/dist`, the folder a deploy uploads.
A unit test of what only mainnet does runs as the dev server's build (`asMainnetBuild` in `apps/extension/test/service-setup.ts`).
Any other mode stops the build of the extension and the portal with an error naming the four (`buildModes` / `isReleaseBuild` in `packages/chain/src/build-mode.ts`), so a mistyped or new one can't ship regtest, its loopback host permission or a development build's trust in a local portal.
Signet and testnet4 are not offered.
`Settings.network` is the build's network, not a stored setting (`loadSettings`), and a wallet's derived state, its snapshots and a site's connections are still kept under it, so what an earlier build kept under another network is left alone and never read.
A removed wallet's snapshots go on every network (`forgetSnapshots`), and no service reads another network's servers than the build's (`chainClients`).
A Ledger or miniscript wallet holds keys for one network: one whose keys are for another network than the build's shows no addresses, and a backup or a portal's wallet for another network is refused (sections 5, 9 and 10).
`window.saffron` answers the one network as the common methods and WBIP name it, and refuses a switch to any other ([provider-spec.md](provider-spec.md)).
The collections API is named in the build too: mainnet has none yet, and the tests' builds ask the local one (section 7, **Collections and floor values**).
