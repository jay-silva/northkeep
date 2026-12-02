# ADR 0101: Living Pages: compiled person, place and topic pages with a connect-time index

Status: Proposed (2026-12-01) — awaiting adversarial review and Jay's acceptance

## Context
Search alone scored 84 of 100 on our 100-question bench: answers split across memories were missed, old notes beat newer facts, and reworded questions failed. Compiling facts into one page per person, organization, property and topic, plus sending page titles and confirmed facts about you when an AI app connects, reached 98 of 100 with zero incomplete answers and zero server-side search indexes.

## Decision
- D1: Keep two layers. Layer 1 stays the tamper-evident ledger of individual memories. Layer 2 compiles Living Pages (`me`, people, organizations, properties, topics) alongside project documents.
- D2: Local NorthKeep and Cloud Connect both expose `page_list`, `page_get`, `page_update` and `brain_brief`. Projects stay on the existing `project_*` tools.
- D3: At connect time, NorthKeep sends a capped index of granted or Shared page titles, project slugs and confirmed `me` facts so the AI app routes questions by meaning with zero server-side embeddings. Apps ignoring connect-time notes call `brain_brief`.
- D4: Compiled claims cite their Layer-1 memory ids. Disagreements stay marked as disputed until settled via `memory_resolve` or NorthKeep. Pages never invent facts or override user-confirmed memories.
- D5: Pages refresh via local Ollama on your Mac or via an AI app in chat. Updates require `expected_revision` to prevent silent overwrites, and prior versions stay in history to restore.
- D6: By default, pages live inside existing collections (`personal`, `work`, `client:<name>`) so sensitive names stay encrypted inside content rather than appearing as visible collection labels on Cloud Connect.
- D7: Forgetting a Layer-1 memory scrubs or flags claims citing it on live pages, and unsharing a collection removes its pages from Cloud Connect at once. Under Mac masking, page reads are masked and page writes are refused.

## Consequences
- Easier: AI apps find multi-part and reworded answers reliably across Mac and Cloud apps without server-side embeddings.
- Harder: compiled pages lag new memories until refreshed; old page snapshots remain in history until purged; large vaults hit index caps.
- Committed to: `brain-bench` at or above 98 of 100 with zero incomplete answers, title/brief sanitization, and `KNOWN-LIMITS.md` disclosures.

## Rejected
- Server-side embeddings on Cloud Connect: breaks Invariant 2 (no derived plaintext on our servers).
- Replacing Layer-1 memories with mutable pages: loses provenance, hash-chain auditability and undo.
- Dedicated Cloud Connect scopes per person or topic by default: leaks sensitive names in database metadata.

## What leaves the machine
To a connected AI app, inside its grant or Shared collections only: the capped index and `me` summary (masked under Mac redaction), plus pages it reads. To Cloud Connect, for Shared collections only: encrypted page rows, citations and revisions, with no plaintext content or search index.

## Links
Design: docs/design/adr-0101-living-pages.md · Extends: ADRs 0039, 0063, 0084, 0092, 0093
