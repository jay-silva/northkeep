# NorthKeep: App Store review notes

> Paste the first section into App Store Connect > App Review Information > Notes.
> The second section is the TestFlight text. Draft for the build with in-app subscriptions and deletion;
> check every step on that build before pasting.

## Notes for App Review

NorthKeep is an encrypted notebook for the facts and project notes you want your
AI apps to know. It keeps them in an encrypted database on the phone. There is no
sign-up and no login. The app has no AI chat, no ads, no analytics and no
tracking.

Fastest look: on the first screen, under "Just looking?", tap "Try a demo". It
opens a sample vault of made-up memories with no setup. The demo is read-only and
nothing leaves the phone.

Full use, no Mac needed:

1. On the first screen tap "Start fresh on this phone" and choose any passphrase.
2. Creating the vault takes a few seconds while the phone derives the encryption key.
3. Follow the recovery secret step, then add, search, edit and delete memories.

Sync and Cloud Connect are optional. Sync stores an encrypted copy of the vault that
we cannot read. Cloud Connect lets the user share chosen memories with AI apps they
already use. Neither is needed to use the app.

Subscription: one monthly auto-renewable subscription unlocks Sync and Cloud Connect.
Find it in Settings > Subscription, which also has Restore Purchases and Manage with
Apple. The same service is sold on our website; a person who subscribed there sees it
as active here. A test purchase works for 7 days on one vault. If your review runs
longer, wipe the phone in Settings and start a new vault.

Account deletion: there is no sign-up, but turning on Sync or Cloud Connect stores data on
our servers. Settings > Delete my hosted data erases it. The account closes at once, and
the erase finishes in about an hour. The same screen then shows the date it was deleted.
It does not cancel a subscription, and the app says so.

Permissions: the camera only scans the link code shown by NorthKeep on a Mac. Face ID
is optional and unlocks the vault.

Encryption: standard published algorithms through open-source libraries. The source is
public at github.com/jay-silva/northkeep.

## TestFlight text

Beta App Description:

> NorthKeep keeps the facts and project notes you want your AI apps to know, encrypted
> on your phone. Start fresh here, link the NorthKeep app on your Mac, or try the demo
> with made-up memories. No sign-up, no ads, no tracking.

What to Test:

> Start a vault or link your Mac, add a few memories, and turn on sync if we have
> enabled it for you. Tell us where you got stuck. Use Send Beta Feedback in TestFlight
> or write support@northkeep.ai.

Feedback email: support@northkeep.ai. Privacy policy: https://northkeep.ai/privacy.html
