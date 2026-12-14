# Design record: ADR 0110, subscribing inside the iPhone app

Status: Proposed. Nothing is built.

## 1. What the person sees

When sync or Cloud Connect needs a subscription, the phone shows a subscription screen in place of today's dead end. Settings has the same screen. It shows:

- the name, what it includes, that it renews every month, and the full price as the App Store reports it for their country;
- Subscribe, Restore Purchases, and links to the terms and the privacy policy;
- once paid: who sold it (Apple or the web), the date it renews or ends, and how to manage it. Apple ones open Apple's own page. Web ones say "Manage this on the Mac app or the web", with no link or price.

Subscribe appears only with a vault unlocked on this phone, after the server has said the account is not already paid. If the server cannot be reached, the screen says so and offers no purchase.

## 2. Buying

1. The phone asks the sync server for a purchase id. `POST /api/apple/purchase-id`, gated by the bearer token. The server returns the account's random UUID, making it once.
2. The phone buys the product with that id as Apple's `appAccountToken`.
3. The phone sends Apple's signed transaction to `POST /api/apple/transaction`, gated by the bearer token and by Apple's signature.
4. Only when the server has stored it does the phone tell Apple the purchase is finished. Until then Apple hands the same transaction back at every launch, so a lost connection cannot lose a paid purchase.

The phone also sends the current entitlement at launch, so a renewal message our server missed is repaired the next time the app opens.

## 3. The server

Two new tables, only added to:

- `apple_purchase_ids`: `purchase_id` uuid primary key, `token_hash` unique.
- `apple_subscriptions`: `original_transaction_id` primary key, `token_hash`, `status`, `expires_at`, `signed_at`, `environment`, `first_seen_at`, `moved_at`.

Every signed message is checked the same way: the certificate chain ends at Apple's root, which ships in our code; the bundle id, app id and product id are ours; the environment is Production or Sandbox. Anything else is refused and nothing is stored.

A message changes a row only if its signed date is newer than the one stored, because Apple's messages can arrive out of order.

Paid means: expiry, or the end of Apple's grace period, is in the future, and it has not been refunded or revoked. `subscriptionActive` becomes "Stripe says paid, or Apple does". Sync, Cloud Connect proofs and the status route all read that one function.

`POST /api/apple/notifications` takes Apple's messages. Gate: Apple's signature, checked before any read or write. It updates a row that exists. For an unknown subscription it looks up the purchase id, and stores a row only when that names an account; otherwise it answers 200 and stores nothing, and the phone sends the transaction later. A storage failure answers 500. Apple then tries again five times over about a week.

All three routes answer 404 unless the server is configured for Apple billing. Part of the settings present stops the server at start. Self-hosted servers have none.

## 4. Restoring and moving

A transaction whose subscription is stored under the caller changes nothing but its dates. One stored under another account is a move: the person has a new vault and the same Apple ID. The phone asks first, "Use this subscription for this vault? The other vault will stop syncing." The server then moves it in one statement, unless it moved in the last 24 hours or the caller's account is closed (ADR 0107). The purchase id from the first purchase does not matter after that; messages follow the subscription.

## 5. Two ways to pay

- Already paid on the web: no Subscribe button.
- Already paid through Apple: `createCheckout` refuses, as it does today for a live Stripe subscription.
- Both at once, from two devices in the same moment: both are stored and both are shown, with how to cancel each. Nothing is refunded automatically.

## 6. Test purchases

Builds from TestFlight, and Apple's reviewers, buy in Apple's sandbox against our live server, at no charge. A sandbox row pays for at most 7 days from the first one the account ever used. It is never counted as revenue, and never blocks a real purchase.

## 7. Deleting hosted data (ADR 0107)

The deletion screen says that Apple keeps billing until the person cancels, and opens Apple's page for it. The purchase id and subscription rows are removed when the subscription has ended, or with the erase if there is none. A closed account cannot buy, restore or receive a move.

## 8. New parts

- Phone: `expo-iap`, which calls Apple's StoreKit. It also offers a hosted checking service. We do not use it, and a test fails if the app calls it.
- Server: `@apple/app-store-server-library`, for signature checks only, with its online certificate check off.

## 9. Before it can be sold

Jay: the paid apps terms, bank and tax details, and the small business program, all on his personal developer account. He moves the account to Silva Peak Labs LLC after launch. Me, with his yes for each: the product and its price, and the address for Apple's messages. Then the listing, the review notes and the privacy answers, which must say purchases are linked to the account.

The web price is $10. If Apple offers $10.00 in the US we use it, otherwise $9.99.

## 10. Limits

- A refund or cancellation is Apple's to give. We only see the result.
- If Apple's messages fail for a week and the phone is never opened, a renewed person loses sync until they open the app.
- Someone holding a copy of another person's signed transaction could move that subscription. It exists on that phone and in transit to us, and we do not store or log it. The owner can take it back after a day.

## 11. Tests

A signed message made with a test root: accepted only when every field is ours; each field wrong in turn is refused. The real Apple root refuses the test root's messages. Old message after new. Refund, then a late renewal message. Grace period. The same transaction twice at once. Move, move again within a day, move to a closed account. Paid both ways. Sandbox on day 8. Server down after paying, then the app reopened. Every storage method on real Postgres. Then a real sandbox purchase from a TestFlight build against a test server, and the screen at 390px.
