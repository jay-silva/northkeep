# NorthKeep: App Store review notes

> Paste the first section into App Store Connect > App Review Information > Notes.
> The second section is the TestFlight text. Checked against 0.34.0 (build 42).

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
2. Wait 1 to 2 minutes. The phone is deriving the encryption key, which is slow on
   purpose. The app is not frozen. The first unlock takes as long.
3. Follow the recovery secret step, then add, search, edit and delete memories.

Sync and Cloud Connect are optional. Sync stores an encrypted copy of the vault that
we cannot read. Cloud Connect lets the user share chosen memories with AI apps they
already use. Neither is needed to use the app, and the app has no in-app purchase,
price or purchase link. An account that is not enabled for sync sees a message with
a support email address.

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
