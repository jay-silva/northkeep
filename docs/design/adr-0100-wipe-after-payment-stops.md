# Design record: ADR 0100, wipe after payment stops

Status: Proposed 2026-11-30, second draft with its review answered. Nothing is built or run.

## 1. Why neither service can decide from what it holds

The connector sees payment proofs from devices. `ENTITLEMENT_GRACE_MS` is seven days from the last one, and a paying person whose devices are off for a month sends none.

The sync server keeps one row per account, as good as the webhooks it received. The first review showed it saying ended while Stripe was charging: two checkouts paid and the duplicate cancelled, a lost `checkout.session.completed`, a late `updated`, one `resource_missing` reply. That row is never used here to decide.

## 2. Who is paying: the live list

At the start of a run the sync server:

1. Reads its own Stripe account id and livemode and compares them with configured values. A mismatch stops the run.
2. Pages through every subscription, in every status and price. Any page failing stops the run; a stored customer Stripe no longer has does not, and counts as having no email. The live list is those not `canceled` or `incomplete_expired`, so `past_due`, `unpaid`, `paused` and `incomplete` count as paying.
3. Finds the owner of each: `metadata.token_hash` where present (new checkouts set it), else the checkout session for that subscription, whose `client_reference_id` is the token hash. A live one with neither stops the run and is reported by its Stripe id, for Jay to label; an ended one with neither is ignored.
4. Reads the customer's email, lowercased and trimmed, for each.

An empty live list stops the run: it reads as a wrong key, and with no paying subscriber nothing is lost by waiting.

An account is paying when its token hash owns any listed subscription, or any customer ever stored for it or found by its checkout sessions has an email on the list. The list is read again just before any wipe and not reused between runs.

## 3. Which account: nonces

`metadata` and emails stay on the sync server. ADR 0081's nonce is an HMAC of the token hash and the day, under a key the connector never holds.

The connector gets a table of `(account, nonce, mint day)`. Each valid attestation adds its nonce. Nonces more than 40 days older than the account's newest are dropped, so a lapsed account keeps its last ones. An inactive attestation's nonce is kept only for an account with no active one. The mint day is the attestation's expiry less its lifetime, not the day presented.

The connector asks only about accounts that hold content (a row in `shared_entries`, `shared_answers` or `pending_replaces`), and sends every nonce it holds for one. So a wiped account is not asked about, and gets no email, until something is stored for it again. An account with no content but rows in `connector_audit` is asked about apart: no email, and 15 x 24 hours after the end those rows, the keys and the nonces go, under the same switch, allowlist, never-wipe mark, fresh question and row lock as a wipe. Its app shows no date. The sync server recomputes each subscriber's nonce for each day sent. The answer for the account:

| Nonces match | Answer |
|---|---|
| Any paying owner | paying |
| Every match ended | ended, with the latest end date, and `wipe_ok` |
| None | unknown |

A nonce that matches nobody (key rotated) beside one that matches an ended owner is unknown.

"Ended" needs, for every subscription Stripe lists for the matched token hashes, status `canceled` with an `ended_at`. The date is the latest `ended_at`. A stored date is never used.

New route: one on the sync server, server to server, secret of its own, fails closed when unset or short, rate limited, no account id in or out.

## 4. Notices and spacing

The sync server keeps one row per ended subscription id: when it first saw it ended, and when each email was accepted. A new subscription gets a new row, so old emails never count. It emails only subscribers the connector asked about, so a person who only used hosted sync gets none. In report-only mode none are sent.

Steps are compared as times, not calendar dates:

| Step | Not before |
|---|---|
| Email 1 | end + 24 hours |
| Email 2 | end + 12 days, and email 1 + 10.5 days |
| Wipe | end + 15 days, email 1 + 13.5 days, and email 2 + 2.5 days |

The half days let a daily job that runs a little early keep its day. The end line has none: no wipe lands before 15 x 24 hours. On time, the emails go in the runs after days 1 and 12 and the wipe in the first run after day 15. A late start, an outage or a late webhook moves every step. Subscriptions that ended before turn-on follow the same table. Only the latest ended subscription sends. 

Emails go only while wipes are on (the connector says so in each question; a question that does not say so sends none), so no one is told of a deletion that cannot happen. Emails are first tried, with wipes off, on addresses Jay names. An ended subscription gets one pair. If the second email is over 30 days old and the account still holds content, one more pair goes out first, once; after that the account is left alone and counted for Jay.

The apps show the earliest time a wipe could happen, as a date in the device's own time zone. The emails say "on or after" and name the zone. It can move later, never earlier. The app notice has its own switch, so report-only shows no date.

## 5. The wipe

The connector's daily route is called by a schedule, behind a secret that fails closed. It runs only when its switch is set, the allowlist parses to at least one valid entry, and the account was never allowlisted (a mark kept on the row whenever the allowlist admits it).

1. Ask about accounts, a page at a time. Save the date shown to devices.
2. For at most N with `wipe_ok`, ask again about that one account, which re-reads Stripe.
3. One transaction: lock the account row; stop if any attestation, push or pairing arrived since step 1; raise the row's wipe count; delete.

Every request that stores a sealed row or a wrapped key (push, pairing, code exchange, token refresh, app write, report) reads the wipe count in the same statement that finds its account (for a refresh or an exchange, the one that consumes the credential), and its write takes the row lock and lands only if the count is the same. So a push or a refresh in flight fails instead of leaving rows or sign-ins nothing can open. It compares a count, not the wrapped key, so a pepper rotation does not fail a push. A refresh or exchange that fails this way answers `invalid_grant`, so the app signs in again, never a server error. The pull that the lapsed window opens makes no key: it answers without one when none is stored.

Deleted: `shared_entries`, `shared_answers`, `pending_replaces`, `pairing_codes`, `oauth_codes`, `oauth_tokens`, `scope_seq`, `connector_audit`, the wrapped keys, the nonces. `oauth_clients` has no account and stays. `entitlement_nonces` expires as today.

Kept: the account row (`vault_server`, `vault_version`, `entitled_until`, the never-wipe mark, the wipe count, the saved answer), `scope_tombstones`, and `pending_forgets`, which holds ids only. Without the row an unshare while lapsed recorded nothing, and a device behind could push after renewal (first review, W2, X2). Without the forgets, a memory an app was told to forget came back after renewal with nobody asked (second review, A1). A waiting replacement goes with its text; the old memory stays on the device.

The saved answer is cleared by an active attestation or a "paying" answer. After the wipe the app notice says it was deleted and shows no date. An account holding no content is skipped and does not count toward N; a leftover key or nonce is not content. One refilled after a wipe, while still ended, is wiped again under the same rules, until section 4 leaves it alone.

A renewal between step 2 and the commit, with no device contact in those seconds, is not seen. Devices push again after a renewal.

## 6. The last sync

`/client/pending` and `/client/ack` open to an account whose saved answer is ended, from the first answer until it is cleared. They create nothing for a token with no row, and after a wipe they have nothing to send but the ids waiting to be forgotten. `/client/discard` and pushes stay refused.

The Mac and the command line refuse today before applying anything: their check that a device may push asks hosted sync, which answers 402 for the same ended subscription (second review, finding 1). So Sync now gets a take-in-only mode. When hosted sync answers 402 and the connector says ended, it skips that check, takes in and applies as usual, commits to the vault on that device, and only then acknowledges the saves. It does not push or discard. It says what it saved, that this device alone has it, and the date. Anything else waiting for an answer (a forget, a replacement) shows on the same list as today.

The check it skips stops an old vault overwriting newer shared content, and keeps a device that is behind from writing more it must reconcile. Nothing is uploaded in this mode, and after a renewal the next sync makes the check before any push. A device known to be behind is told so first. Only app saves and project updates are acknowledged here. Replacements and Cloud answers keep ADR 0095 D6 and ADR 0092 D5: they wait for the vault push, so a renewal asks about them again (unless the save one names is itself dropped), and a wipe takes them (section 5). Settling a held project conflict by keeping the device's version saves the Cloud text as a memory and leaves the Cloud row waiting, because discard stays refused. Taking the Cloud version works, as a project update does. The phone takes in additions only, as today.

## 7. Limits

- Never wiped: accounts that lapsed before this ships and whose devices never return; a customer with no email or whose address is refused; a rotated nonce key; `unpaid`, `paused` or `past_due` kept open by Stripe's settings; an owner who also has an `incomplete_expired` subscription; an account left alone after two pairs (a stop of over 30 days twice, or a device that keeps refilling it), whose app notice then shows no date. The privacy wording must not promise every account is wiped.
- Someone who pays under a new sync account with a different email, and whose devices do not contact the connector, reads as ended. Two emails go to the old address first.
- Accepted is not delivered.
- A save taken in while lapsed is on that device only. If another device uploads first after a renewal, the first must pull, and the pull asks before dropping it.
- For someone holding both the nonce key and the connector's database, kept nonces link an account to a subscriber for as long as they are kept. Today that is about a day.
- The database provider's restore history outlives the wipe.
- For up to seven days after the end, the proof's grace period, pushes and app reads still work. If Stripe's message about an immediate cancel is lost, that lasts to the old period end plus seven days, and devices can refill a wiped account until it is wiped again or left alone.
- A subscription to anything else in the same Stripe account, with no owner, stops every run until Jay labels it.
- A person who cancels at once is wiped 15 days later even if the month was paid.

## 8. Jay's answers

2026-11-30, "Yes to all your recommendations.", to three questions with these recommendations:

1. Email notices on days 1 and 12, besides the app notices. This sends subscribers' addresses, which only Stripe holds today, to an outside email company.
2. The encrypted hosted sync vault is left alone.
3. Exactly 15 days, counted from when Stripe ends the subscription and not from a failed card. The request log is deleted too.

Still his: which email company; the exact text of every notice and email; turning on report-only, then wipes with their emails; whether Stripe cancels after failed retries (its Dashboard setting); and that late notices move the wipe later than 15 days.

## 9. Before any of this is built

A review of this draft; one live read of Stripe's test mode for sections 2 and 3 (sessions listed by subscription, ended fields); test emails only to addresses Jay names; wording approved by Jay; a production row count and backup path for the connector database, which does not exist from this Mac today.

## Reviews

First draft, 2026-11-30: NOT CLEARED. Two kill shots (the stored status wiped a paying customer; both emails and the wipe could land on one day) and six wounds (no end date stored, lapsed accounts not identifiable, unshare silent after a wipe, the older-vault guard removed, a lost allowlist protected nobody, an unpaid customer told to renew and refused). Answered by sections 2 to 5. The last wound is existing billing behavior: here `unpaid` is never ended, so no notice tells that person to renew.

Second draft, 2026-11-30, fresh: CLEARED WITH WOUNDS. No paying account wiped beyond the limits, no older device brought content back. Four wounds (the last sync refused on the Mac and command line; calendar dates allowed a wipe up to a day early; forgets lost; a token refresh in flight outlived the wipe) answered in sections 4 to 6. Unverified against Stripe itself; section 9 lists that read.

Recheck, 2026-11-30: the four wounds closed. One new wound (the 30-day bound repeated emails without end, and an emptied account was wiped again) answered in sections 3 to 5.

Second recheck, 2026-11-30: that wound closed, and a refresh racing a wipe on real Postgres left no sign-in. One new wound (a replacement acknowledged early could be silently undone) answered in section 6, with the log-only account in section 3.

Third recheck, 2026-11-30: nothing open in the text. The grade stays CLEARED WITH WOUNDS because Stripe itself has not been read (section 9).
