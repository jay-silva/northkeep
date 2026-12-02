# ADR 0104: Remove legacy Converse, keep model settings and cloud memory review

Status: Proposed (2026-12-01) — awaiting Jay's acceptance · Review: 2026-12-01 initial NOT CLEARED (3 kill shots, 4 wounds, fixed); recheck CLEARED WITH WOUNDS, final wounds folded into the design record

## Context
ADR 0066 hid Converse from the README and Mac sidebar while keeping its code. The chat package, web routes, CLI commands, iPhone chat screens, and Converse sections of `KNOWN-LIMITS.md` are still built and maintained. Meanwhile, Mac cloud memory review and Settings → Models still import provider settings, catalog metadata, hardware recommendations, and the review adapter from `@northkeep/converse`.

## Decision
- D1: Tag `main` at `v0.32-legacy-converse` before deletion so anyone wanting legacy chat can build that release.
- D2: Relocate non-Converse modules (`reviewApi.ts`, provider config and Keychain lookup, `classifyEndpoint`, OpenAI/Anthropic clients, `KNOWN_PROVIDERS`, cost catalog, hardware recommendation, dropping `TaskKind`) out of `packages/converse` before deleting it.
- D3: Remove `@northkeep/converse`, `/api/converse*`, `/api/mcp/*`, `/api/routing`, hidden `#view-converse` and `#view-mcp` UI, CLI `converse`/`mcp`/`tools`/`routing` (and the launcher's `Enter` -> `converse` default), iPhone Converse/provider screens (`mcp-server` and `node-net` shims only; keep `node-child_process`), Converse e2e tests, and Converse prose in `KNOWN-LIMITS.md` (preserving MCP semantic-search and Keychain limits), `README.md`, `legal/`, and `site/`.
- D4: Clean up orphaned Converse secrets and configs: wipe `nk.converse.*` on iPhone upgrade and in `wipeAllSecrets()`; provide a CLI cleanup command to remove `brave-search` from `northkeep-provider-key`, `northkeep-mcp-oauth` items, and `~/.northkeep/{mcp,tools,routing,permissions,budget}.json` without touching model endpoints, and tell users to revoke remote OAuth grants at providers.
- D5: Reconcile `docs/OPEN-RISKS.md`: amend ADR 0026 D5 to drop its false "Data Not Collected" claim and align with `docs/appstore-privacy-label.md` and `legal/PRIVACY.md` (coordinating `legal/TERMS.md` and `site/` removals under ADR 0083), and close or assign every remaining risk per the design record.
- D6: Deduplicate domain rules copied between `packages/core` and `apps/connector-server` via a zero-Node shared package (pure payload builders for sync-vs-async hashing) plus build-time sync and CI drift checks, keeping `apps/connector-server/vercel.json` (`"buildCommand": "true"`) intact; modularize `apps/web/static/index.html`, `packages/core/src/vault.ts`, `apps/web/src/api.ts`, and `KNOWN-LIMITS.md` later.

## Consequences
- Easier: one product story, smaller bundles, no orphaned Converse secrets, and zeroed `docs/OPEN-RISKS.md`.
- Harder: terminal chat, MCP client tools, web tools, and iPhone chat are removed; remote OAuth grants must be revoked at providers.
- Committed to: preserving `providers.json` and `northkeep-provider-key` model entries so cloud memory review keeps working.

## Rejected
- Deleting provider config and `reviewApi.ts`: breaks Mac cloud memory review and Settings → Models.
- Importing a workspace package directly in `apps/connector-server` on Vercel today: breaks its `"buildCommand": "true"` deploy.

## What leaves the machine
Less leaves the machine. Removing Converse ends mobile/CLI chat egress, web search/fetch, and third-party MCP client calls. Mac cloud memory review still sends tier-masked memories under ADR 0060; iPhone keeps encrypted sync and Cloud Connect.

## Links
Design: docs/design/adr-0104-remove-legacy-converse.md · Extends: ADR 0066 · Relates to: ADRs 0026, 0060, 0083, 0092
