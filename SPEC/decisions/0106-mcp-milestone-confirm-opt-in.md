# ADR 0106: Opt-in MCP milestone confirmation

Status: Implemented 2026-12-08 (0.34.0) · Adversarial Review: CLEARED (verified against code)

## Context
Under ADR 0065 and ADR 0089, connected agents can report the current milestone passed as `(agent)` through `project_checkpoint` or `project_wrap`, while confirming `(you)` required clicking Confirm or Mark passed in the desktop app or running `northkeep projects pass` in a terminal. Jay wants connected local agents to be able to confirm milestones on his behalf via MCP when opted in.

## Decision
- D1 (`allow_mcp_milestone_confirm`): Add a boolean setting in `vault_meta` under key `allow_mcp_milestone_confirm` (`'1'` when enabled, off by default in every vault, no schema bump). Only the desktop app (`Connect -> Desktop -> Milestone approvals`) or an interactive CLI terminal command (`northkeep projects mcp-confirm on|off|status`, requiring TTY confirmation to turn on) changes this setting. No MCP tool can read or toggle it.
- D2 (`project_milestone_confirm`): Register `project_milestone_confirm` on the local MCP server accepting `project`, `milestone_id` (`M1`..`M999`), and `expected_revision`. It delegates to `Vault.confirmProjectMilestoneViaMcp(...)`, which enforces vault unlock, project scope grant, `allowMcpMilestoneConfirm() === true`, revision CAS, and `confirmPassInDocument` (existing plan, valid id, open current milestone or already `(agent)`-passed milestone only, never already `(you)`, never malformed). When allowed, it stamps `(you)` with today's UTC date, records the MCP host in project provenance metadata and `source`, appends an entry to `call-log.jsonl`, and bumps the mutation counter.
- D3 (Masking and scope boundaries): `project_milestone_confirm` is a project write guarded by the same `refuseProjectWriteUnderMasking` gate (`NORTHKEEP_REDACT_TIER >= 2` refuses it) and `grantedScopes()` check as `project_update` / `project_checkpoint`.
- D4 (Cloud Connect unchanged): `apps/connector-server` never exposes `project_milestone_confirm`. Down-sync from Cloud Connect continues to hold cloud-modified passes as conflicts under ADR 0065 D6.
- D5 (Code separation): `packages/mcp-server` continues never to import `@northkeep/core/project-milestones-owner` or pass `actor: 'owner'`. The opt-in gate lives inside `Vault`.

## What leaves the machine
Nothing new on confirm. The updated project document stays in the local vault unless that project scope is explicitly Shared under Cloud Connect or Vault Sync is enabled. Local call logs record tool name, project scope, milestone id, outcome, and caller-reported host name locally.

## Adversarial Review
Code-level check against the Review Gate (`CLAUDE.md`, who decides / permissions / claims):
1. Verified `Vault.confirmProjectMilestoneViaMcp` in `packages/core/src/vault.ts` fails closed when `allow_mcp_milestone_confirm` is missing or not `'1'` (`scope_denied`), checks `grantedScopes()` before reading the document, checks `expected_revision` CAS, and delegates validation to `confirmPassInDocument`.
2. Verified `packages/mcp-server/src/server.ts` never imports `project-milestones-owner`, never calls `setAllowMcpMilestoneConfirm`, never passes `actor: 'owner'`, calls `refuseProjectWriteUnderMasking()` before touching the vault, and masks `MilestoneError` / `ProjectHandoffError` payloads before returning.
3. Verified `apps/connector-server/src/` exposes no `project_milestone_confirm` tool or setting endpoint, and `northkeep projects mcp-confirm on` in `packages/cli/src/milestonesCmd.ts` requires `isTTY()` and typed `yes`.
Nothing broken found; all boundary checks pass under automated tests (`mcp-milestone-confirm.test.ts`, `milestones-tools.test.ts`, `mcp-milestone-confirm-ui.test.ts`).
