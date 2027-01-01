# NorthKeep Security Model — v0.1 (M0 scope)

*Plain-language first, mechanism second. This document grows with each
milestone; sections marked (M1+)…(M5) are placeholders with intent stated.
Honesty about limits is a product feature — see KNOWN-LIMITS.md.*

---

## What we protect against (M0 threat model)

| Threat | Protection |
|---|---|
| Vault file stolen (laptop theft, backup leak, cloud-drive sync) | File is XChaCha20-Poly1305 ciphertext; useless without BOTH the passphrase and the device secret |
| Passphrase guessed offline against a stolen file | Attacker also needs the device secret file — a random 256-bit value that makes offline guessing pointless (1Password Secret-Key pattern) |
| Vault file tampered with | AEAD authentication fails closed: any modified byte makes the vault refuse to open. KDF parameters in the header are bounds-checked before use, so a tampered header cannot demand unbounded Argon2id work (pre-authentication DoS) |
| History silently edited by *naive* tooling with vault access | Per-entry hash chain: edits by tools that don't rebuild the chain are detected on verify/export. The chain is unkeyed — see the limits below for what it does NOT stop |
| Us (NorthKeep the company) | Nothing to protect against yet: M0 has no network code at all. The invariant that carries forward: we never see plaintext |

## What we do NOT protect against (stated plainly)

- **Malware on the unlocked machine.** While a command runs, the key and the
  decrypted database exist in process memory. An attacker with code execution
  or root on the user's machine wins. This is true of every local-first tool.
- **A forgotten passphrase or lost device secret.** There is no recovery. This
  is the point: no back door for an attacker means no back door for support.
- **Weak passphrases chosen by the user** — mitigated (Argon2id is slow to
  brute-force, and the device secret must also be stolen) but not eliminated.
- **A chain-aware attacker with write access to the open vault.** The hash
  chain is unkeyed BLAKE2b; anyone who can write the database and knows the
  (open, published) algorithm can recompute every hash and the chain head
  consistently. The chain detects naive edits, not a deliberate forger who
  holds the same access as the user. Real tamper-proofing against a key-holder
  would need a MAC or signature under a key the editor doesn't have — not
  claimed, not in M0.
- **The `.bak` file retains the immediately-previous vault state** (encrypted,
  same keys). Content you delete is only durably gone after a *subsequent*
  save overwrites the backup. See KNOWN-LIMITS.md.
- **Semantic/contextual privacy** (M3+): content-level redaction cannot make
  free text anonymous. We say so in the product.

## Key derivation (M0 — see ADR 0001)

```
password_key = Argon2id( passphrase, salt,
                         opslimit = MODERATE, memlimit = MODERATE )   # libsodium crypto_pwhash
master_key   = BLAKE2b-256( password_key, key = device_secret )       # libsodium crypto_generichash, keyed
```

- `salt`: 16 random bytes, stored in the vault file header (public by design).
- `device_secret`: 32 random bytes generated at `init`, stored at
  `~/.northkeep/device.secret` (mode 0600) as hex. **The user must back it up**;
  init says so loudly.
- Two independent secrets, combined with a keyed hash: a stolen vault file +
  weak passphrase is still not crackable without the device secret; a stolen
  device secret without the passphrase cannot open the vault file.
- The device secret alone is still the sync account's credential. Cloud Connect's
  takes the passphrase too, on a server that supports it, once the user has used
  Make your key safer or first shared from an app with ADR 0116. Until then, whoever has the device secret,
  with no passphrase, can connect as the user and read and change every Shared
  scope. Before and after, they can delete the online copies for good,
  overwrite the synced one, and open the web billing page. If the user syncs, they can also
  download the encrypted vault and guess at the passphrase offline with no limit
  on tries, so a weak passphrase does not protect private scopes from them.

## Vault file format (`.nkv`)

```
[ magic "NKV1" | salt 16B | opslimit u32LE | memlimit u32LE | nonce 24B | ciphertext ]
```

- Ciphertext = XChaCha20-Poly1305-ietf over the serialized SQLite image, with
  the entire header as AEAD associated data (header tampering ⇒ open fails).
- Fresh random nonce on every save.
- The SQLite database exists only in memory while a command runs. Saves are
  atomic: write `vault.nkv.tmp`, fsync, rename over `vault.nkv`; the previous
  version is kept as `vault.nkv.bak`.
- Key material is zeroed (`sodium_memzero`) when the vault handle is closed.

## Crypto rules (non-negotiable, from CLAUDE.md)

libsodium primitives only, via `sodium-native`. No hand-rolled crypto. Any
change to key handling requires an adversarial review session before merge.

## Background access (M1 — see ADR 0002)

AI apps reach the vault through the MCP server, which Claude Desktop runs in
the background with no terminal. Access is an explicit grant: `northkeep
unlock` derives the master key once (passphrase + device secret) and parks it
in the macOS Keychain, or on Linux in the Secret Service (ADR 0064). `northkeep
lock` revokes it. The passphrase is never stored. If Linux has no Secret
Service, background unlock is off unless the user runs `northkeep unlock
--allow-key-file`; only then is the derived key written to
`~/.northkeep/master.key` at mode 0600, and NorthKeep says so. That file is not
encrypted. Plainly: **while unlocked,
the vault is as protected as your saved passwords. Your login session is the
wall, and the file fallback is only as strong as the permissions on your
files.**

Every MCP call opens the vault fresh under a file lock and closes it before
returning, and appends a content-free line to `~/.northkeep/mcp-calls.log`
(tool, filters, counts — never memory content, never query text). `northkeep
log` shows what every AI app asked of the vault.

## Roadmap sections

- **(M3, shipped; Tier 3 per ADR 0022) Redaction tiers:** Tier 1 deterministic
  (always on), Tier 2 pseudonymization (on-device), Tier 3 blanket dates and
  deterministic name masking. Redaction reduces disclosure; it cannot make free
  text anonymous — see KNOWN-LIMITS.md.
- **(M4) Scope enforcement + audit log:** capability-based scope grants per
  conversation; immutable audit export.
- **(M5) Sync:** client-side-encrypted blobs; server stores ciphertext and
  version numbers only.

## Agent tools and MCP servers (M10–M12 — ADRs 0028–0031, 0033–0035)

Converse can use tools, all off by default and user-enabled: web search (Brave)
and web fetch (M10), local MCP servers over stdio (M11), and remote MCP servers
over HTTPS with OAuth sign-in (M12). What this changes about egress, plainly:

- **A new class of egress exists: tool-call arguments.** When the user allows a
  tool call (per call, or under a revocable grant created at a live prompt),
  the arguments — and only the arguments, never the vault or transcript — are
  screened for secret shapes, protected names, and vault content, masked by the
  tool-egress redaction floor, and then sent to the tool's destination. A
  per-turn proof shows what left. The audit log stays content-free.
- **Tool results are untrusted input.** Fetched pages, MCP results, and
  server-supplied tool descriptions enter the conversation and travel to the
  selected model provider with it. A server's own text is length-capped and
  sanitized before any human review surface shows it.
- **All tool traffic crosses one SSRF wall** (`guardedFetch`): the JSON-RPC
  POST, the SSE stream, and OAuth discovery alike. Private-address and
  redirect tricks fail closed.
- **Remote MCP sign-in** is two-phase: discovery first shows which
  authorization server the browser would open (loudly if cross-origin), and
  only then may a browser open. The OAuth callback is a short-lived loopback
  listener on `127.0.0.1:8788`. Tokens and user-created client credentials
  live only in the macOS Keychain (service `northkeep-mcp-oauth`), never in
  config files — which makes remote MCP macOS-only. Adding a server stores an
  address and contacts nothing; connecting is passphrase-gated.
- **The privacy ceiling:** a chat pinned Private-only refuses remote MCP tools
  outright (no click-through); web search/fetch still run under a pin, per the
  user's standing approvals. Local stdio servers are outside NorthKeep's
  egress boundary: a local program the user installed may forward what it is
  given, which is its egress, not ours — arguments to a `strict` server get
  the tool-egress floor before it sees them.

KNOWN-LIMITS.md carries the full, current statement of these behaviors and
their limits; where this summary and KNOWN-LIMITS disagree, KNOWN-LIMITS wins.

## Shared scopes: the optional connector (ADR 0019 + ADR 0020)

Everything above assumes the ciphertext-only guarantee: our servers never see
plaintext. The hosted connector is the one deliberate, opt-in place your shared
memory is decrypted on our infrastructure, and it is a *separate* service from
vault-sync.

- **Default private.** Nothing is shared until the user explicitly marks a
  specific scope Shared, confirmed loudly, badge-visible, and reversible. A
  private scope (a client matter, a patient) never reaches the connector.
- **Two servers, two different guarantees.** The vault-sync server (ADR 0009)
  holds ciphertext only and cannot be made to decrypt: it never handles a key at
  all. The connector store (ADR 0019, encryption at rest per ADR 0020) is a
  physically separate service with its own database. Its database holds only
  ciphertext of shared-scope content, and NorthKeep keeps no key in that database
  that can read it: the decryption key is rebuilt per request from the connected
  app's own credential plus a secret held in the connector's server environment (a
  "pepper"), which is never written to the database. The difference that matters:
  the connector *does* decrypt, per request, to serve the user's AI apps. So the
  honest claim is "we do not store a key in the database that reads shared
  content," never "we cannot read." A compromised connector holds the pepper and
  could be modified to capture keys and plaintext on requests going forward.
- **What stays visible even with content encrypted.** Scope NAMES and labels (a
  lawyer's matter name is itself sensitive; pick neutral scope names if that
  matters), entry ids, per-scope memory counts, ciphertext lengths (which
  approximate content length), timestamps, `entry_hash` values, and the
  content-free audit trail, and for each answer or cleanup an app reports its id (a
  cleanup's carries its memory count), kind and time. Encryption at rest covers
  content, not this metadata.

| Aspect | Vault-sync server | Connector store |
|---|---|---|
| A breach of the database alone reveals | ciphertext blobs + version numbers only | ciphertext of SHARED entries (neither the app credential nor the server pepper lives in the database, so the content cannot be decrypted from the database alone); scope names and labels, entry ids, counts, ciphertext lengths, timestamps, entry hashes; account hashes; OAuth client registrations; token/code HASHES |
| A breach of the database alone does NOT reveal | anything in the clear | shared-scope content in the clear; private scopes; the vault ciphertext (a different database); passphrases, keys, device secrets; email or card |
| A compromised RUNNING server or runtime | still nothing in the clear (no key ever presented) | NOT protected: it holds the pepper and sees the derived key and plaintext per request, and could capture them going forward; process memory dumps are likewise not protected |
| Derived from content | nothing | nothing (no embeddings, no content logs, no analytics) |

Plainly, encryption at rest protects against: theft of the connector database or
its backups, an insider with database-only access, and legal process served
against the database alone. It does NOT protect against: a compromised or
malicious running server (it holds the pepper and decrypts per request), memory
dumps of the live process, or the connected AI provider, which reads whatever it
retrieves from shared scopes in full, under that provider's own policy. That last
exposure is the same truth as local Connect (ADR 0013), now over the network, and
it is unchanged by ADR 0020.

Unshare deletes the scope's memories, and any replacement waiting in it, from
the connector immediately. An answer, cleanup or undo an app reported about the
scope stays, hidden and encrypted, until a later Mac pull, a push or a report, or
until everything is unshared; the record of pairs already answered stays until a later
push; the ids of memories an app asked to forget, the unshared scope's name and
time, an undo that names no scope, the audit trail and the account records stay
too (see KNOWN-LIMITS.md). A memory forgotten on a device is deleted from the
connector when that device next pushes. A memory an app asks to forget is hidden
from connected apps at once, any waiting cleanup that names it is deleted, and
the memory is deleted after the user approves it and a device tells the
connector; one that never reached the vault is deleted without asking. A waiting
cleanup's record stays when a device forgets a memory it names. Deletion cannot
recall copies an AI app already retrieved while the scope was shared.

## Local Search Sidecar (`index.nkx`) (ADR 0102)

`index.nkx` is a local XChaCha20-Poly1305 encrypted SQLite sidecar stored beside
`vault.nkv` using a domain-separated `search_key` (`BLAKE2b("nk-search-index-v1", master_key)`).
Unlike `vault.nkv`, `index.nkx` is never synced and leaves no `.bak` file on disk
(all writes use `writeAtomicNoBak`). `vault.lock()` deletes the unlock session key,
`Vault.forget()` / `deleteProject()` purge indexed tokens/vectors synchronously, and
the `inbox` scope is excluded from `memory_retrieve` / MCP responses by default
(`vault.nkv` remains the single source of truth; corrupt or missing sidecars rebuild cleanly).

## Encrypted Op-Log Sync (`v2`) & Shared Brains (ADR 0103)

- **Scope-isolated per-op encryption:** Every `v2` op envelope binds `{ v, envelope_kind, target_id, scope_id, epoch, op_id, device_id, device_seq, hlc, prev_op_hash }` in AEAD AAD under XChaCha20-Poly1305. Tampering or cross-target replay fails authentication.
- **Shared Brain root of trust & forward key separation:** Collaborators pin `owner_signing_pk` via out-of-band SAS verification at X25519/Ed25519 pairing. `brain_control` roster and epoch transitions require valid `owner_signing_sig` and causal `prev_control_hash` linkage. Revocation generates a fresh random `scope_key[epoch + 1]`, wraps it only for remaining active members, and leaves prior decrypted history un-recallable (standard cryptographic revocation semantics).
- **Zero personal vault bleed:** Shared Brain snapshots serialize only `brain_snapshot_v1` rows for the brain's bound local scope, never personal scopes or `vault_meta`.
- **Server metadata:** Like v1 sync and Connector, the sync server never holds decryption keys, but observes opaque 64-hex `target_id` / `scope_id`, `epoch`, sequence numbers, op sizes, member `token_hash` values, and owner billing association.

