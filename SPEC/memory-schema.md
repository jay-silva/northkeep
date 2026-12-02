# NorthKeep Memory Schema — v0.3

*The open schema for portable, user-owned AI memory.*

*This specification is licensed CC-BY-4.0 so the standard can spread freely,
independent of the NorthKeep implementation (which is AGPL-3.0).*

---

## Design principles

1. **Text-canonical.** The durable form of every memory is human-readable
   structured text. Embeddings, indexes, and any other derived data are
   disposable caches — a vault must always be fully reconstructable from its
   text export, and an export must be readable by a human with no tooling.
2. **Provenance on everything.** Every entry records where it came from, when,
   and with what confidence, and participates in a tamper-evident hash chain.
3. **Scoped by default.** Every entry belongs to exactly one scope — the unit
   of selective disclosure and access control.
4. **Time-aware.** Facts change. Entries carry validity windows and are
   superseded, never silently overwritten.

## Memory types

Five types, adopted from the Portable Agent Memory pattern (arXiv:2605.11032):

| Type | Meaning | Example |
|---|---|---|
| `episodic` | Things that happened | "On 2026-06-12 Jay asked about STR financing in Newport" |
| `semantic` | Durable facts | "Jay prefers concise answers without filler" |
| `procedural` | How the user likes things done | "Draft emails in Jay's voice: short, direct, no bullets" |
| `working` | Current active context; ages out | "This week's focus is the M0 vault build" |
| `identity` | Stable profile | "Jay is a compliance professional and EMS lieutenant" |

## Entry fields

| Field | Type | Required | Description |
|---|---|---|---|
| `id` | string (UUID) | yes | Unique, stable identifier |
| `type` | enum (see above) | yes | One of the five memory types |
| `content` | string | yes | The memory itself, natural language |
| `scope` | string | yes | e.g. `personal`, `work`, `client:acme`. Default `personal` |
| `source` | string | yes | Origin: `cli`, `mcp:<client>`, `import:chatgpt`, conversation ref |
| `source_model` | string \| null | no | Model that produced/extracted the entry, if any |
| `confidence` | number 0.0–1.0 | yes | Extraction confidence; `1.0` for user-authored |
| `created_at` | ISO 8601 UTC | yes | When the entry was recorded |
| `valid_from` | ISO 8601 UTC \| null | no | Start of validity window (defaults to `created_at`) |
| `superseded_at` | ISO 8601 UTC \| null | no | When this entry stopped being current |
| `superseded_by` | string (id) \| null | no | Entry that replaced this one |
| `forgotten_at` | ISO 8601 UTC \| null | no | When this entry was forgotten (tombstone; see Deletion) |
| `prev_hash` | string (64 hex) | yes | Hash of the previous entry in the chain |
| `entry_hash` | string (64 hex) | yes | This entry's hash (see Hash chain) |
| `metadata` | object \| null | no | Open extension point (JSON object) |

**Deletion is real, and visible.** `forget` irrecoverably blanks the entry's
`content` and `metadata` and sets `forgotten_at`. One thing outlives the row's
metadata: when the memory came from Cloud Connect, its random row id there is
kept in the vault's settings (`forgotten_connector_ids`, newest 2,000, no text),
so a sync whose acknowledgement failed cannot add the memory again. The row itself — with its
original hashes — remains as a tombstone, so (a) the provenance chain stays
intact and verifiable, and (b) the deletion itself is auditable: "an entry in
this scope was forgotten on this date" without revealing what it said. Chain
verifiers MUST skip the content-hash check for entries with `forgotten_at`
set, while still checking their `prev_hash` linkage. User ownership beats
append-only purity: the content is gone; only the fact of deletion persists.

## Hash chain (tamper-evident provenance)

Each entry's `entry_hash` is the BLAKE2b-256 hex digest of the **canonical
JSON** of the entry with `entry_hash` itself omitted:

```
entry_hash = BLAKE2b-256( canonical_json({
  id, type, content, scope, source, source_model, confidence,
  created_at, valid_from, metadata, prev_hash
}) )
```

Only fields that are immutable after creation are hashed. Mutable
bookkeeping — `superseded_at`, `superseded_by`, `forgotten_at` — is
deliberately excluded: those fields legitimately change later, and hashing
them would break the chain on every supersede or forget.

- **Canonical JSON:** keys sorted lexicographically at every level, no
  insignificant whitespace, UTF-8, `null` for absent optional fields.
  Strings are normalized to Unicode NFC before hashing, so
  normalization-changing round-trips don't break the chain. Numbers are
  rendered in ECMAScript `JSON.stringify` form — shortest round-trip decimal,
  no trailing zeros, no exponent for values in ±2⁵³ (so `1.0` renders as `1`).
  Independent implementations MUST match both rules or their hashes will not
  interoperate.
- `prev_hash` of the first entry is 64 zeros (`"0".repeat(64)`).
- The vault stores the current chain head. Verifying the chain = replaying
  hashes over entries ordered by insertion and comparing to the head.
- Hashes live inside the encrypted vault and in exports; they are never
  exposed independently of the content they attest (a bare hash of
  low-entropy content would invite dictionary attacks).

## Scopes

A scope is a lowercase string tag: `personal`, `work`, or namespaced
`client:<name>`, `project:<name>`. v0.1 defines the field and its semantics;
enforcement (per-conversation scope grants) is specified in the security
model and lands at M4. An entry has exactly one scope.

### Project convention (non-normative, ADR 0039)

A project is an ordinary vault memory, not a new object and not a schema
change (vault version stays 0.3). By convention:

- One live `working` memory per `project:<slug>` scope, where `slug` is
  `[a-z0-9-]{1,40}`.
- The document is Markdown with five fixed headings: What & Why, Current
  Status, Next Actions, Decisions, Log. Extra headings are allowed and
  preserved. There is no stored INDEX memory; `project_list` is the index.
- Local MCP exposes `project_list`, `project_get`, and `project_update`
  (structured merge, 16 KiB cap, refuse rather than truncate). `memory_edit`
  can correct content or type but cannot change scope over MCP.

This subsection describes a convention implementations MAY follow. It does
not add fields or tables.

### Scope sharing state (v0.3, ADR 0038)

A vault MAY mark a scope **Shared** (with the implementation's connector
service). This mark is user state and lives inside the vault — a `scopes`
table keyed by scope name with a `shared` flag and an optional `shared_at`
timestamp — so it travels with the vault through sync and every device
answers "what is shared?" identically. The default is structural: no row (or
`shared = 0`) means private, and migration from earlier versions creates the
table empty. Marks are never derived from entries; an implementation MUST NOT
infer a share from anything but an explicit user action (or an import of an
export that recorded one).

## Embeddings (derived cache — normative)

Implementations MAY cache embeddings keyed by `(memory_id, embedding_model)`,
in memory only (ADR 0067). Embeddings:

- MUST NOT be written into the vault file. A vault written before ADR 0067
  may contain an `embeddings` table; a conforming implementation drops it on
  the next save and MUST NOT require it to be present or absent,
- MUST NOT appear in exports,
- MUST NOT be required to open, read, migrate, or rebuild a vault,
- MUST be rebuildable from `content` at any time (e.g. after switching
  embedding models).

## Export format

A vault export is a single JSON document:

```json
{
  "northkeep_export": {
    "schema_version": "0.5",
    "vault_id": "d3b0…",
    "exported_at": "2026-07-04T12:00:00.000Z",
    "chain_head": "9f2c…",
    "sync_generation": 0
  },
  "memories": [
    {
      "id": "0c9d3a4e-…",
      "type": "semantic",
      "content": "Jay prefers concise answers without filler.",
      "scope": "personal",
      "provenance": {
        "source": "cli",
        "source_model": null,
        "confidence": 1.0,
        "created_at": "2026-07-04T11:58:03.412Z",
        "prev_hash": "0000…",
        "entry_hash": "5b1e…"
      },
      "validity": {
        "valid_from": "2026-07-04T11:58:03.412Z",
        "superseded_at": null,
        "superseded_by": null,
        "forgotten_at": null
      },
      "metadata": null
    }
  ]
}
```

`memories` is ordered by insertion (chain order). Since 0.3 the document also
carries the sharing marks:

```json
  "shared_scopes": [
    { "scope": "work", "shared_at": "2026-07-28T12:00:00.000Z" }
  ]
```

Only shared scopes are listed; absence means private. An export written
before 0.3 has no `shared_scopes` key, and a reader MUST treat that as
"nothing shared" (fail closed), never as "unknown". Embeddings remain
excluded — they are cache; sharing marks are user state.

Since 0.5 it also carries `questions`: each answer an AI app reported
about two memories (ADR 0092), with its state and dates, as stored. An
export without the key has none.

It carries `tidy` once a cleanup was recorded (ADR 0093): the list kept in
the `tidy_changes` setting, newest last, as stored. Each has an id, kind
(`set_aside`, `keep_one`, `combine`), collection, the app, the words it
reported, a reason, state (`applied`, `refused`), the old and new memory
ids, and undo details. An export without the key has none.

The export is complete: a conforming implementation can rebuild an
equivalent vault from it, including chain verification and the shared set.

## Versioning

`schema_version` follows `MAJOR.MINOR`. Minor versions only add optional
fields. Anything that changes the meaning or requiredness of an existing
field is a major version and requires a migration note in this spec.

A 0.4 vault also stores `sync_generation` in `vault_meta` (decimal integer
string) and on the export document under `northkeep_export.sync_generation`.
Missing on a 0.3 vault or export means 0. A 0.3-only build cannot open a
0.4 vault.

A 0.5 vault adds the `questions` table, and `answers_day` and
`answers_accepted` in `vault_meta` (the count of answers accepted in chat on
that device's local day). `tidy_changes` and `tidy_day` (ADR 0093) are also
`vault_meta` values: optional, bounded JSON, no schema change. A phone build opens 0.4 and 0.5 but never makes
the 0.4 to 0.5 step itself. A 0.4-only build cannot open a 0.5 vault.

A 0.6 vault (ADR 0102) adds nullable temporal bookkeeping columns (`due_at`,
`expires_at`, `review_after`) on `memories` (mutable columns excluded from the
v0.2 hash rule), the `project_states` table (`status` in `active`, `waiting`,
`paused`, `done`, `archived`), the `entity_links` table (typed 1-hop links with
`entity_links.scope = memories.scope`), `vault_meta.mutation_counter` (monotonic
local counter rebuilt/seeded on import), and optional `project_states` /
`entity_links` / `validity.{due_at, expires_at, review_after}` fields in exports.
`index.nkx` is strictly local derived search cache (`NKX1`) and is never synced
or exported.

A 1.0 vault (ADR 0103) upgrades `verifyChain()` from a single linear sequence
to an acyclic causal hash DAG (`prev_hash` and `entry_hash` remain immutable at
creation, every `prev_hash` points to `GENESIS_HASH` or an existing `entry_hash`
with zero cycles, and `chain_heads` records DAG tips). It adds
`scopes.unshared_at` (soft unshare tombstone), `oplog_pending`, `oplog_applied`,
`oplog_heads`, `sync_lww_registers`, `scope_keys`, and `brain_identities`.

**Changelog**
- **1.0** (2026-12-02): major schema bump for acyclic causal hash DAG
  verification (`verifyChain()`, `validateRestoredSet()`, `chain_heads` export
  key), `scopes.unshared_at` unshare tombstone, and Schema 1.0 op-log / LWW /
  Shared Brain tables (`oplog_pending`, `oplog_applied`, `oplog_heads`,
  `sync_lww_registers`, `scope_keys`, `brain_identities`) (ADR 0103). Pre-1.0
  linear chains remain valid single-branch causal DAGs.
- **0.6** (2026-12-02): added `memories.{due_at, expires_at, review_after}`
  with partial index `idx_memories_temporal`, `project_states`, `entity_links`,
  and `vault_meta.mutation_counter` (ADR 0102), plus matching optional export
  keys (`project_states`, `entity_links`, `validity` temporal fields). Additive;
  the v0.2 hash rule is unchanged and `forgotten_at`/blanked rows clear temporal
  columns and delete associated `entity_links`. A pre-0.6 mobile build with
  `makeSchemaSteps === false` leaves 0.4/0.5 vaults untouched and skips 0.6 writes
  when `hasSchema06Support()` is false.
- **0.5** (2026-11-27): added the `questions` table (ADR 0092): kind
  (`pair`, `confirm`), the two memory ids, the reported answer and words,
  the app's name, the state (`waiting`, `applied`, `both`, `declined`,
  `undone`, `void`) and its dates; the two `vault_meta` keys; and the
  `questions` export key. Additive; the migration creates the table empty.
  The chat mark is entry `metadata` (`confirmed: {by: "chat", app, at,
  question}`). Entry fields and the hash rule are unchanged.
- **0.4** (2026-08-26): added `vault_meta.sync_generation` and the matching
  export field (ADR 0038 addendum). Additive; migration seeds 0. Entry
  fields and the hash rule are unchanged.
- **0.3** (2026-07-28): added the `scopes` table (per-scope sharing state,
  ADR 0038) and the `shared_scopes` export key. Additive; migration creates
  the table empty. Entry fields and the hash rule are unchanged.
- **0.2** (2026-07-04, pre-release): added `forgotten_at` tombstones;
  narrowed the hash input to immutable-at-creation fields (previously it
  included `superseded_at`/`superseded_by`, which would have broken the
  chain on any later supersede). Implementations migrate 0.1 vaults by
  adding the column and rehashing the chain. Made before any public release;
  the hash rule is now considered frozen.
- **0.1** (2026-07-04): initial schema.
