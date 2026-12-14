# Design record: ADR 0110, subscribing inside the iPhone app

Status: Accepted 2026-12-14. The server and the phone's screen are built. Nothing is on sale, and the server side stays off until its settings are added.

## 1. What the person sees

When sync or Cloud Connect needs a subscription, the phone shows a subscription screen in place of today's dead end. Settings has the same screen. It shows:

- the name, what it includes, that it renews every month, and the full price as the App Store reports it for their country;
- Subscribe, Restore Purchases, and links to the terms and the privacy policy;
- once paid: who sold it (Apple or the web), the date it renews or ends, and how to manage it. Apple ones open Apple's own page. Web ones say "Manage this on the Mac app or the web", with no link or price.

Subscribe appears only with a vault unlocked on this phone, after the server has said neither seller is billing the account (section 5). If the server cannot be reached, the screen says so and offers no purchase.

## 2. Buying

1. The phone asks the sync server for a purchase id. `POST /api/apple/purchase-id`, gated by the bearer token. The server returns the account's random UUID, making it once. It answers 409 while either seller may still bill the account.
2. If this Apple Account already holds a NorthKeep subscription, the phone sends that one instead of buying another. Otherwise it buys the product with that id as Apple's `appAccountToken`.
3. The phone sends Apple's signed transaction to `POST /api/apple/transaction`, gated by the bearer token and by Apple's signature.
4. Only when the server has stored it does the phone tell Apple the purchase is finished. Until then Apple hands the same transaction back at every launch, so a lost connection cannot lose a paid purchase.

The phone also sends the current entitlement at launch, so a renewal message our server missed is repaired the next time the app opens.

## 3. The server

Three new tables, only added to:

- `apple_purchase_ids`: `purchase_id` uuid primary key, `token_hash` unique, `sandbox_started_at`.
- `apple_subscriptions`: `original_transaction_id` primary key, `token_hash`, `environment`, `moved_at`, and what Apple last said about renewal: `renewal_signed_at`, `auto_renew`, `grace_until`, `ended_at`.
- `apple_transactions`: `transaction_id` primary key, `original_transaction_id`, `purchase_id`, `expires_at`, `revoked_at`, `signed_at`. One row for each month Apple charged.

Every signed message is checked the same way: the certificate chain ends at Apple's root, which ships in our code; the bundle id and product id are ours; the environment is Production or Sandbox; the purchase was not shared through a family. The app id is checked on production notifications, the only place Apple sends it. Anything else is refused and nothing is stored.

Months are kept apart. A message changes a month only if it is about that same month and signed later than what is stored, so a refund or a late message about March cannot touch April. Renewal facts come only from Apple's signed renewal information, never from a transaction, and only a later signed copy replaces them. So a fresh copy of a transaction cannot cancel a grace period. A subscription has ended when that information gives a reason for expiring and no retry is under way. The newest month is the one with the latest end date.

Paid means either of these:

- a month that was not refunded or revoked ends in the future;
- Apple's grace period ends in the future, and the newest month was not refunded or revoked.

`subscriptionActive` becomes "Stripe says paid, or Apple does". Sync, Cloud Connect proofs and the status route all read that one function.

`POST /api/apple/notifications` takes Apple's messages. Gate: Apple's signature, checked before any read or write. It updates a subscription that exists. For an unknown one it looks up the purchase id, and stores the subscription only when that names an account. Otherwise it answers 200, and the phone sends the transaction later. One thing is stored even then: a refunded or revoked month, with no account, so an older copy of it can never count as paid. A purchase whose months are all refunded never creates a subscription. A storage failure answers 500. Apple then tries again five times over about a week.

All three routes answer 404 unless the server is configured for Apple billing. Part of the settings present stops the server at start. Self-hosted servers have none.

## 4. Restoring and moving

The purchase id decides the first owner. A phone can send a purchase made by another vault on the same Apple Account, and the server then stores it under the vault named by the purchase id, not the one that sent it. Only a purchase id we do not know falls to the sender.

A transaction whose subscription is stored under the caller changes nothing but its dates. One stored under another vault can be moved. The phone asks first, "Use this subscription for this vault? The other vault will stop syncing." The server then moves it in one statement, with these rules:

- Not to a closed account (ADR 0107).
- At most once every 7 days. That is as long as Cloud Connect keeps working on a proof it already holds, so moving alone adds at most one vault a week (section 10).
- The vault named by the purchase id of the newest month can always take it back at once. It is asked first, like any other move, and never takes it back by itself. The question appears on the subscription screen, after Subscribe or Restore Purchases, so an old device is not asked every time it opens. This does not restart the 7 days for anyone else.
- Test purchases skip the 7 days, so a reviewer with a new vault is not stuck.

## 5. Two sellers

The question for selling is "may this seller still collect money", which is wider than "paid".

- Stripe: any subscription the web checkout already refuses for, which includes a failed payment being retried.
- Apple: paid, or renewal is not known to be off and the newest month ends in the future or ended less than 60 days ago, unless Apple has said the subscription ended. This holds for a refunded month too, because a refund can leave renewal on. Apple retries a failed card for 60 days.

While one seller may still collect, the phone shows no Subscribe button, the purchase id route answers 409, and the web checkout refuses. The screen says which seller it is and how to fix a payment or turn off renewal: Apple's own page, or the Mac app for a web subscription.

A web checkout page opened earlier can still be paid, until it expires about 30 minutes after it was made, and two devices can buy in the same moment. Both are then stored. The phone and the Mac say plainly that two subscriptions are billing and how to cancel each. Nothing is refunded automatically.

Mac apps and command lines already installed know only the web seller, so the server answers in the form they expect. The status route gives them `active` or `past_due` and Apple's date. Manage billing opens Stripe's page whenever the web subscription has not ended, so those versions never lose the way to cancel it. When only Apple may still bill, it returns a plain page on our server, with no account information, saying that Apple bills this subscription and where to manage it on the iPhone. Everyone else gets what they get today. New versions say it themselves, except that `northkeep sync status` stops at the unpaid answer first and points to `sync billing` in two steps.

## 6. Test purchases

Builds from TestFlight, and Apple's reviewers, buy in Apple's sandbox against our live server, at no charge. A test purchase pays only within 7 days of the first one that vault ever used. The start date belongs to the vault, so moving a purchase or buying a second one does not restart it. A new vault gets its own 7 days. Cloud Connect can run up to 7 days longer, as it does after any subscription ends. Test purchases are never counted as revenue, and never stop the server from selling a real subscription. The phone shows no Subscribe button while a test purchase is paying.

## 7. Deleting hosted data (ADR 0107)

The deletion screen says that Apple keeps billing until the person cancels, and opens Apple's page for it. The purchase id, subscription and month rows are removed when the subscription has ended, or with the erase if there is none. Refunded months stay until the date they would have ended, with no account and no link to one. A closed account cannot buy, restore or receive a move.

## 8. New parts

- Phone: our own small module over Apple's StoreKit 2 (`apps/mobile/modules/app-subscription`), in place of the `expo-iap` library first planned. It is about a hundred lines, like the three modules the app already has, and adds no outside code to the part that handles money. It returns what Apple signed and decides nothing.
- Server: `@apple/app-store-server-library`, for signature checks only, with its online certificate check off.

## 9. Before it can be sold

Jay: the paid apps terms, bank and tax details, and the small business program, all on his personal developer account. He moves the account to Silva Peak Labs LLC after launch. Me, with his yes for each: the product and its price, Apple's 16-day grace period turned on, Family Sharing left off (it cannot be undone), and the address for Apple's messages. Then the listing, the review notes and the privacy answers, which must say purchases are linked to the account. The review notes ask for a new vault if a review runs past 7 days. Phone text that says sync is not sold inside the app changes too.

The web price is $10. If Apple offers $10.00 in the US we use it, otherwise $9.99.

## 10. Limits

- A refund or cancellation is Apple's to give. We only see the result.
- If Apple's messages fail for a week and the phone is never opened, a renewed person loses sync until they open the app.
- Someone holding a copy of another person's signed transaction could move that subscription once every 7 days. It exists on the devices of that Apple Account and in transit to us, and we do not store or log it. The buyer's vault can take it back at once, on the subscription screen. A person who had moved it to a new vault waits 7 days. The holder can repeat this.
- Vaults on one Apple Account can share Cloud Connect by moving the subscription around, or by buying the next month from another vault. Only one of them syncs at a time. Each vault that loses the subscription keeps Cloud Connect for at most 7 days and an hour. There is no fixed limit on how many overlap: review reached five, with a lapse and a new purchase in the middle. The loss is revenue only. Jay accepted this on 2026-12-14: "Two, I agree."

## 11. Tests

A signed message made with a test root: accepted only when every field is ours; each field wrong in turn is refused. The real Apple root refuses the test root's messages. Old message after new. Refund of one month while the next is paid. Refund of the current month with renewal still on, then a web checkout. An old device that bought the subscription, opened daily after a move, with the question declined. Manage billing on a shipped Mac app with both sellers live. Refund, then a late renewal message. Refund, erase, then the old copy from a new vault. Refund of a purchase never stored. Grace period, with a fresh copy of the transaction in the middle of it. A failed payment at each seller, then a purchase at the other. The same transaction twice at once. Move, move again within 7 days, take back, move to a closed account. Seven moves in a row against the real connector server. A purchase sent first by the wrong vault. Paid both ways. Sandbox on day 8, after a move, and with a second test purchase. The shipped Mac page and command line for someone who pays through Apple. Server down after paying, then the app reopened. Every storage method on real Postgres. Then a real sandbox purchase from a TestFlight build against a test server, and the screen at 390px.
