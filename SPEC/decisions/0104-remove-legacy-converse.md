# ADR 0104: Remove legacy Converse, keep model settings and cloud memory review

Status: Proposed (2026-12-01) — awaiting adversarial review and Jay's acceptance

## Context
ADR 0066 hid Converse from the README and Mac sidebar while keeping its code. The chat package, web routes, CLI commands, iPhone chat screens, and six Converse sections of `KNOWN-LIMITS.md` are still built, tested, and maintained. Meanwhile, non-Converse features—Mac cloud memory review and Settings → Models—still import provider settings, catalog metadata, hardware recommendations, and the review adapter from `@northkeep/converse`.

## Decision
- D1: Tag `main` at `v0.32-legacy-converse` before any deletion so anyone who wants the legacy chat can still check out or build that release.
- D2: Relocate the pieces non-Converse features still use (`reviewApi.ts`, provider endpoint storage and Keychain lookup, `classifyEndpoint`, OpenAI/Anthropic provider clients, `KNOWN_PROVIDERS`, model cost catalog, and hardware recommendation) out of `packages/converse` before deleting it.
- D3: Remove `@northkeep/converse`, `/api/converse*`, `/api/mcp/*`, `/api/routing`, the hidden `#view-converse` and `#view-mcp` UI, CLI `converse`/`mcp`/`tools`/`routing` commands (and the launcher's `Enter` -> `converse` default), iPhone Converse and provider screens/shims, Converse e2e tests, and Converse sections of `KNOWN-LIMITS.md`, `README.md`, and `site/`.
- D4: Reconcile `docs/OPEN-RISKS.md`: amend ADR 0026 D5 to drop its false "Data Not Collected" claim and align with `docs/appstore-privacy-label.md` and `legal/PRIVACY.md` (with Chat/Converse disclosures removed once the next iPhone build ships without Converse), and close or assign every remaining open risk as listed in the design record.
- D5: Deduplicate the domain rules copied between `packages/core` and `apps/connector-server` via a single-source package plus build-time sync and CI drift check, keeping `apps/connector-server/vercel.json` (`"buildCommand": "true"`) intact; modularize `apps/web/static/index.html`, `packages/core/src/vault.ts`, `apps/web/src/api.ts`, and `KNOWN-LIMITS.md` in follow-up refactors.

## Consequences
- Easier: one product story (Connect, Projects, Memory Review), smaller Mac/iPhone bundles, no Converse tool-harness surface to audit, and zeroed `docs/OPEN-RISKS.md`.
- Harder: terminal chat (`northkeep converse`), MCP client tools, web search/fetch, and iPhone chat are removed; users wanting them stay on `v0.32-legacy-converse`.
- Committed to: migrating `providers.json` and Keychain service `northkeep-provider-key` unchanged so existing cloud memory review setups keep working.

## Rejected
- Deleting provider config and `reviewApi.ts` with Converse: would break Mac cloud memory review and Settings → Models.
- Importing a workspace package directly in `apps/connector-server` on Vercel today: breaks its `"buildCommand": "true"` standalone deploy without reworking Vercel build settings.

## What leaves the machine
Less leaves the machine. Removing Converse eliminates mobile and CLI chat egress, web search/fetch, and third-party MCP client tool calls. Mac cloud memory review still sends tier-masked memories to the user's selected bounded endpoint under ADR 0060; iPhone still uses encrypted sync and opt-in Cloud Connect.

## Links
Design: docs/design/adr-0104-remove-legacy-converse.md · Extends: ADR 0066 · Relates to: ADRs 0026, 0060, 0083, 0092
