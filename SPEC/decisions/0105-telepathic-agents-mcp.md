# ADR 0105: Telepathic Agents: one-call context, MCP resources, inbox capture, refresh proposals, and hooks

Status: Implemented (0.34.0 M1) · Adversarial Review: CLEARED (4 findings fixed)

## Context
Connected coding agents previously needed four or more tool round trips (`brain_brief`, `project_list`, `project_resume`, `memory_retrieve`, `page_list`) to orient in a workspace, lacked native MCP Resources or Prompts, had no zero-schema inbox capture tool, failed or stalled on manual `operation_id`/`vault_id` handoff ceremony, and could not propose Living Page updates when local Ollama was stopped.

## Decision
- D1 (`brain_context`): Add one read-only orient tool (`brain_context`) that matches a repo path or explicit project, packs matched project state, relevant Living Pages, top retrieved memories, and Gardener alerts inside a strict character budget wrapped in `<northkeep-data>`, passing through the same scope grants, Tier 1/2/3 return masking, and Tier 2+ opaque page handles as existing read tools.
- D2 (MCP Resources & Prompts): Register `northkeep://brain/brief`, `northkeep://projects/{slug}`, and `northkeep://pages/{key}` plus prompts (`morning-brief`, `bootstrap-repo`, `synthesize-topic`, `wrap-session`). Resource reads and listings reuse the vault-open, scope-grant, Tier 1/2/3 masking (including Tier 2 fail-closed and opaque page keys in `resources/list`), and audit call logging paths.
- D3 (`brain_capture` & handoff ergonomics): Add `brain_capture` writing to `inbox` with shared-scope size limits, dedup, and Tier 2+ write refusal. Make `operation_id` and `vault_id` optional on `project_checkpoint` and `project_wrap` (defaulting server-side while preserving `expected_revision` CAS and explicit mismatch refusal).
- D4 (Agent-as-Gardener proposals): Add `gardener_queue` and `page_propose_refresh`. Pending proposals store as `working` entries with `metadata.page_proposal` (no SQLite schema bump), excluded from normal search, brief facts, tidy, and page-head queries. `page_propose_refresh` enforces masking write refusal, citation validation, base-revision checks, and human-authority preservation; changes apply only when accepted by the owner.
- D5 (`northkeep orient` & `northkeep hooks`): Add `northkeep orient` and `northkeep hooks install/uninstall/status/run` for Claude Code, Codex, and Cursor using marker-delimited merge edits with backups. Hooks never prompt and print nothing whenever `NORTHKEEP_REDACT_TIER` is set or the vault is locked.

## What leaves the machine
To local MCP hosts inside granted scopes only: masked `brain_context`, `gardener_queue`, MCP resources, and static prompt guidance. Nothing leaves via sync except normal encrypted rows; refresh proposals stay local pending owner acceptance unless `personal`/target scope is explicitly Shared.

## Adversarial Review
Code-level check against Review Gate (leave machine, who decides, untrusted data, claims):
1. Fixed `gardener_queue.known_scopes` disclosing ungranted scopes when `NORTHKEEP_SCOPES` is set.
2. Fixed `runOrientHook` ignoring `NORTHKEEP_SCOPES` / `NORTHKEEP_ALLOW_INBOX` during background hook runs.
3. Fixed `||=` short-circuiting in `installHooks` / `uninstallHooks` that skipped adding/removing secondary hook events.
4. Added `isLivingPageProposal` guard to `Vault.rescope` alongside `forget`, `editMemory`, `replaceMemory`, `markReplaced`, `confirmMemory`, `addEntityLink`, `assertSettleable`, `searchCandidates`, `buildBrainBriefData`, `rankSharedEntries`, and `tidyRows`.
Verified: `brain_context` and all 3 MCP Resources pass through Tier 1/2/3 return masking (failing closed at Tier 2), Tier 2+ opaque handles hide entity slugs in `resources/list`, `brain_capture` and `page_propose_refresh` refuse masked writes, and `runOrientHook` stays silent whenever `NORTHKEEP_REDACT_TIER` is set or invalid.
