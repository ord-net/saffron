# Saffron

Bitcoin + ordinals Chrome MV3 wallet (saffron.money).
TypeScript pnpm monorepo: Preact, Tailwind v4, Biome, Vitest, Playwright.

| Path | What it holds |
|---|---|
| `packages/core` | Bitcoin logic: keys, derivation, addresses, UTXO protection, transactions. No browser APIs. |
| `packages/chain` | Esplora (mempool's electrs) and ord clients, endpoint health |
| `packages/vault` | Password and passkey vault: Argon2id, AES-GCM, sealed JSON |
| `packages/miniscript` | rust-miniscript compiled to WASM, its TypeScript facade, the backup format |
| `packages/ledger` | Ledger's Bitcoin app over WebHID, for the extension and the portal |
| `packages/ui` | Design tokens and base components, for the extension and the portal |
| `packages/provider` | `window.saffron` types and error codes |
| `apps/extension` | WXT: service worker in `src/background`, Preact popup in `src/ui`, shared code in `src/shared`, e2e specs in `e2e/` (the portal's too) |
| `apps/portal` | Static web app where cosigners set up and sign miniscript wallets |
| `apps/relay` | Cloudflare Worker that serves the portal and keeps its wallets' sealed events, accounts and backup index |
| `apps/api` | Cloudflare Worker that answers the curated collections, their floors, and each inscription's collection |
| `apps/site` | saffron.money as one Worker of files: the homepage in `home/` with its script in `src/`, and the VitePress config that publishes the guides in `docs/` under `/docs` |

## Read before changing behavior

The docs are the spec.
Don't read them whole (`docs/architecture.md` is about 440 KB): grep the heading for your area and read that section.

- `docs/engineering.md`, always: `## Philosophy` (the safety rules) and `## How we review` (severities, the review bar).
- Before writing a rule, constant, format or type, grep `## Where knowledge lives` in `docs/engineering.md` for its owner and import it.
- `docs/architecture.md`, the section for your area:

| Area | Section |
|---|---|
| Popup, service worker, messaging, popup memory | `## 4. Process model and messaging` |
| Wallet kinds and their derivation paths, vault, passwords, passkeys, Ledger, locking, switching wallets | `## 5. Keys, vault and multiple wallets` |
| The ordinals and payment lanes, receive and change addresses, the gap limit | `## 6. Addresses` |
| Esplora and ord, syncs, servers and host access, the health check, privacy | `## 7. Chain data` |
| Collections, floor values, the collections API and its protocol | `## 7. Chain data`, **Collections and floor values** |
| Protected coins, the spend gate, coin control, fee bumps, consolidation, the sat-flow simulator | `## 8. UTXO protection and coin control` |
| The WASM engine, miniscript wallets in Saffron | `## 9. Miniscript wallets` (`### Engine`, `### In the extension`) |
| What the portal asks of a cosigner's wallet, what only Saffron adds, what each of the three keeps, every call between Saffron and a portal, the names | `## 10. Portal and relay`, `### How Saffron, the portal and the relay fit together` (read it first) |
| The portal's app, accounts and start page | `## 10. Portal and relay`, `### Portal app and accounts` |
| Setup text, key slots, events, members | `## 10. Portal and relay`, `### Setup, keys and members` |
| A wallet's page in the portal, export, backups on chain and from a file, reading its coins | `## 10. Portal and relay`, `### The wallet page and backups` |
| Proposals and their status, signing, Ledger in the portal, broadcasting, Refresh | `## 10. Portal and relay`, `### Proposals and signing` |
| The relay, its protocol, the backup index, hosting, what is trusted | `## 10. Portal and relay`, `### Relay and hosting` |
| The saffron.money homepage and docs site, and which docs it publishes | `## 10. Portal and relay`, `### Relay and hosting`, **saffron.money** |
| `window.saffron`, connections, site requests, trusted portals | `## 11. Provider`, then `docs/provider-spec.md` (every rule), `docs/portal-api.md` (the methods a portal calls), and the two the site publishes, `docs/provider-api.md` (short reference) and `docs/developers.md` (dApp guide) |
| Rendering inscriptions, the page boundary, approval-time review, the clipboard, recipient checks, build hygiene | `## 12. Security` |
| Speed targets, the snapshot the popup draws first and how it is kept | `## 13. Performance budget` |
| The one network a build runs, the tests' regtest builds | `## 14. Networks` |
| How the UI looks and reads | `## Design` in `docs/engineering.md` |

Also: `docs/roadmap.md` (what's built and planned), `docs/self-hosting.md` (running a portal), `docs/recover.md` (recovering a miniscript wallet with Bitcoin Core).
`docs/research/` holds notes on other wallets: ideas only.

## Rules

- Fail fast.
  Keep the safety rules, and show an error for everything else.
  Don't add fallbacks, retries or recovery paths for outages or odd server behavior.
- One home for each rule, constant, format and type.
  Import it; don't copy it.
- Write no code from other wallets; take ideas only.
- Write the unit as SATS, in capitals, never `sats` (except `rare sats`, always lowercase): in UI text, messages, docs and comments (`## Design` in `docs/engineering.md`).
- A bug fix comes with a test that fails against the old code.
- Update the docs in the same change as the code, following `## Writing docs` in `docs/engineering.md`.
  Mark unbuilt features as planned.
- Review in rounds until a round finds nothing at Medium or above (`## How we review`).
- Never commit `.keys/`, `.claude/`, `docs/mockups/` or other secrets and local files.
- The regtest stack (bitcoind, Esplora on 3002, ord on 8080) is shared.
  Don't wipe or restart it without asking.
  Don't send test inscriptions to the miner wallet's addresses.

## After every change

1. Run the checks below that cover it.
2. Commit it.
   The tree may hold the owner's uncommitted work, so stage only your change's files and hunks.
3. After a code change, rebuild so the owner can reload it: `pnpm build` (`apps/extension/.output/chrome-mv3`), plus `pnpm --filter @saffron/portal build` when the portal or a package it imports changed.

## Checks

Every build, test and typecheck builds the miniscript engine first, so they need Rust, a clang that targets WebAssembly and wasm-bindgen-cli (README, Development).
A build also needs the manifest key in `.keys/` and stops without it.
`pnpm manifest-key` makes one, and a new key gives the extension a new ID, under which the owner's loaded builds find none of their wallets, so ask before making it.

```bash
pnpm lint
pnpm lint:rust
pnpm typecheck
pnpm test
pnpm test:e2e     # needs pnpm regtest:up
pnpm test:core    # needs pnpm regtest:up
pnpm test:ledger  # needs Docker and pnpm regtest:up
```

Saffron runs mainnet alone; regtest is for the tests, in builds only they use (`build:e2e`, `.output/chrome-mv3-regtest`), and Vitest runs regtest too (`asMainnetBuild` in `apps/extension/test/service-setup.ts` for what only mainnet does).
`pnpm test:e2e` builds that extension, then starts or reuses the relay on 8787, the portal on 5174, the relay's Worker on 8788, the test dApp on 5175, and the collections API on 8789 with the fake list and market it reads on 8790.
Its portal is built for regtest into `apps/portal/dist-regtest`, which the run serves on 5174 and from the relay's Worker on 8788 (`dev:worker:e2e`), so a run never writes `apps/portal/dist`, the folder a deploy uploads.
The owner's local portal on 5174 and `dev:worker` on 8788 run mainnet: stop one running there before the run, since Playwright would reuse it.
It runs Playwright's own Chromium: install it once with `pnpm --filter @saffron/extension exec playwright install chromium`.
Run one spec with `pnpm --filter @saffron/extension exec playwright test e2e/<name>.spec.ts` after a `pnpm --filter @saffron/extension build:e2e`.
The relay's two wrangler servers share `apps/relay/.wrangler/tmp`, and a reload can break both: if a run hangs or the portal specs fail to connect, check that 8787 and 8788 answer, and restart the one that doesn't.
Each local wrangler server takes an inspector port of its own, 9229 to 9232, and one that stops with `Address already in use (socket "direct:1:default")` found its port held by another process.
The relay's `dev` takes wrangler's default, 9229, and moves to the next free port when that one is held, so it may be the holder.
The collections API keeps what it read in `apps/api/.wrangler/regtest`, and the fakes keep nothing, so a spec lists a collection under a slug of its own.
