# Saffron

Saffron is a Bitcoin wallet browser extension with first-class ordinals support ([saffron.money](https://saffron.money)).
Inscriptions live at Taproot addresses kept apart from payments, one to start with and more when you add them, payment addresses rotate so none is reused, and you can hold several independent wallets.
Miniscript wallets live under a seed, and a portal lets cosigners set them up and sign together, with Saffron, a Ledger or any wallet that signs PSBTs.

- [Architecture](docs/architecture.md)
- [Engineering philosophy and lessons](docs/engineering.md)
- [Provider API (`window.saffron`)](docs/provider-api.md)
- [`window.saffron` in full](docs/provider-spec.md)
- [Portal methods](docs/portal-api.md)
- [Building a dApp for Saffron](docs/developers.md)
- [Roadmap](docs/roadmap.md)
- [Running your own portal](docs/self-hosting.md)
- [Recovering a miniscript wallet with Bitcoin Core](docs/recover.md)

MIT licensed.
Written from scratch: other wallets are studied for ideas only, never for code.

## Development

Requires Node 24+, pnpm 10 and Docker.
Every build, test and typecheck builds the miniscript engine first, so you also need Rust through rustup (`packages/miniscript/rust/rust-toolchain.toml` pins the version), a clang that targets WebAssembly (`brew install llvm` on macOS) and `cargo install wasm-bindgen-cli --version 0.2.130 --locked`.

```bash
pnpm install
pnpm manifest-key      # once: the key that pins the extension ID; a build stops without it
pnpm dev               # extension with hot reload
pnpm regtest:up        # bitcoind + Esplora + ord on regtest, which the tests run against (see infra/regtest)
```

| Command | What it does |
|---|---|
| `pnpm test` | Unit tests for every package |
| `pnpm typecheck` | TypeScript across the monorepo |
| `pnpm lint` / `pnpm format` | Biome check (formatting, security rules and package/layer boundaries) / apply fixes |
| `pnpm lint:rust` | Rust `cargo fmt --check` and `cargo clippy -- -D warnings` (native and `wasm32-unknown-unknown`) |
| `pnpm build` | Production build in `apps/extension/.output/chrome-mv3` |
| `pnpm test:e2e` | Builds the tests' extension and portal, which run regtest, starts the relay, the portal, its Worker and the test dApp (or reuses running ones), and runs Playwright against the regtest stack. Once, first: `pnpm --filter @saffron/extension exec playwright install chromium` |
| `pnpm regtest:down` | Stops the regtest stack; `pnpm regtest:down -- --wipe` also deletes the chain and the indexes |
| `pnpm regtest:status` | bitcoind, Esplora and ord heights |
| `pnpm test:core` | Checks the miniscript engine's descriptors and addresses against the regtest node's Bitcoin Core |
| `pnpm test:ledger` | Builds Ledger's Bitcoin Test app (once) and runs the Ledger tests against it in Speculos (Docker); the extension's spends on regtest, so it needs the regtest stack |
| `pnpm --filter @saffron/relay dev` | The relay on `http://127.0.0.1:8787` (`wrangler dev`), for the portal's dev server |
| `pnpm --filter @saffron/portal dev` | The portal on `http://127.0.0.1:5174`, passing the relay's paths to the local relay |
| `pnpm --filter @saffron/relay dev:worker` | The portal's last build and the relay as one Worker on `http://127.0.0.1:8788`, as a portal of your own runs |
| `pnpm --filter @saffron/relay deploy:worker` | Deploys a portal of your own to Cloudflare ([docs/self-hosting.md](docs/self-hosting.md)) |
| `pnpm --filter @saffron/relay deploy:saffron` | Deploys Saffron's own portal to portal.saffron.money |
| `pnpm --filter @saffron/site dev` | The docs site alone, from `docs/`, on `http://127.0.0.1:5209/docs/` (VitePress) |
| `pnpm --filter @saffron/site preview` | Builds the homepage and the docs site, and serves them as their Worker does on `http://127.0.0.1:5230` |
| `pnpm --filter @saffron/site deploy:worker` | Builds the homepage and the docs site, and deploys them to saffron.money |
| `pnpm --filter @saffron/api dev:fakes` | A fake curated list and market on `http://127.0.0.1:8790`, which regtest has none of, for the tests' collections API |
| `pnpm --filter @saffron/api dev` | The tests' collections API, for regtest, on `http://127.0.0.1:8789` (`wrangler dev`), reading galleries from the regtest ord and the rest from the fakes |
| `pnpm manifest-key` | One-time, before the first build: creates the signing key that pins the extension ID (`.keys/`, never committed). A new key is a new ID, and under it Saffron finds none of the wallets an earlier build kept. `SAFFRON_MANIFEST_KEY` gives a build the public key instead |

The design gallery is at `chrome-extension://<id>/design.html` in the dev server's build and the tests' builds.
A release build (`pnpm build`) leaves it out.

### Try the wallet

```bash
pnpm build
```

Load `apps/extension/.output/chrome-mv3` as an unpacked extension (`chrome://extensions`, Developer mode, **Load unpacked**).
After each rebuild, click **Reload** on Saffron there: Chrome keeps running the old service worker until then, and the new pages refuse to talk to it.

Saffron runs mainnet, so a wallet made there holds real bitcoin.
Regtest is for the tests alone: `pnpm test:e2e` builds an extension and a portal of its own that run the local stack (`pnpm regtest:up`), and its specs fund and inscribe with the scripts in `infra/regtest/scripts`.

## Layout

```
apps/extension     WXT + Preact + Tailwind v4 extension
apps/portal        static web app where cosigners set up miniscript wallets
apps/relay         Cloudflare Worker that serves the portal and keeps its wallets' sealed events, accounts and backup index
apps/api           Cloudflare Worker that answers the curated collections, their floors, and each inscription's collection
apps/site          saffron.money homepage and VitePress docs site as one Cloudflare Worker
packages/core      keys, derivation, addresses, UTXO protection, transactions (no browser APIs)
packages/chain     Esplora and ord clients, endpoint health
packages/vault     password and passkey vault: Argon2id, AES-GCM, sealed JSON
packages/miniscript rust-miniscript compiled to WebAssembly, with a TypeScript facade and the backup format
packages/ledger    Ledger's Bitcoin app over WebHID, shared by the extension and the portal
packages/provider  types and error codes of window.saffron
packages/ui        design tokens and base components shared by the extension and the portal
scripts/           repository tooling (manifest key generator)
infra/regtest      local Bitcoin stack for development and CI
infra/node         optional node stack for running your own Esplora and ord
infra/ledger       Ledger's Bitcoin Test app in Speculos, for the Ledger tests
```
