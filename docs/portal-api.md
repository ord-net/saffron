# Portal methods

The methods of `window.saffron` that a miniscript portal calls, to set wallets up and sign for them.
[provider-spec.md](provider-spec.md) has the rules of a site's methods, and its Errors table covers these too.
Which of the portal's buttons makes each call, and everything else that passes between Saffron and a portal, is in one table in [architecture.md](architecture.md), section 10 (How Saffron, the portal and the relay fit together).
Each call but `signInToPortal`, `setUpMiniscriptWallet`, `openMiniscriptWallet`, `proveMiniscriptHandoff` and `keepMiniscriptInviteLink` names the network it expects, `mainnet` (a `network` that isn't text is `-32602`), and Saffron answers `4901` to any other name, before any window.
Every call but `openMiniscriptWallet`, `proveMiniscriptHandoff`, `openMiniscriptDraft` and `keepMiniscriptInviteLink` opens an approval window, unlocking the wallet first if it's locked; they don't use connections, so every call that opens a window is approved on its own.
A portal is Saffron's own, `https://portal.saffron.money` in a release build and the local one on `127.0.0.1:5174` (or `localhost:5174`) in a development build, or one the user trusts by signing in there with `signInToPortal`, such as one they run themselves ([self-hosting.md](self-hosting.md)).
Saffron can trust any https site, and in a development build an http page on localhost or 127.0.0.1 too (`canTrustPortal` in `apps/extension/src/config/portal.ts`).
Saffron checks trust again before returning a membership proof, a backup or a payment draft.
`setUpMiniscriptWallet`, `proveMiniscriptKey`, `openMiniscriptWallet`, `proveMiniscriptHandoff`, `openMiniscriptDraft`, `keepMiniscriptInviteLink`, a `statement` passed to `getMiniscriptKey`, and an `inviteLink` to `addMiniscriptWallet` answer only a trusted portal, else `-32602` with "Sign in with Saffron on this portal first"; `getMiniscriptKey` without `statement`, `signMiniscriptTransaction` and `addMiniscriptWallet` without one answer any site, each in its own window.
What their windows refuse, and what fails once approved, says what Saffron holds (whether it has a seed, which keys and wallets, which coins), so only a trusted portal hears why: any other site, a portal signing in for the first time included, gets `4001` with "The request was rejected in Saffron", as when the user rejects a request that could have been approved, so the windows the user closes teach a page nothing.
A portal sets up, opens or keeps an invite link only for a wallet it sees (`wallets` in `signInToPortal`, below), so a wallet that is at another portal shows "This wallet is at another portal.", and **Keep link** says when keeping one makes Saffron open the wallet at this portal instead of another.
Settings → **Portals** lists them, picks the default one, and removes one (Saffron's own stays).

- `getMiniscriptKey({ network, statement? })` resolves to `{ key, signature? }` with the selected seed's next BIP87 account key, `[fingerprint/87'/c'/n']xpub`, also available under **Vault & multisig** → **Share a public key**.
  When a trusted portal also passes its member `statement` for that slot (under the same rules as `proveMiniscriptKey`), the approval window shows both the key and the statement, and approving signs the statement with that key's own account key in the same step, resolving with `signature`.
  A portal Saffron doesn't trust yet asks without one, as Saffron's own does for an account that didn't sign in with Saffron.
  With more than one recovery phrase, the window selects the active wallet's recovery phrase by default (or the first recovery phrase if the active wallet isn't one) and offers a wallet picker to switch.
  If the key changes while the window is open, approving is refused.
  The seed's account counter moves on when a wallet using the key is added, so until then every request gets the same key.
  Ledger wallets aren't offered: when the user has one, the window says a Ledger's key comes through the site's own Ledger option.
- `addMiniscriptWallet({ network, wallet, inviteLink? })` takes a descriptor or a Saffron backup file's text (at most 65,536 characters), which Saffron opens with its seeds and resolves to `{ name, added, backedUp }`.
  When the portal passes `inviteLink` for a wallet Saffron already has (the same descriptor on that network), the window asks to keep that invite link instead, and approving stores it on that wallet, with the backup's key names when it is one, and resolves with `added: false`; without one, a wallet Saffron has is refused in the window.
  Replacing a link fails if the reviewed wallet was removed or its link changed while the window was open.
  A backup's key names become the wallet's.
  For a new wallet, the window also offers **Download backup** and **I saved this backup file** inline; when checked, Saffron runs its backup roundtrip check on approval and unlocks Receive at once.
  `backedUp` says whether Saffron counts the wallet's backup file as saved, for a wallet it adds and for one it already had: until it does, Saffron shows none of the wallet's addresses, so the portal tells the user to back the wallet up in Saffron.
  `inviteLink` is the link that opens the wallet at the portal, which Saffron keeps in its encrypted wallet state to open from the wallet's details and from Send's **Continue in portal**: only a trusted portal may pass it, and only a link to its own origin with the wallet's secret after the `#` (`isInviteLink` in `apps/extension/src/config/portal.ts`, at most 2,048 characters), else `-32602`.
  Saffron checks a descriptor, and that a backup's header reads, names no more paths than a Saffron wallet has keys and holds no more secrets than they fill, before the window opens and answers `-32602` with the reason if it's refused; a backup opens once the window has unlocked Saffron, and a backup none of Saffron's seeds opens, whose descriptor the engine refuses (with Saffron's own reason, since the engine's repeats the site's text), or whose key names don't match its keys, is refused there.
  The checks that need the unlocked wallet (architecture, section 9) show in the window instead; closing or rejecting it then answers a trusted portal `-32602` with that reason, and any other site `4001`.
  Any other error while the window gets ready, such as Saffron locking meanwhile, answers `4001`.
  A backup's name is at most 64 characters.
  The window lists the wallet's keys, marking the seed's own, who can spend, and the ordinals and first payment addresses, and warns when Saffron's seeds together complete a path meant for more than one signature.
  Saffron checks everything again when the user approves.
- `openMiniscriptWallet({ handoff })` resolves to `{ wallet, key, walletId, draft? }`: the backup file's text of the wallet the user opened in the portal from Saffron, the seed's key in that wallet, which opens it, the wallet's ID in Saffron, and any spend draft Send handed over (`ProposalDraftHandoff`).
  Saffron opens a wallet that isn't at a portal yet at the default portal's `?open=<handoff>`, a random UUID it keeps for five minutes, and the portal opens the wallet as its account's list has it, or sets it up from that file.
  No window opens: the user asked in Saffron, or approved `setUpMiniscriptWallet`.
  A handoff that isn't a UUID answers `-32602`; one Saffron didn't make, made for another portal, or spent, expired or dropped by a lock fails with "This link to open a wallet has expired", and such a use by a trusted portal spends it.
- `proveMiniscriptHandoff({ handoff, statement })` resolves to `{ signature }`, signing `statement` with the opening key of the wallet that `handoff` carries so sharing a wallet from Saffron confirms membership in the same flow with no second window.
  It runs at most once per open handoff, after `openMiniscriptWallet` and before `keepMiniscriptInviteLink`, for the trusted portal the handoff was made for, and never for a spend-draft handoff.
  `statement` follows the same rules as `proveMiniscriptKey` and is checked before the handoff is touched, so a malformed or cross-portal statement answers `-32602` without spending the handoff.
  A wallet that moved to another portal meanwhile fails with "This wallet is at another portal.".
- `openMiniscriptDraft({ handoff, network, descriptor })` resolves to `{ draft }` for a wallet already at a portal that Saffron opened with `?draft=<handoff>` from Send's **Continue in portal**.
  `descriptor` is the descriptor of the wallet the portal's page built from the link's events, as the engine writes it; without one, or with a blank one, the call answers `-32602`.
  Saffron hands the draft only to the wallet it was drafted for: a wallet with another network or descriptor fails with "This payment was drafted for another wallet than the one this invite link opens.", and that use spends the handoff.
  A `network` Saffron isn't on (`4901`) and a `descriptor` that is missing or blank are refused before Saffron looks the handoff up, so it stays good for a call that names both.
  Recipient, amount, or inscription ID and the coin Send showed it on (`outpoint`, as `txid:vout`), path and fee stay inside the one-time handoff and never enter the URL; the handoff works once, for five minutes, and only for the portal it was made for.
  A draft (`ProposalDraftHandoff`) is the payment Send filled in (`ProposalDraftPayment`) with `lockedOutpoints`, the wallet's coins the user locked in Saffron, each as `txid:vout`: Saffron signs no proposal that spends one, so the portal's proposal picks none of them.
  The one exception is the coin the draft names for its inscription (`outpoint`): the user picked it, so the portal still offers it, and Saffron signs for it only once the coin is unlocked.
  A wallet whose invite link has moved to another portal meanwhile answers "This wallet is at another portal.", and that use spends the handoff.
- `keepMiniscriptInviteLink({ handoff, inviteLink })` resolves to `{ name }` and stores `inviteLink` on that wallet, which Saffron opens from then on.
  It takes the same handoff once, after `openMiniscriptWallet`, and the same invite link rules as `addMiniscriptWallet`.
  A competing change to the link during this step makes the write fail.

- `signMiniscriptTransaction({ network, transaction, path })` takes an unsigned transaction as hex (at most 200,000 characters) and a spend path as the engine describes it (signers, timelocks, hash locks, branch), and resolves to `{ signatures }`: raw signatures, `{ input, key, signature }`, with `key` the key's position in the wallet and `signature` as the witness carries it.
  A transaction that doesn't parse or a path that isn't in the engine's path shape answers `-32602` before any window opens.
  A path can name at most 20 signer groups, 20 keys across them and 1,000 hash locks.
  Saffron takes nothing else from the page: it finds the wallet with that path holding the first coin, reads its coins itself and checks the transaction against them (architecture, section 9, Signing for the portal).
  A problem shows in the window with Approve off.
  Closing it answers a trusted portal `-32602` with the problem, except for local address book refusals, which return the standard `4001` rejection.
  Other sites receive `4001` when this window is dismissed.
  The window shows where the coins go, the fee, what leaves the wallet, the path, the keys that sign, the txid and any mempool transactions it replaces.
  A window loaded again, as after Saffron locked, reads and checks again.
  Saffron signs only the plan the window showed last, after checking its locks again, and that no send of its own spent one of the plan's coins meanwhile, but for a transaction the window said this one replaces.
  Before returning its signatures, Saffron reserves local Bitcoin receive addresses paid by the proposal and checks the coin locks again.
  If the review expires after ten minutes, the user must reject the request and start a fresh review from the portal.

- `signInToPortal({ challenge })` resolves to `{ account, signature, listKey, fingerprint, wallets }`, for a site Saffron can trust as a portal (any other gets `-32602`).
  Approving makes the sign-in and then trusts the site as a portal; the first time, the window is titled **Sign in to a new portal** and says what the portal may then ask for.
  If a trusted portal was removed or the list of wallets shown for the chosen seed changed, the window asks the user to reject the request and start sign-in again from the portal.
  `challenge` is the portal's sign-in text (`signInText` in `packages/core/src/messages/sign-in.ts`: the portal's origin, a nonce and the time it was written), which must name the calling origin and be at most 5 minutes old, when the window opens and again on approval.
  To end other sessions for the same account, the portal sets `signOutOthers` when it makes the challenge.
  The signed `Portal` line then ends in ` (sign out other sessions)` and the approval window says those sessions will end.
  The seed the user picks, the active wallet's own first, signs it with a key it makes for that origin alone (`portalKeys`, a hardened path no wallet uses, then HMAC with the origin), linked to none of its coins.
  `account` is `saffron-<x-only key in hex>`, `signature` a BIP340 signature in base64, `listKey` 32 bytes in base64url that seal the account's list of miniscript wallets (both keys are the same for the seed and origin every time), and `fingerprint` is the seed's 8-character lowercase master key fingerprint, shown in the approval window so the portal can label the signed-in wallet locally without sending it to the relay.
  `wallets` is the seed's miniscript wallets that are at this portal or at none yet, `{ walletId, name, network, inviteLink, backup }`, with `inviteLink` the one Saffron keeps for each or null; the window names them under **Miniscript wallets the portal sees**.
  `backup` is the wallet as its backup file keeps it, `{ name, network, descriptor, keyNames, createdAtHeight }`, for a wallet with an invite link, and null for one without: the portal holds the link to that wallet, since on a relay that lost a wallet's events whoever holds its link can set up another under it.
- `setUpMiniscriptWallet({ walletId })` resolves to `{ handoff }`, for a trusted portal only, once the user approves a window that names the wallet, and says that the portal gets the wallet's backup, reads its keys, policy and addresses, that Saffron also confirms their key there, and that it gets no key that signs (a `walletId` that isn't one of Saffron's miniscript wallets shows "Saffron has no such miniscript wallet." and can't be approved).
  The handoff works as one in `?open=` does, with `openMiniscriptWallet`, optionally `proveMiniscriptHandoff`, then `keepMiniscriptInviteLink`, from the portal that asked for it.
- `proveMiniscriptKey({ network, key, statement })` resolves to `{ signature }`, for a trusted portal only.
  `key` is a seed's BIP87 key as the portal keeps it, `[fingerprint/87'/c'/n']xpub`, on the network asked; any other path is refused before a seed derives anything.
  `statement` is a member statement (`memberStatement` in `packages/core/src/messages/member-proof.ts`: the portal's origin, the wallet's ID at the portal, the member's author and the slot), at most 1,000 characters, and must name the calling origin exactly, since a proof counts only at the portal it names; anything else is refused with `-32602` before a window opens, one naming another portal with "This statement is for \<origin it names>, not \<calling origin>."
  The window shows the key, the seed that holds it (or says none does) and the statement word for word; approving signs the statement as a legacy signed message by the key's own account key, the public key at the top of the xpub.
