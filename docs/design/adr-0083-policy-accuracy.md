# Design record for ADR 0083: policy accuracy

Each changed published claim, the wording it now has, and the code it rests on. Line numbers are in `legal/*.md`; `site/*.html` carries the same text.

## Terms

| Claim (after) | Source |
|---|---|
| "You subscribe on a checkout page hosted by Stripe. Before you pay, that page shows the monthly price and states that your subscription renews automatically each month at that price until you cancel, and that you can cancel at any time in the billing portal." (:40) | `apps/sync-server/src/billing.ts` `custom_text.submit.message`; `apps/sync-server/test/checkout-session.test.ts` |
| Contributions: "you confirm you have the right to do so. We may ask you to agree to separate terms before we accept a contribution." (:29) | No CONTRIBUTING, CLA or DCO file exists; git authors are the founder, Claude and dependabot |
| "the Privacy Policy describes them" (:86), was "lists all of it" | Privacy lists now read "such as" |
| "We remind you of this in the app" (:164), was "when you subscribe and in the app" | The subscribe card (`apps/web/static/index.html`) shows no backup reminder; onboarding backup prompts exist |
| "Not legal advice." removed (:3) | Drafting note that rendered on the public page |

## Privacy

| Claim (after) | Source |
|---|---|
| Update check "asks GitHub, where we publish releases, for the latest version" (:28) | `apps/web/src/api.ts` calls `api.github.com` on click |
| "If you self-host and point every NorthKeep app you use at your own servers, no account data reaches us. The iPhone app is set to our hosted servers until you change it." (:40) | `apps/mobile` sync setup pre-fills the hosted URL; vault session falls back to the hosted connector |
| Connector records include "a short fingerprint of the address of the sync server you use, version and sequence numbers, the identifiers of entries an app has forgotten that your device has not yet removed, and fingerprints of one-time codes used to check your subscription" (:188) | `apps/connector-server/src/neon-storage.ts` columns `vault_server` (16-hex sha256 prefix, `create-server.ts:148`), `vault_version`, `scope_seq`, `pending_forgets`, `entitlement_nonces` (stored as `nonce_hash`) |
| "Pointing every app at a connector you host yourself, or never sharing a scope…" (:214) | Same defaults as :40 |
| "Never turning tools on or connecting a server means none…" (:367), dropped "Self-hosting" | Self-hosting does not stop Brave or MCP traffic |
| Breach: "notify affected users without undue delay where applicable law requires it, and notify regulators where the law requires that" (:379) | GDPR Art. 33 (regulator, 72 hours) and Art. 34 (users, without undue delay) are separate duties |
| "In practice we hold very little, such as:" | The old list omitted the encrypted vault |

## Text updated 2026-11-30, against main d486a77

Not yet reviewed. Line numbers in the tables above are for the 2026-10-28 text; this table names sections instead.

| Claim (after) | Source |
|---|---|
| Effective date is "[publication day]" in all four files | Set on the day of publication |
| Privacy, Deletion, and Terms section 3: unshare deletes memories and waiting replacements, hides an answer an app reported and deletes it at the next Sync now, upload or app answer, or when everything is unshared; the record of pairs already answered stays until a Mac uploads. **True only once draft pull request 115 (ADR 0099) is live** | PR 115: `apps/connector-server/src/neon-storage.ts` `unshareScope` (CTE `reports`); `reports.ts` `sweepReports` and its callers in `create-server.ts` (push, `GET /client/pending` at v4 and above) and `mcp.ts` (`memory_resolve`); `packages/sync/src/connector-client.ts` (only the Mac sends `answers`; the phone's snapshot has no `answerStatesForPush`) |
| Privacy, Deletion: an app's forget hides the memory, and the user's yes deletes it | `apps/connector-server/src/mcp.ts` `memory_forget`; `create-server.ts` `POST /client/ack` (`forgets`, `keep_forgets`); ADR 0095 D3, D4 |
| Privacy, Connected apps can write: app name, replace, forget and answer reports, the quoted words and the right fact, three a day, answered pairs | `apps/connector-server/src/mcp.ts` `memory_resolve`; `answers.ts`; `crypto.ts` `RowPlain`; ADR 0092 D3, D5 |
| Privacy, What stays visible: replacement requests, answer record id, time and waiting flag, phone check | `neon-storage.ts` tables `pending_replaces` and `shared_answers`; ADR 0085; ADR 0095 D8 |
| Privacy, The short version: the iPhone check | `apps/mobile/src/lib/vault-session.tsx` (15 minutes on unlock); `apps/mobile/app/review.tsx` |
| Privacy, What we do not do: transcripts, and the quoted words of an answer | `answers.ts` `CloudAnswerPlain.said` |
| Terms section 3: heading "We do not mine your shared content" (was "scan"; the owner chose it 2026-11-30); decrypts to answer requests, including search order and the save check; "analyze" removed | `apps/connector-server/src/mcp.ts` (save check); `search-rules.ts`; ADR 0085 D3, D4 |

Other documents, changed 2026-11-30 because the code contradicted them:

| Document | Was | Source for the new wording |
|---|---|---|
| KNOWN-LIMITS, unshare; `site/docs.html` and `site/security.html`, stop sharing | Unshare removes "the rows"; the vault keeps its copy | `neon-storage.ts` `unshareScope` deletes `shared_entries` (undelivered app writes included) and `pending_replaces`, and neither `shared_answers` nor `pending_forgets`; `create-server.ts` `GET /client/pending` drops an answer about an unshared scope; `packages/sync/src/connector-push.ts` `manualConnectorPush` returns before uploading when nothing is shared |
| SPEC/security-model, deletion | Unshare and forget both delete at once, and deletion removes exactly what was exposed | The same, plus `pushStatements` (a push deletes forgotten rows), `mcp.ts` `memory_forget` (queues only) and `applyForget` (deletes after the ack) |
| `site/docs.html`, `memory_forget` | Removes the memory on the next sync | `packages/sync/src/connector-client.ts` `planNeedsConfirmation`; ADR 0095 D3, D4 |
| `site/start.html`, journal note | Summaries sit on the connector "until they sync"; the vault "keeps everything" | `neon-storage.ts` `ackEntry` keeps the row and clears `pending`; `unshareScope` deletes undelivered rows |

## Adversarial review, 2026-10-28

First review (fresh eyes, isolated worktree, pglite only): **CLEARED WITH WOUNDS.** It confirmed that every changed claim matches the code, that the .md and .html pairs match word for word, and that the checkout test fails when the notice is removed. The notice is 217 of 1,200 characters, static, and sent without `consent_collection`.

- FLESH WOUND: the ADR linked a path outside the repo, so `scripts/check-drift.mjs` failed. Fixed: the link is removed.
- Note: the connector stores a fingerprint of the sync-server address and hashes of the one-time codes, not the values themselves. Fixed in PRIVACY.md and privacy.html.
- Note: KNOWN-LIMITS still said "Self-hosting stays fully anonymous". Fixed to match the conditional wording.
- Note: line references were off by one, and the ADR said "one sentence" when the notice is two. Fixed.
- Note, left for the founder: whether dropping the consent-record promise counts as a material change that needs advance notice under TERMS and PRIVACY "Changes".
- Note, accepted: the notice says "every month", which assumes the configured Stripe price is monthly ($10 per month, per TERMS).
- Unverified against reality (no Stripe or Vercel access): how `custom_text.submit` renders on a live checkout, the price interval, the portal's cancellation setting, the four dashboard-dependent promises, and Vercel deploy settings.

Recheck: `check-drift.mjs` passes, and the reviewer's own md-versus-html script shows only the expected "Last updated" line. The fix round changed no code. **CLEARED.**

## Not changed, and why

- The Cloudflare hosting sentence: the founder is checking the DNS proxy status for `mcp.` and `sync.`.
- Renewal reminders, "without any retention step", access until the end of the paid period, and the price-change email: these depend on Stripe dashboard settings, and the server holds no email addresses.
- Notice-of-change clauses: every edit narrows a promise or adds a disclosure, so none is treated as a material change against users.
