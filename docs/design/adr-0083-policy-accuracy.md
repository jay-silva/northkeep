# Design record for ADR 0083: policy accuracy

Each changed published claim, the wording it now has, and the code it rests on. Line numbers are in `legal/*.md`; `site/*.html` carries the same text.

## Terms

| Claim (after) | Source |
|---|---|
| Consent to automatic renewal: the published sentence stays; "We keep a record of that consent" became "You give it by completing checkout, on a page hosted by Stripe. We keep a record of your subscription." | `apps/sync-server/src/billing.ts` `custom_text.submit.message`, with no `consent_collection`; `apps/sync-server/test/checkout-session.test.ts`; `apps/sync-server/src/neon-storage.ts` table `subscriptions` |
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
| "In practice we hold very little, such as:" | The old list omitted the encrypted vault |

## Text updated 2026-11-30, against main d486a77, then 843a23f

Reviewed 2026-11-30 (below). Line numbers in the tables above are for the 2026-10-28 text; this table names sections instead.

| Claim (after) | Source |
|---|---|
| Effective date is December 16, 2026, in all four files; "Last updated" on the pages is December 1, 2026 | The owner chose it on 2026-12-01: the new text is posted 15 days before it takes effect, as the Changes clauses promise. "Last updated" must be the day of publication |
| Privacy, Deletion, and Terms section 3: unshare deletes memories and waiting replacements, hides an answer an app reported and deletes it when a Sync now completes, at the next upload or app answer, or when everything is unshared; the record of pairs already answered stays until a Mac uploads, and forget-request ids until a device settles them. Rests on ADR 0099 (PR 115, merged as 75f8b776 on 2026-11-30) | `apps/connector-server/src/neon-storage.ts` `unshareScope` (CTE `reports`); `reports.ts` `sweepReports` and its callers in `create-server.ts` (push, `GET /client/pending` at v4 and above) and `mcp.ts` (`memory_resolve`); `packages/sync/src/connector-client.ts` (only the Mac sends `answers`; the phone's snapshot has no `answerStatesForPush`; `applyDownSync` asks for answers); `apps/web/src/api.ts` `/api/share/sync` (its preview does not) |
| Privacy, Deletion: an app's forget hides the memory, and the user's yes deletes it; a memory that never reached the device is deleted without asking | `packages/sync/src/connector-client.ts` `settled_forgets`; `apps/connector-server/src/mcp.ts` `memory_forget`; `create-server.ts` `POST /client/ack` (`forgets`, `keep_forgets`); ADR 0095 D3, D4 |
| Privacy, Connected apps can write: app name, replace, forget and answer reports, the quoted words and the right fact, three a day, answered pairs | `apps/connector-server/src/mcp.ts` `memory_resolve`; `answers.ts`; `crypto.ts` `RowPlain`; ADR 0092 D3, D5 |
| Privacy, What stays visible: replacement requests, answer record id, time and waiting flag, phone check | `neon-storage.ts` tables `pending_replaces` and `shared_answers`; ADR 0085; ADR 0095 D8 |
| Privacy, The short version: the iPhone check | `apps/mobile/src/lib/vault-session.tsx` (15 minutes on unlock); `apps/mobile/app/review.tsx` |
| Privacy, What we do not do: transcripts, and the quoted words of an answer | `answers.ts` `CloudAnswerPlain.said` |
| Terms section 3: heading "We do not mine your shared content" (was "scan"; the owner chose it 2026-11-30); decrypts to answer requests, including search order, the save check and a cleanup's list and checks; "analyze" removed | `apps/connector-server/src/mcp.ts` (save check, `memory_tidy_scan`, `memory_tidy_apply`); `search-rules.ts`; ADR 0085 D3, D4 |
| Privacy, Connected apps can clean up shared memories: what an app can do, that the result shows at once with no second yes, that the Mac re-checks it and changes at most 200 memories a day, and that the phone and older Macs do not take cleanups in | `apps/connector-server/src/mcp.ts` `memory_tidy_apply`, `memory_tidy_undo`, `tidiedEntries`; `tidy.ts` `tidyView`; `packages/core/src/vault.ts` `takeInTidy`, `tidyRoom`; `packages/sync/src/connector-client.ts` `applyDownSync` (the phone asks for v2; release 0.31.0 asks for v4, release 0.32.0 for v5) |
| Privacy, What a cleanup leaves on the connector: what each record holds, its limits, and that it goes only after the Mac's upload | `tidy.ts` `CloudTidyPlain`, `SAID_MAX`, `TIDY_REASON_MAX`, `TIDY_TEXT_MAX`, `MAX_PENDING_TIDIES`, `TIDY_WAITING_ROWS_MAX`; `neon-storage.ts` `putCloudTidy`; `connector-client.ts` `ackTidiesAfterPush`, called in `apps/web/src/api.ts` and `packages/cli/src/shareCmd.ts` after the push; `create-server.ts` `GET /client/pending` below v5 (`textsTakenAway`) |
| Privacy, What stays visible: a cleanup's id holds its memory count and an undo's id is made from its cleanup's; the request log holds the ids of memories a cleanup changes | `tidy.ts` `newTidyRecordId`, `undoRecordId`; `shared_answers` columns `origin`, `pending`, `created_at`; `mcp.ts` `tidyAudit` |
| Privacy, Deletion: cleanups and undos follow answers on unshare; an undo with no scope does not; a device's forget leaves the record; an app's forget deletes it; a waiting combined text cannot be forgotten by an app; the rare cases after a cleanup | `storage.ts` `REPORT_ORIGINS`; `neon-storage.ts` `unshareScope`; `reports.ts` `sweepReports`; `mcp.ts` `memory_forget` (`dropTidies`, `tidied.combined`) and `memory_tidy_undo` (`scope: ''`); `tidy.ts` `tidyView`; ADR 0093 review log R1 to R3, and KNOWN-LIMITS, the cleanup section |

## Text updated 2026-12-01, against main 0e421d3

Reviewed 2026-12-01 at c3f2526 (fresh eyes, own clone, empty temporary homes): no sentence in the changed text was false against main 2d6ea72, the .md and .html pairs matched word for word, and nothing in the code or the site reads the effective date. NOT CLEARED for three things, fixed after it: the effective date gave no notice, this ADR was over its length, and one raw apostrophe in `site/privacy.html`. One list in Privacy, What stays visible, was reordered to read plainly, with no item added or dropped. Those fixes were not reviewed again by that reviewer. Main gained release 0.32.0 (PR 118), the second-subscription fix (PR 116) and ADR 0100 (PR 117, not built).

| Claim (after) | Source |
|---|---|
| Privacy, Connected apps can clean up shared memories: "No released version of the Mac app takes cleanups in yet." is removed | Release v0.32.0 (commit 2219c71, published 2026-12-01): `connector-client.ts` `applyDownSync` (`tidies: full`, a v5 pull) and `ackTidiesAfterPush`; `apps/web/src/api.ts` `/api/share/sync`; `packages/cli/src/shareCmd.ts`. At v0.31.0 none of these names a cleanup. `apps/mobile/src/lib/vault-session.tsx` passes `additiveOnly: true` |
| Privacy, If you subscribe: the hashed account identifier goes to Stripe as the checkout reference "and on the subscription that checkout starts" | `apps/sync-server/src/billing.ts` `subscription_data: { metadata: { token_hash } }`; `apps/sync-server/test/stripe-gateway.test.ts`. Says more than the published sentence; same value, same recipient |
| Privacy, If you subscribe: the billing record stays, marked as ended, until you ask us to delete it "or another subscription of your account takes its place" | `billing.ts` `settle`, `adoptUnknown`; `neon-storage.ts` `adoptSubscription`, `upsertSubscription`; table `subscriptions` has one row per `token_hash` |
| Terms 2, consent: "We keep a record of your subscription." (was "We keep the record of the subscription it starts.", never published) | The same: the one row can come to name another subscription |
| KNOWN-LIMITS, billing: Stripe is given the token hash; a billing record deleted while Stripe still holds the subscription open comes back at Stripe's next update | `billing.ts` `createCheckoutSession`, `adoptUnknown` |

Read and left alone: SPEC/security-model, `site/docs.html`, `site/security.html` and `site/start.html` say nothing these changes make false. "A Mac that takes cleanups in" is now 0.32.0 or later.

## Other documents

Changed 2026-11-30 because the code contradicted them:

| Document | Was | Source for the new wording |
|---|---|---|
| KNOWN-LIMITS, unshare; `site/docs.html` and `site/security.html`, stop sharing | Unshare removes "the rows"; the vault keeps its copy | `neon-storage.ts` `unshareScope` deletes `shared_entries` (undelivered app writes included) and `pending_replaces`, and neither `shared_answers` nor `pending_forgets`; `create-server.ts` `GET /client/pending` drops an answer about an unshared scope; `packages/sync/src/connector-push.ts` `manualConnectorPush` returns before uploading when nothing is shared |
| SPEC/security-model, deletion | Unshare and forget both delete at once, and deletion removes exactly what was exposed | The same, plus `pushStatements` (a push deletes forgotten rows), `mcp.ts` `memory_forget` (queues only) and `applyForget` (deletes after the ack) |
| `site/docs.html`, write tools; `integrations/cursor-plugin/README.md`, tool list | Left out `memory_resolve`, replacements (docs only) and the three cleanup tools | `apps/connector-server/src/mcp.ts` `memory_resolve`, `memory_remember` (`replaces`), `memory_tidy_scan`, `memory_tidy_apply`, `memory_tidy_undo` |
| `site/docs.html`, `site/security.html`, SPEC/security-model and KNOWN-LIMITS, unshare and what stays visible | Named answers only | `storage.ts` `REPORT_ORIGINS`; `tidy.ts` `newTidyRecordId` |
| `site/docs.html`, writes | Every write syncs into the vault | `packages/sync/src/connector-client.ts` (a cleanup needs a v5 pull) |
| KNOWN-LIMITS, cleanup heading | "not yet released" | Release 0.32.0, published 2026-12-01, takes cleanups in; the heading says "Mac 0.32.0" (PR 118) |
| `site/docs.html`, `memory_forget` | Removes the memory on the next sync | `packages/sync/src/connector-client.ts` `planNeedsConfirmation`; ADR 0095 D3, D4 |
| `site/start.html`, journal note | Summaries sit on the connector "until they sync"; the vault "keeps everything" | `neon-storage.ts` `ackEntry` keeps the row and clears `pending`; `unshareScope` deletes undelivered rows |

## Adversarial review, 2026-10-28

First review (fresh eyes, isolated worktree, pglite only): **CLEARED WITH WOUNDS.** It confirmed that every changed claim matches the code, that the .md and .html pairs match word for word, and that the checkout test fails when the notice is removed. The notice is 217 of 1,200 characters, static, and sent without `consent_collection`.

- FLESH WOUND: the ADR linked a path outside the repo, so `scripts/check-drift.mjs` failed. Fixed: the link is removed.
- Note: the connector stores a fingerprint of the sync-server address and hashes of the one-time codes, not the values themselves. Fixed in PRIVACY.md and privacy.html.
- Note: KNOWN-LIMITS still said "Self-hosting stays fully anonymous". Fixed to match the conditional wording.
- Note: line references were off by one, and the ADR said "one sentence" when the notice is two. Fixed.
- Note, left for the founder: whether dropping the consent-record promise counts as a material change that needs advance notice under TERMS and PRIVACY "Changes". Decided 2026-12-01: yes, with 15 days' notice (see Promises narrowed).
- Note, accepted: the notice says "every month", which assumes the configured Stripe price is monthly ($10 per month, per TERMS).
- Payment-provider and hosting settings are checked in each provider's dashboard before publication.

Recheck: `check-drift.mjs` passes, and the reviewer's own md-versus-html script shows only the expected "Last updated" line. The fix round changed no code. **CLEARED.**

## Adversarial review, 2026-11-30

Fresh review of PR 75: the substance is **CLEARED WITH WOUNDS**. What changed because of it:

- `site/docs.html` left out `memory_resolve` and replacements. Fixed.
- Privacy, Deletion: said every app forget waits for a yes. A memory that never reached the device is deleted without asking. Fixed, and in SPEC/security-model.
- Privacy, Deletion and KNOWN-LIMITS: the Sync now preview deletes no answers; only a completed sync does. Fixed.
- Privacy, Deletion: left out that forget-request ids survive an unshare. Fixed.
- ADR 0083 and this record were out of date on PR 115 and on review. Fixed.
- Promises dropped though the code does not contradict them. Restored: the renewal-consent paragraph apart from the record sentence, the breach-notice sentence with "investigate promptly", "ever transits our server", and "Chat transcripts are never stored at all". "Deletion removes exactly what you chose to expose" became "Deletion removes the memories you chose to expose".
- "None is treated as a material change" was not supportable. Replaced by the list below.

A recheck on 2026-11-30 found these fixes CLEARED WITH WOUNDS. It asked for one more fix, that the words an app reports for a cleanup are kept too, which the privacy policy now says. Open then: the date and the notice for material changes, both decided on 2026-12-01 (see Promises narrowed). The Cloud part of cleanup (ADR 0093, PR 113) merged as 843a23f the same day. The Shared scopes section now says what a cleanup and an undo leave on the connector, until when, and where they differ from answers (tables above). A throwaway run of the connector on memory and in-process Postgres, not kept, showed the claims no existing test covers: a device's forget leaves the record and its combined text, an undo with no scope outlives one unshare and goes when everything is unshared, the Sync now preview deletes nothing, a v4 pull deletes hidden cleanups, and a save that repeats a set-aside text reaches only a v5 pull.

That text was reviewed on 2026-11-30 at d1b1f4f: **CLEARED WITH WOUNDS**, no false sentence. Wording fixes after it, not reviewed again:

- Deletion: one sentence merged separate gaps. It is now short sentences for the memory that shows again and for R1 to R3, and points to KNOWN-LIMITS.
- Connected apps can write: the exception to downloading names the point that holds it.
- Connected apps can clean up shared memories: added "No released version of the Mac app takes cleanups in yet." Removed on 2026-12-01: release 0.32.0 takes them in.
- Deletion is split into sub-points. The words are the same and in the same order; "unshare" became "Unshare".

## Promises narrowed

Each published promise below now says less than it did, because the code contradicts the old wording.

| Promise | Was | Why not kept as written |
|---|---|---|
| Terms 1, contributions | Accepted under the Developer Certificate of Origin and contributor terms | The repo has neither |
| Terms 2, consent | "We keep a record of that consent" | `billing.ts` sets no `consent_collection`; table `subscriptions` has no consent column |
| Privacy, billing record | Stays, marked as ended, until you ask us to delete it | The account has one record, and another subscription can take it (`adoptSubscription`, PR 116; `upsertSubscription`) |
| Privacy, hosted sync deletion | Billing mapping deleted on request, with no word on timing or on Stripe's copy | A row deleted while the subscription is open is stored again (`adoptUnknown`), and nothing here deletes what Stripe holds (`billing.ts` `subscription_data.metadata`, `client_reference_id`) |
| Terms 2, what it stores | A vault copy and a subscription record | `apps/sync-server/src/neon-storage.ts` also keeps upload records and technical details |
| Terms 3, unshare | "deletes its content" | `unshareScope` keeps reported answers while anything else is shared, and never deletes `pending_forgets` |
| Terms 3, records | "the Privacy Policy lists all of it" | The old list left out stored fields |
| Terms 3, use of content | Not scanned or analyzed; decrypted only to serve it back to apps | `mcp.ts` ranks searches and compares saves; `create-server.ts` serves the user's devices |
| Terms 6, backup reminder | "when you subscribe and in the app" | `packages/cli/src/syncCmd.ts` `syncSubscribe` and the subscribe card show none |
| Privacy, short version | "Self-hosting is fully anonymous, no data reaches us at all"; a closed list of connections and of sync records | The iPhone app defaults to hosted servers and checks for waiting requests; `sync_uploads` |
| Privacy, sync and Your rights | Closed lists of what is stored | The same, and the encrypted vault |
| Privacy, Deletion | Unshare "deletes its rows"; an app's forget is deleted at the next sync; "removes exactly what you chose to expose" | `unshareScope`, which also deletes app writes that never synced; `planNeedsConfirmation` |
| Privacy, shared scopes and tools | Self-hosting alone keeps data from us or stops tool traffic | The iPhone default; self-hosting does not change tool calls |
| Privacy, Connected apps can write | An app saves new memories and creates projects, and what it writes is downloaded when the Mac or iPhone syncs | An app can also change shared memories in a cleanup with no second yes, and the connector keeps the reported words, the reason and the combined text with no time limit (`mcp.ts` `memory_tidy_apply`; ADR 0093 D1, D5); `GET /client/pending` below v5 holds back a save that repeats a text set aside or taken away |
| Privacy, request log | The ids of the entries returned | It also holds the ids of entries saved, forgotten or changed (`mcp.ts` `resultIds`) |
| Privacy, Deletion, with a cleanup | A memory forgotten on a device leaves at its next sync; an app's forget removes the memory | A waiting cleanup's record keeps its combined text after a device's forget (`tidy.ts` `tidyView` only hides it); an app cannot forget a combined text no Mac has taken in (`mcp.ts` `memory_forget`); R1 and R2 of ADR 0093 |
| Privacy, transcripts | Only distilled memories are kept, on the device | `answers.ts` `said`; `tidy.ts` `said`, `reason` |
| `site/docs.html`, `site/security.html`, `site/start.html`, KNOWN-LIMITS, SPEC/security-model | Unshare deletes "the rows" and the vault keeps everything; self-hosting is fully anonymous; forget deletes at once | `unshareScope`; `memory_forget`; the iPhone default |

These are treated as material changes. The owner decided on 2026-12-01: the new text is posted with an effective date 15 days later, December 16, 2026, and the published text stays in force until then. The Changes clauses also promise hosted-service subscribers notice by email or in the app before that date. The app has no policy notice and we store no email address, so that notice goes out by hand through the payment provider, and giving it is the owner's step.

## Not changed, and why

- Payment-provider and hosting settings behind published sentences are checked in each provider's dashboard before publication.
- Privacy, retention: "cancel your subscription and request deletion ... and we will delete your encrypted vault blob and billing mapping". Since PR 116 a billing record deleted while Stripe still holds the subscription open, as after a cancellation set for the end of the paid period, is stored again at Stripe's next update about it (`billing.ts` `adoptUnknown`). Once the subscription has ended it does not come back. The promise stays as published, followed since the 2026-12-01 review by two sentences: the billing mapping is deleted once the subscription has ended at Stripe, and Stripe's own record, which includes the hashed account identifier, is not deleted by this. So a deletion must be made, or made again, after the subscription has ended at Stripe. KNOWN-LIMITS says so.
- ADR 0100 (the wipe after payment stops) is accepted and not built, so the text says nothing about it and promises no wipe. When it is built, these become false and change in the same release: Privacy, Deletion, what stays after a subscription ends, that the connector refuses the device's syncs, and that the request log remains until you ask; "with no time limit" for a cleanup's records; that your email is held by Stripe, not us, and the list of service providers; and KNOWN-LIMITS on what stays after a subscription ends.
