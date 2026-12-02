# ADR 0101: Living Pages: compiled person, place and topic pages with a runtime brief

Status: Implemented 2026-12-02 (Jay: "ADRs approved") · Review 1: NOT CLEARED (5 kill shots, 6 wounds, fixed in rev 2); recheck CLEARED

## Context
Search alone scored 84 of 100 on our 100-question bench: split answers were missed, old notes beat newer facts, and reworded questions failed. Compiling facts into one page per person, organization, property and topic, plus giving AI apps an index of pages and confirmed `me` facts, reached 98 of 100 with zero incomplete answers and zero server-side search indexes.

## Decision
- D1: Keep two layers. Layer 1 stays the tamper-evident ledger. Layer 2 compiles Living Pages (`me`, `person:<slug>`, `org:<slug>`, `property:<slug>`, `topic:<slug>`) as `working` entries inside existing collections (`personal`, `work`, `client:<name>`), never as separate Cloud Connect scopes. Projects stay on `project:*` and `project_*` tools.
- D2: Local NorthKeep and Cloud Connect add `brain_brief`, `page_list`, `page_get` and `page_update`.
- D3: Connect-time instructions stay static, synchronous and content-free (amending ADR 0084 D1 and `CONTRACT_TEXT`), telling apps to call `brain_brief` first. `brain_brief` returns the capped index and `me` summary inside untrusted-data markers, avoiding startup locks, per-call Cloud decryption and prompt injection.
- D4: All claims, including `Summary`, cite Layer-1 ids (`[m:<id>]`). Disagreements stay disputed until settled via `memory_resolve` or NorthKeep. Neither compilation nor Cloud `page_update` may drop user-confirmed facts or overwrite user-edited pages silently.
- D5: Pages cap at 16,384 characters on device and 64 KB on Cloud Connect, synced inside `nkc1:` rows via `?v=6` (hidden from older clients). Updates use per-page revision checks (`expected_revision` and opaque per-page Cloud tags) with ADR 0063 fast-forward sync, history and compaction.
- D6: Forgetting a Layer-1 memory walks its replacement chain and scrubs or flags citing live pages at once (hiding cited lines on Cloud Connect); unsharing removes pages immediately. Under Tier 2/3 masking, page keys become opaque session handles and `page_update` is refused.

## Consequences
- Easier: reliable multi-part and reworded answers without server-side embeddings or connect-time injection risk.
- Harder: adds one `brain_brief` call per cold session; pages can lag new memories; old snapshots stay in history unless purged; connector deploys before clients.
- Committed to: re-running `brain-bench` with static instructions plus `brain_brief` (98+ of 100, zero incomplete), all code guards on Living Pages, and `KNOWN-LIMITS.md` disclosures.

## Rejected
- User titles or `me` prose in connect-time instructions: causes injection, startup-lock and per-call decryption bugs (Review 1 KS-3/4/5).
- Dedicated Cloud scopes per entity: leaks names in metadata (W-5).
- Server-side embeddings: breaks Invariant 2.

## What leaves the machine
To an AI app, inside its grant or Shared collections only: static instructions, plus `brain_brief`, page lists and pages read (masked and handle-aliased under Mac redaction). To Cloud Connect, Shared collections only: encrypted page rows, metadata and opaque per-page tags, with no plaintext content or search index.

## Links
Design and review log: docs/design/adr-0101-living-pages.md · Extends: ADRs 0039, 0063, 0084, 0092, 0093
