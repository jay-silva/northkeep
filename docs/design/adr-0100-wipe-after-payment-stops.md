# Design record: ADR 0100, wipe after payment stops

Status: Proposed 2026-11-30, second draft. Nothing is built or run.

## 1. Why neither service can decide from what it holds

The connector sees payment proofs from devices. `ENTITLEMENT_GRACE_MS` is seven days from the last one, and a paying person whose devices are off for a month sends none.

The sync server keeps one row per account, as good as the webhooks it received. The first review showed it saying ended while Stripe was charging: two checkouts paid and the duplicate cancelled, a lost `checkout.session.completed`, a late `updated`, one `resource_missing` reply. That row is never used here to decide.

## 2. Who is paying: the live list

At the start of a run the sync server:

1. Reads its own Stripe account id and livemode and compares them with configured values. A mismatch stops the run.
2. Pages through every subscription, in every status and price. Any page failing stops the run. The live list is those not `canceled` or `incomplete_expired`, so `past_due`, `unpaid`, `paused` and `incomplete` count as paying.
3. Finds the owner of each: `metadata.token_hash` where present (new checkouts set it), else the checkout session for that subscription, whose `client_reference_id` is the token hash. A live one with neither stops the run and is reported by its Stripe id, for Jay to label; an ended one with neither is ignored.
4. Reads the customer's email, lowercased and trimmed, for each.

An empty live list stops the run: it reads as a wrong key, and with no paying subscriber nothing is lost by waiting.

An account is paying when its token hash owns any listed subscription, or any customer ever stored for it or found by its checkout sessions has an email on the list. The list is read again just before any wipe and not reused between runs.

## 3. Which account: nonces

`metadata` and emails stay on the sync server. ADR 0081's nonce is an HMAC of the token hash and the day, under a key the connector never holds.

The connector gets a table of `(account, nonce, mint day)`. Each valid attestation adds its nonce. Nonces more than 40 days older than the account's newest are dropped, so a lapsed account keeps its last ones. An inactive attestation's nonce is kept only for an account with no active one. The mint day is the attestation's expiry less its lifetime, not the day presented.

The connector sends every nonce it holds for an account. The sync server recomputes each subscriber's nonce for each day sent. The answer for the account:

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

By UTC date:

| Step | Not before |
|---|---|
| Email 1 | end + 1 |
| Email 2 | end + 12, and email 1 + 11 |
| Wipe | end + 15, email 1 + 14, and email 2 + 3 |

On time: days 1, 12 and 15. A late start, an outage or a late webhook moves every step, never closer together. Subscriptions that ended before turn-on follow the same table, so their first email is turn-on day. `wipe_ok` is true only when the wipe's line is met.

The apps show the date from the connector's latest answer. It can move later, never earlier.

## 5. The wipe

The connector's daily route is called by a schedule, behind a secret that fails closed. It runs only when its switch is set, the allowlist parses to at least one valid entry, and the account was never allowlisted (a mark kept on the row whenever the allowlist admits it).

1. Ask about accounts, a page at a time. Save the date shown to devices.
2. For at most N with `wipe_ok`, ask again about that one account, which re-reads Stripe.
3. One transaction: lock the account row; stop if any attestation, push or pairing arrived since step 1; delete. A push's write takes the same lock and checks that the wrapped key it read is still the one stored, so a push in flight fails instead of leaving rows nothing can open.

Deleted: `shared_entries`, `shared_answers`, `pending_forgets`, `pending_replaces`, `pairing_codes`, `oauth_codes`, `oauth_tokens`, `scope_seq`, `connector_audit`, the wrapped keys, the nonces. `oauth_clients` has no account and stays.

Kept: the account row (`vault_server`, `vault_version`, `entitled_until`, the never-wipe mark) and `scope_tombstones`. Without the row an unshare while lapsed recorded nothing, and a device behind could push after renewal (first review, W2, X2).

A renewal between step 2 and the commit, with no device contact in those seconds, is not seen. Devices push again after a renewal.

## 6. The last sync

`/client/pending` and `/client/ack` open to an account whose saved answer is ended and that has not been wiped. They create nothing for a token with no row. The connector keeps the saved answer, so this needs no proof from the device. `/client/discard` and pushes stay refused; the client acknowledges without them, and says the save worked.

## 7. Limits

- Never wiped: accounts that lapsed before this ships and whose devices never return; a customer with no email or whose address is refused; a rotated nonce key; `unpaid`, `paused` or `past_due` kept open by Stripe's settings. The privacy wording must not promise every account is wiped.
- Someone who pays under a new sync account with a different email, and whose devices do not contact the connector, reads as ended. Two emails go to the old address first.
- Accepted is not delivered.
- For someone holding both the nonce key and the connector's database, kept nonces link an account to a subscriber for as long as they are kept. Today that is about a day.
- The database provider's restore history outlives the wipe.
- For up to seven days after the end, the proof's grace period, pushes and app reads still work.
- A person who cancels at once is wiped 15 days later even if the month was paid.

## 8. Jay's answers

2026-11-30, "Yes to all your recommendations.", to three questions with these recommendations:

1. Email notices on days 1 and 12, besides the app notices. This sends subscribers' addresses, which only Stripe holds today, to an outside email company.
2. The encrypted hosted sync vault is left alone.
3. Exactly 15 days, counted from when Stripe ends the subscription and not from a failed card. The request log is deleted too.

Still his: which email company; the exact text of every notice and email; turning on report-only, then emails, then wipes; whether Stripe cancels after failed retries (its Dashboard setting); and that late notices move the wipe later than 15 days.

## 9. Before any of this is built

A review of this draft; one live read of Stripe's test mode for sections 2 and 3 (sessions listed by subscription, ended fields); test emails only to addresses Jay names; wording approved by Jay; a production row count and backup path for the connector database, which does not exist from this Mac today.

## Reviews

First draft, 2026-11-30: NOT CLEARED. Two kill shots (the stored status wiped a paying customer; both emails and the wipe could land on one day) and six wounds (no end date stored, lapsed accounts not identifiable, unshare silent after a wipe, the older-vault guard removed, a lost allowlist protected nobody, an unpaid customer told to renew and refused). Answered by sections 2 to 5. The last wound is existing billing behavior: here `unpaid` is never ended, so no notice tells that person to renew.
