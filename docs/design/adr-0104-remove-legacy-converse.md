> Full design and audit record for [ADR 0104](../../SPEC/decisions/0104-remove-legacy-converse.md). The ADR holds the decision summary.

# ADR 0104: Remove legacy Converse, deduplicate shared domain rules, modularize monoliths, and close open risks

- **Date:** 2026-12-01
- **Status:** Proposed — awaiting adversarial review and Jay's acceptance
- **Scope:** Design and audit only (no code modified in this proposal)

---

## 1. Exact Legacy Converse Removal Map

### 1.1 Archival release tag (pre-removal)
Before deleting any Converse code, create an annotated tag on `main` at the last release containing Converse (`v0.32.0` series):
- Tag name: **`v0.32-legacy-converse`**
- Purpose: preserves a buildable source checkout for anyone who still wants `northkeep converse`, MCP client tool orchestration, or iPhone Converse after removal.

### 1.2 Preserve and relocate BEFORE deleting `packages/converse`
Audit of every `@northkeep/converse` import shows two non-Converse Mac/CLI features still depend on modules inside `packages/converse/src/`:
1. **Mac Cloud Memory Review** (`apps/web/src/api.ts:2029-2100`, `:2360-2685`): imports `createReviewApiGenerator`, `ReviewApiRefusal`, `REVIEW_MODEL_FLOOR_MESSAGE`, `claudeModelRefusedForReview`, `ReviewPrepareSummary`, `listReviewApiEndpoints`, `reviewSelectionFingerprint` from `packages/converse/src/reviewApi.ts`.
2. **Mac `Settings → Models` & CLI `northkeep models` / `northkeep providers`** (`apps/web/src/api.ts:1738-1890`; `packages/cli/src/modelsCmd.ts`; `packages/cli/src/index.ts:650-738`): imports endpoint config & Keychain storage (`settings.ts`), `classifyEndpoint` & `ModelProvider` (`provider.ts`), `createOpenAICompatibleProvider` / `normalizeBaseUrl` (`openai.ts`), `createAnthropicProvider` (`anthropic.ts`), `KNOWN_PROVIDERS` (`provider-catalog.ts`), `lookupModel` / `costLabel` (`catalog.ts`), and `detectHardware` / `recommendLocalModel` (`hardware.ts`).

**Relocation plan (Phase 1, before removing `packages/converse`):**
- Create a small workspace package `@northkeep/models` (or `@northkeep/providers`) containing:
  - `provider.ts` (endpoint classification `classifyEndpoint`, `ModelProvider`, `ChatMessage`/`ChatOptions` trimmed of tool-call fields once Converse is gone)
  - `openai.ts` and `anthropic.ts` (keep `@anthropic-ai/sdk` here for Cloud Memory Review structured outputs & `/api/models` discovery)
  - `settings.ts` (preserve `~/.northkeep/providers.json` path and macOS Keychain service `northkeep-provider-key` verbatim so existing users keep their endpoints and keys; replace the single `keychainAvailable` import from `@northkeep/mcp-server` with a small local darwin check or shared helper in `@northkeep/core` / `@northkeep/platform-node`)
  - `provider-catalog.ts`, `catalog.ts`, `hardware.ts`
  - `reviewApi.ts` (depends on `@northkeep/core`, `@northkeep/librarian`, `@northkeep/redact`, plus the local provider/settings modules). Note: do **not** place `reviewApi.ts` into `@northkeep/librarian`, because `@northkeep/redact/package.json` already depends on `@northkeep/librarian` — keeping `reviewApi.ts` in `@northkeep/models` (or `apps/web/src/`) avoids a workspace cycle.
- **Note on `apps/mobile` diagnostics (`model-eval.tsx`, `nltagger-ner.ts`, `local-eval.ts`):**
  - `apps/mobile/app/model-eval.tsx` (`Settings → Diagnostics → On-device model eval`) and `apps/mobile/src/lib/nltagger-ner.ts` / `local-eval.ts` depend on `@northkeep/redact/dist/eval.js` and `@northkeep/platform-mobile/dist/local-model/index.js`, **not** `@northkeep/converse`. Keep `nltagger-ner.ts` / `model-eval.tsx` if iOS NLTagger Tier-2 evaluation remains useful, or retire `model-eval.tsx` separately once mobile redaction is no longer surfaced.

### 1.3 Complete deletion map (Phase 2, after Phase 1 relocations pass CI)

| Area | Delete / Remove | Keep / Update |
|---|---|---|
| **Workspace package** | Delete entire `packages/converse/` (`turn.ts`, `task.ts`, `route.ts`, `jsonLeaves.ts`, `tools/*`, `tools/mcp/*`, `test/*`, `package.json`) after moving the 8 surviving modules above. | Relocated modules in `@northkeep/models`; `packages/redact`, `packages/librarian`, `packages/core` untouched. |
| **Web backend (`apps/web`)** | Delete `apps/web/src/converse.ts`. Remove `/api/converse` and `/api/converse/approve` in `apps/web/src/server.ts:91-104`. Remove `/api/converse/undo`, `/api/routing`, and all `/api/mcp/*` routes (`1368-1733`, `1905-1927`) plus `pendingConnects` map (`357`) in `apps/web/src/api.ts`. Remove `@northkeep/converse` from `apps/web/package.json` (replace with `@northkeep/models`). | Keep `/api/providers*`, `/api/provider-catalog`, `/api/models`, `/api/local/status`, `/api/local/pull`, and `/api/review/*`. Note: `/api/redact` and `/api/restore` (`api.ts:860-877`) are only called by the already-hidden `#redactPane` inside `#view-converse`; delete them too unless standalone web Redact is restored. |
| **Web UI (`apps/web/static/index.html`)** | Delete `<section id="view-converse">` (`992-1141`, including `#conversePane` and unreachable `#redactPane`), `<section id="view-mcp">` (`1310-1358`) and its `Settings → Tools` nav button (`981`), the hidden auto-routing block inside `#managePanel` (`1056-1094`), and Converse chat/tool/routing JS (`4943`, `5927-6095`, `6135-6195`, `6470-7030`, `1883-2237`, `setConvMode` `2362-2371`). Update `apps/web/test/curation-ui.test.ts:13-14`, delete `apps/web/test/mcp-trust-button.test.ts`. | **Keep** `#managePanel` (`#epList`, `#cwOpen` wizard, `#localCard` Ollama setup, "Add any endpoint by hand"), `#view-models` (`1260`), `COST_LABEL`/`costSuffix`, `loadProviders`, `renderEpList`, `connectWizard`, and `loadLocalStatus`/`startLocalPull` — all moved into `Settings → Models` (`index.html:2358-2359`, tested by `navigation-ui.test.ts:396`). **Keep** `md-render-start..end` (`5750-5902`, tested by `markdown.test.ts`) if used by Projects/Review, or relocate it into `apps/web/test/`. |
| **CLI (`packages/cli`)** | Delete `packages/cli/src/converseCmd.ts`, `converseInterrupt.ts`, `routingCmd.ts`, `mcpCmd.ts`, `toolsCmd.ts`. Delete `packages/cli/test/converseInterrupt.test.ts`. Remove `converse`, `mcp`, `tools`, `routing` command registrations from `packages/cli/src/index.ts`. Remove `@northkeep/converse` from `packages/cli/package.json` (use `@northkeep/models`). | Update `packages/cli/src/launcher.ts`: remove `converse` from command list (`107`) and stop running `['converse']` on bare `Enter` (`158`, fixes uncompleted ADR 0066 D2). Update `packages/cli/src/connectCmd.ts:23,99` to remove `"northkeep converse"` hint. Update `providers` command description (`index.ts:653-654,733`) from `"northkeep converse"` to cloud memory review / models. Update `packages/cli/test/tier-flags.test.ts` and `user-facing-emdash.test.ts`. **Keep** `modelsCmd.ts` (`northkeep models list|add|install`) and `northkeep redact`. |
| **Mobile (`apps/mobile`)** | Delete screens `app/converse.tsx`, `app/converse-audit.tsx`, `app/providers.tsx`, `app/provider-form.tsx`. Remove their `<Stack.Screen>` entries in `app/_layout.tsx:128-134` and the `Converse (legacy)` section in `app/settings.tsx:183-188`. Delete libs `src/lib/converse-run.ts`, `mobile-providers.ts`, `local-provider.ts`, `endpoint-gate.ts`, `provider-presets.ts`, `provider-form-sections.ts`, `providers-store.ts`, `provider-ids.ts`, `route-mobile.ts`, `redaction-tier.ts`, `local-model.ts`. Delete tests `test/endpoint-gate.test.ts`, `test/provider-form-sections.test.ts`, `test/redaction-tier.test.ts`, `test/route-mobile.test.ts`, `test/ner-degrade.test.ts`. Remove `@northkeep/converse` from `apps/mobile/package.json`. Drop `shims/mcp-server.js`, `shims/node-net.js`, `shims/node-child_process.js` from `apps/mobile/metro.config.js` and `test/phone-bundle-load.test.ts`. Remove `NSAllowsLocalNetworking` / `NSLocalNetworkUsageDescription` from `apps/mobile/app.config.ts:72-78` (only needed for LAN Ollama chat). Remove `@react-native-ai/apple` & `ai` if `model-eval.tsx` is also retired. | **Keep** `expo-document-picker` (used by `src/lib/import-vault.ts`). **Keep** `app/projects.tsx`, `app/review.tsx`, `app/memories.tsx`, `app/sharing/*`, `app/sync-setup.tsx`, `app/device-link.tsx`, `app/backup-secret.tsx`. Decide separately whether to keep `app/model-eval.tsx` + `src/lib/nltagger-ner.ts` + `packages/platform-mobile/src/local-model/` as an internal Tier-2 diagnostic or retire them too. |
| **Tests & Scripts** | Delete `e2e/m6.test.ts`, `e2e/m7a.test.ts`, `e2e/m7b.test.ts`, `e2e/m10a.test.ts`, `e2e/m10b.test.ts`, `e2e/m10c.test.ts`, `e2e/m10d.test.ts`, `e2e/m10e.test.ts`, `e2e/m11.test.ts`. Delete or rewrite `scripts/adr-0060-mcp.mjs` (or migrate any non-Converse review checks). | Update `scripts/milestones-k1-acceptance.sh` (`26`) and `scripts/milestones-k1-mcp.mjs` (`11,33-38`) to test the direct `vault.remember({ type: 'working', scope: 'project:...' })` guard without referencing Converse. Keep `e2e/m3.test.ts` (redaction), `e2e/curation.test.ts`, `e2e/projects.test.ts`, `e2e/milestones*.test.ts`. |
| **Docs & Site** | Delete Converse-only sections from `KNOWN-LIMITS.md`: `M10b/M10c` (`590-703`), `Mobile chat routing` (`704-725`), `The privacy ceiling` (`726-739`), `M11` (`740-895`), `M10d` (`896-928`), `M6 (Converse)` (`929-968`). Remove `Legacy: Converse` from `README.md:28-29,236-292,304-305`. Update `site/index.html`, `site/start.html`, `site/roadmap.html`, `site/privacy.html` (and `legal/PRIVACY.md`) to state Converse was retired at `v0.32-legacy-converse`. | Keep `KNOWN-LIMITS.md` `M3 (redaction)` (`1003+`), updated to reflect that redaction now serves `northkeep redact`, Mac cloud memory review, and MCP return masking (removing Converse distillation / tool-argument references). |

### 1.4 App Store Privacy Label Reconciliation (resolving ADR 0026)
- `SPEC/decisions/0026-mobile-appstore-distribution.md` D5 states the iOS App Store privacy label is `"Data Not Collected"` and asserts `"BYOK keys and the vault never leave the device except the vault ciphertext to the user's own sync account"`.
- `docs/appstore-privacy-label.md:54-88` and `legal/PRIVACY.md` (updated under ADR 0083) establish that `"Data Not Collected"` is **false**:
  - **User Content: Other User Content** — Collected: **Yes**, Linked: **Yes**, Tracking: No, Purpose: App Functionality (client-side-encrypted sync blob + Cloud Connect shared scopes stored and transiently decryptable per request).
  - **Identifiers: User ID** — Collected: **Yes**, Linked: **Yes**, Tracking: No, Purpose: App Functionality (`sync_blobs.token_hash` and `connector_accounts.account_hash`).
  - **Usage Data: Product Interaction** — Collected: **Yes** (recommended in `docs/appstore-privacy-label.md:83,133-145`), Linked: **Yes**, Tracking: No, Purpose: App Functionality (`connector_audit` logs each phone push, unshare, and download confirmation).
- Removing mobile Converse (ADR 0104) **eliminates** the BYOK Cloud Converse path, Apple Intelligence chat, and the user-generated AI chat age-rating disclosure in ADR 0026 D5, making the mobile app's data flows strictly: (1) encrypted vault sync, (2) opt-in Cloud Connect, and (3) user-sent `mailto:` support email.
- **Action required:** Jay checks the live App Store Connect nutrition label against `docs/appstore-privacy-label.md`, amends ADR 0026 D5 (removing `"Data Not Collected"` and the user-generated AI chat disclosure once the Converse-free mobile build ships), and updates `docs/appstore-privacy-label.md:45-49` + `legal/PRIVACY.md` / `site/privacy.html` to drop Chat/Converse prose in the release PR.

---

## 2. Safe Shared-Domain Deduplication Plan (`@northkeep/domain`)

### 2.1 Current duplication & Vercel constraint
Both `apps/connector-server/vercel.json` and `apps/sync-server/vercel.json` pin:
```json
{
  "$schema": "https://openapi.vercel.sh/vercel.json",
  "buildCommand": "true",
  "regions": ["iad1"]
}
```
`apps/connector-server/package.json` lists **zero** `@northkeep/*` packages in `"dependencies"` (`@northkeep/core`, `@northkeep/platform-node`, and `@northkeep/sync` appear only in `"devDependencies"` for tests). Vercel resolves `"main": "src/index.ts"` directly without running `pnpm -r build` across the workspace, so `apps/connector-server/src/` cannot import `@northkeep/core` at runtime.

Today, that constraint forces manual copies across `packages/core/src/`, `packages/mcp-server/src/`, `apps/connector-server/src/`, and `apps/sync-server/src/`:
- **Byte-identical copies:** `project-doc.ts`, `project-milestones.ts` (checked by `m14-projects.test.ts:31-36` and `adr0065-milestones.test.ts`).
- **Partial/adapted copies:**
  - `packages/core/src/search-rules.ts` <-> `apps/connector-server/src/search-rules.ts` (stopwords, word matching, `CONFIRMED_BOOST`, `isProjectPaperwork`, checked by `adr0084-found-first.test.ts:59-81`).
  - `packages/core/src/tidy.ts` <-> `apps/connector-server/src/tidy.ts` (constants, shapes, validation, checked by `adr0093-tidies-itself.test.ts`).
  - `packages/core/src/answer-rules.ts` <-> `apps/connector-server/src/answers.ts` (constants, note formatting, `pairKey`, `pickOf`, marker stripping, checked by `adr0092-copies-match-core.test.ts`).
  - `packages/core/src/text-safe.ts` <-> `apps/connector-server/src/text-safe.ts` (`flatLine`, `tameOneLine`, checked by `adr0092-copies-match-core.test.ts:69-71` and `adr0085-saved-right.test.ts`).
  - `packages/core/src/project-working-memory.ts` + `project-board.ts` + `packages/mcp-server/src/server.ts` (`STATUS_TEXT_RULES`, `projectStatusTooLongMessage`, `isProjectDone`) <-> `apps/connector-server/src/project-text.ts`.
  - `packages/mcp-server/src/project-recipe.ts` (`FOUND_FIRST_INSTRUCTION`, `MILESTONE_INSTRUCTION`) <-> `apps/connector-server/src/mcp.ts:213-231` (checked by `adr0084-found-first.test.ts:53-57`).
  - `apps/connector-server/src/ip-key.ts` <-> `apps/sync-server/src/ip-key.ts`.

### 2.2 Options evaluated

| Option | How it works | Pros | Cons / Risks |
|---|---|---|---|
| **Option A (Recommended): Single-source `packages/domain` + deterministic sync script + CI drift gate** | Extract pure, zero-Node/zero-DB domain rules into `packages/domain` (injecting crypto hashes like `blake2bHex` as parameters). `@northkeep/core` and `@northkeep/mcp-server` import `@northkeep/domain` normally. A script `scripts/sync-shared-domain.mjs` writes deterministic, `DO NOT EDIT`-headed copies into `apps/connector-server/src/generated/` (and `apps/sync-server/src/generated/`). Extend `scripts/check-drift.mjs` (and `adr0092-copies-match-core.test.ts` + sibling tests) to run `--check` in CI so any un-synced edit fails immediately. | Zero changes to `vercel.json` (`buildCommand: "true"` preserved); zero runtime workspace dependencies on Vercel; eliminates human copy-paste errors while keeping tests fast and identical. | Generated files remain committed under `apps/connector-server/src/generated/` (must run sync script when editing `packages/domain`). |
| **Option B: Bundle `@northkeep/domain` into `apps/connector-server` at deploy time** | Update `apps/connector-server/vercel.json` to run a workspace build + `esbuild` bundle (with `@neondatabase/serverless`, `libsodium-wrappers`, `express`, `@modelcontextprotocol/sdk`, `zod` marked external) and point Vercel at the bundled output. | No generated files checked into `apps/connector-server/src/`. | Modifies `vercel.json` (`buildCommand: "true"`), requires Vercel monorepo Root Directory / `installCommand` alignment and live Vercel deploy verification (`hosted-probe.yml`), and risks breaking Vercel's auto-detected `src/index.ts` Node preset. |

**Recommendation:** Adopt **Option A** immediately. It preserves Vercel's exact deployment model (`"buildCommand": "true"`, zero workspace runtime deps) while giving engineers a single source of truth in `packages/domain` and an automated CI drift check. Revisit Option B only if `apps/connector-server` adopts a full Vercel monorepo build pipeline later.

---

## 3. Monolith Modularization Plan

All four files below can be split safely behind their existing public interfaces with zero protocol, schema, or CSP changes. (Execute **after** Converse removal so Converse lines are deleted once rather than moved.)

### 3.1 `apps/web/static/index.html` (currently 8,271 lines)
- **Constraints:** `apps/web/src/server.ts:68-71` serves a single `index.html` with strict CSP (`script-src 'unsafe-inline'; style-src 'unsafe-inline'`, no external asset routes). `apps/web/test/markdown.test.ts` extracts `// --- md-render-start .. md-render-end` verbatim (`5750-5902`), and `curation-ui.test.ts`, `navigation-ui.test.ts`, and `projects-ui.test.ts` read `static/index.html`.
- **Safe split boundary:** Keep runtime single-file delivery & CSP untouched by splitting authoring files under `apps/web/src/ui/` and assembling `apps/web/static/index.html` via `scripts/build-web-ui.mjs` (checked in + verified by `check-drift.mjs --check`, and copied to `dist/static/index.html` by `apps/web` build):
  - `styles/base.css`, `styles/projects.css`, `styles/curation.css` (lines `1-949`)
  - `views/*.html` (one partial per view/overlay: `nav`, `memories`, `projects`, `curation`, `models`, `import`, `activity`, `sync`, `connect`, `sharing`, `keepwatch`, `about`, `overlays`)
  - `scripts/core.js` (token, `api()`, nav, status/unlock, first-run setup `1816-2934`)
  - `scripts/memories.js` (`2935-2978`, `4298-4716`), `scripts/projects.js` (`2979-4297`), `scripts/curation-review.js` (`4955-5749`), `scripts/markdown.js` (`5750-5902`, preserving `md-render-start/end` markers), `scripts/models.js` (`5904-6469`), `scripts/sync-sharing.js` (`7031+`), `scripts/connect-setup.js`.

### 3.2 `packages/core/src/vault.ts` (currently 3,878 lines)
- **Constraints:** `Vault` public class surface (`packages/core/src/index.ts:30-56`), `migrate()` sequential step order (`CLAUDE.md:139-140`), and SQLite transaction/hash-chain invariants must stay identical.
- **Safe split boundary:** Keep `Vault` as a thin facade in `vault.ts` delegating to internal `vault-*.ts` modules (passing `db`, `platform`, and transaction/hash helpers):
  - `vault-schema.ts`: DDL + `migrate()` (`0.1 -> 0.5`)
  - `vault-answers.ts`: ADR 0092 question/answer methods (`hasQuestions`, `questionRecords`, `resolveAnswer`, `takeInCloudAnswers`, `undoAnswer`, `waitingQuestions`, `removeMark`, lines `976-1400`, `1947-2161`)
  - `vault-tidy.ts`: ADR 0093 tidy methods (`tidyScan`, `tidyChanges`, `applyTidy`, `undoTidy`, `takeInCloudTidies`, `forgetReach`, lines `1401-1946`)
  - `vault-projects.ts`: project writes/compaction/checkpoint (`updateProject`, `replaceProjectContent`, `restoreProjectRevision`, `importProject`, `deleteProject`, `compactProjectHistory`, `checkpointProject`, lines `2183-2617`)
  - `vault-consolidation.ts`: `consolidateMemories`, `restoreConsolidation`, `consolidationHistory` (`2618-3192`)
  - `vault-retrieve.ts`: `retrieve()`, BM25 + vector scoring, `cosineSimilarity` (`3219-3359`, `3829-3853`)
  - `vault-export.ts`: `verifyChain()`, `export()`, `computeEntryHash()` (`3516-3594`, `3638-3684`)

### 3.3 `apps/web/src/api.ts` (currently 2,902 lines)
- **Constraints:** `apps/web/src/api.ts` already delegates cleanly to `curationApi.ts`, `tidyApi.ts`, `projectsApi.ts`, `local-search.ts`, and `keep-watch.ts`.
- **Safe split boundary:** Extract the remaining inline `dispatch()` blocks into domain handlers under `apps/web/src/routes/` (preserving `handleApi()` error/lock mapping and `backupConfirmed` exports):
  - `routes/authApi.ts`: `/api/status`, `/api/setup/*`, `/api/unlock`, `/api/lock`, `/api/check-update`, `/api/open`, `/api/paste-prompt`, `/api/extract` (`473-702`)
  - `routes/memoriesApi.ts`: `/api/memories*`, `/api/scopes`, `/api/forget`, `/api/log`, `/api/audit.csv`, `/api/export` (`703-886`)
  - `routes/syncApi.ts`: `/api/sync/*` including billing (`887-1024`)
  - `routes/shareApi.ts`: `/api/share/*` (`1025-1367`, `2753-2860`)
  - `routes/modelsApi.ts`: `/api/providers*`, `/api/provider-catalog`, `/api/models`, `/api/local/status`, `/api/local/pull*` (`1735-1904`)
  - `routes/connectApi.ts`: `/api/connect*`, `/api/contract*` (`1929-2028`)
  - `routes/reviewApi.ts`: `/api/review/*` (`2029-2147`, `2334-2694`)
  - `routes/importApi.ts`: `/api/import/*` (`2148-2333`)

### 3.4 `KNOWN-LIMITS.md` (currently 1,843 lines / 154 KB)
- **Phase 1 (with ADR 0104 Converse removal):** Delete all 6 Converse-only sections (`590-968`: `M10b/M10c`, `Mobile chat routing`, `The privacy ceiling`, `M11`, `M10d`, `M6`), shrinking the file by ~380 lines immediately.
- **Phase 2 (index + topic files):** Convert `KNOWN-LIMITS.md` into a concise ~150–250 line top-level summary + index linking to topic files in `docs/limits/`:
  - `docs/limits/vault-and-lock.md` (`ADR 0097`, `M0`, `Permanent`)
  - `docs/limits/sync-and-cloud-connect.md` (`M5`, `M5b`, `ADR 0044`, `ADR 0071`, `ADR 0019/0020`, `ADR 0099`)
  - `docs/limits/projects.md` (`M13`, `M14`, `ADR 0045`, `ADR 0052`, `ADR 0053`, `ADR 0054`, `ADR 0065`, `ADR 0072/0079`)
  - `docs/limits/redaction-and-review.md` (`M3`, `ADR 0084`, `ADR 0085`, `ADR 0092`, `ADR 0093`, `Guided consolidation`, `Memory review pass`)
  - `docs/limits/desktop-and-mobile.md` (`GUI`, `M7d`, `Keep Watch`, `Phone Review tab`, `M1`, `M2`, `M8`, `M16`, `M9`, `Site waitlist`)
- `scripts/check-drift.mjs` automatically validates every link from `KNOWN-LIMITS.md` to `docs/limits/*.md` (since `docs/limits/` is not in `DEFAULT_LINK_EXCLUDES`).

---

## 4. Code-Verified `docs/OPEN-RISKS.md` Audit Table

Every open risk currently listed in `docs/OPEN-RISKS.md` was checked against the codebase and ADR records on `adr/0104-remove-legacy-converse`:

| `OPEN-RISKS.md` Item | Code & ADR Verification | Current Verdict | Exact Remediation to Close Risk |
|---|---|---|---|
| **ADR 0026: App Store privacy label** | `SPEC/decisions/0026-mobile-appstore-distribution.md:13,27` still claims `"Data Not Collected"` and omits Cloud Connect / Cloud Converse. `docs/appstore-privacy-label.md:54-88` explicitly rejects `"Data Not Collected"` and lists `Other User Content` (Yes/Yes), `User ID` (Yes/Yes), and `Product Interaction` (Yes recommended). `legal/PRIVACY.md` (ADR 0083) accurately discloses sync, Cloud Connect, Stripe, support mail, and Chat. | **Confirmed false claim in ADR 0026 D5** | (1) Jay verifies/updates the live App Store Connect label to match `docs/appstore-privacy-label.md`. (2) Amend ADR 0026 D5 to drop `"Data Not Collected"` and cite `docs/appstore-privacy-label.md` + `legal/PRIVACY.md` (and drop Chat/user-generated AI age rating once ADR 0104 ships on iPhone). |
| **ADR 0023: Mobile crypto providers** | `SPEC/decisions/0023-mobile-crypto-providers.md:3,19` header says `Accepted (shipped in the iOS app)` while the body says status `"stays Proposed"` until an invariant #3 adversarial review passes and on-device spike matches Node byte-for-byte on Jay's iPhone. `packages/platform-mobile/test/byte-exact.test.ts` proves Node parity, and `docs/evidence/` contains no mobile crypto sign-off (`Reviews/mobile-build-29` exists outside git). | **Confirmed open contradiction** | Run or record the invariant #3 mobile key-handling review + on-device byte-exact/recovery verification in `docs/evidence/`, update ADR 0023 status/review line, and remove `"stays Proposed"`. |
| **ADR 0024: Mobile device linking** | `SPEC/decisions/0024-mobile-device-linking.md:3,9,17,24` says `Accepted (shipped in the iOS app)` while the body says the invariant #3 review had NOT run and the desktop QR renderer (`northkeep://link/v1?ds=`) was NOT built. `git grep "northkeep://link"` confirms only `apps/mobile/` (`device-link.tsx`, `link-url.ts`) and `packages/platform-mobile/` implement it today; no desktop QR generator exists in `apps/web/`. | **Confirmed open contradiction** | Record invariant #3 review of the mobile receiver + manual-paste flow (and either build + review the desktop QR renderer or explicitly narrow ADR 0024 to mobile receiver + manual paste in an amendment), then update ADR 0024 status/review line. |
| **ADR 0025: Mobile on-device models** | `SPEC/decisions/0025-mobile-on-device-models.md:3,18` says `Accepted (shipped in the iOS app)` while saying Tier-2-on-phone is not authorized until the leak-corpus eval runs on a real device. Code also moved past the record: `apps/mobile/src/lib/nltagger-ner.ts:6-14` retired Apple FM NER in favor of iOS `NLTagger` on 2026-07-21, and `packages/platform-mobile/src/local-model/per-kind-ner.ts` implements per-kind NER adapters. | **Confirmed open contradiction + stale code description** | **Resolved by ADR 0104** if mobile Converse + on-device chat are removed (mark ADR 0025 superseded by ADR 0104; decide separately whether `app/model-eval.tsx` + `NLTagger` stay as an internal diagnostic or are deleted). If `model-eval.tsx` stays, run it on Jay's iPhone and log the `NLTagger` eval result in `docs/evidence/`. |
| **ADR 0020: Connector encryption at rest** | `SPEC/decisions/0020-connector-encryption-at-rest.md:3` says review completed yet notes no code-level verdict is recorded; `docs/design/adr-0020-connector-encryption-at-rest.md:256-258` ends with `"the code-level review gates the merge"`. Subsequent `apps/connector-server/test/crypto-review.test.ts`, `c3-property.test.ts`, `security-review-2026-10.test.ts`, and ADR 0061 reviewed/verified the connector, but ADR 0020's header/design closing line were never updated. | **Confirmed unrecorded verdict** | Record the code-level review verdict (via a targeted re-verification of `apps/connector-server/src/crypto.ts` and `neon-storage.ts`, citing `crypto-review.test.ts` and `c3-property.test.ts`) in ADR 0020 and `docs/design/adr-0020-connector-encryption-at-rest.md`. |
| **ADR 0019: Hosted connector** | `SPEC/decisions/0019-hosted-connector.md:3` states `"Full-surface adversarial review required before the C5 beta; the record does not show it run"`. ADR 0061 later ran design/code reviews on connector fixes (`docs/design/adr-0061-connector-pre-release-fixes.md`), and `apps/connector-server/test/security-review-2026-10.test.ts` exists, but ADR 0019 still records no full-surface verdict. | **Confirmed unrecorded verdict** | Run/consolidate a full-surface adversarial review against current `apps/connector-server/src/` (or cite the verified ADR 0020 + 0061 + `security-review-2026-10` coverage plus any gap check) and update ADR 0019's review line. |
| **ADR 0049: Search warmer auto-starts Ollama** | `apps/web/src/search-warm.ts:48-55` (wired via `apps/web/src/api.ts:207-232`) calls `POST /api/local/search/start` when `/api/status` sees an unlocked vault. `SPEC/decisions/0049-local-search-controls.md:15` (D7) marks this `"Open: the original forbade starting a service automatically; the record does not reconcile that with the warmer starting Ollama"`, even though `docs/design/adr-0049-local-search-controls.md:47-49` already states Jay's 2026-09-12 decision supersedes that sentence for the embedding model only. | **Confirmed ADR prose contradiction** (design record already reconciled; note parallel ADR 0102 `wave1-adr-search-lifecycle` also addresses local search lifecycle) | Reconcile `SPEC/decisions/0049-local-search-controls.md` D1 and D7 wording (explicitly narrowing D1's no-auto-start rule to exclude D7's warm-on-open embedding check, or referencing ADR 0102 once accepted) and drop the `"Open:"` tag. |
| **ADR 0053: `writeMirrorFile` mode `0644`** | Verified in `packages/mcp-server/src/fs-safe.ts:102,106`: `writeMirrorFile` opens temp files with `0o644` and calls `fs.fchmodSync(fd, 0o644)`. `SPEC/decisions/0053-git-export-and-import.md:18` also documents `"mode 0644"`. | **Confirmed active defect** (in progress in parallel Worker 1 branch `fix/phase0-mirror-perms-and-cli-version`) | Merge Worker 1's `0o644 -> 0o600` fix in `fs-safe.ts` (with regression test), update `SPEC/decisions/0053-git-export-and-import.md:18` and `KNOWN-LIMITS.md`, then drop from `OPEN-RISKS.md`. |
| **ADR 0039: Whole-vault sync race** | `SPEC/decisions/0039-projects-as-vault-memories.md:16` still holds: `"two machines editing before sync still lose one side (whole-vault last-writer-wins; KNOWN-LIMITS)"`. ADR 0063 guards cloud project writes only, not whole-vault sync. | **Confirmed still accurate** (addressed by parallel ADR 0103 `adr/0103-encrypted-oplog-sync`) | Keep documented until ADR 0103 (encrypted oplog sync) ships and supersedes whole-vault LWW; then update ADR 0039 Consequences and drop from `OPEN-RISKS.md`. |

Once the items above are resolved and their corresponding ADRs/evidence are updated, every open row in `docs/OPEN-RISKS.md` can be cleared in the same pull requests that close them.
