# NorthKeep for iPhone: App Store checklist

> State read from App Store Connect on 2026-12-14. Bundle `com.silvapeak.northkeep`,
> newest build 42 (0.34.0), which expires 2027-03-06. Not legal advice.

## External TestFlight

- The "Design Partners" public link exists (limit 25) but takes no testers: its builds
  (8, 9 and 17) expired in October. Build 42 is ready to send for Beta App Review.
- The beta description and review notes in App Store Connect still describe Converse
  and masking, which the app no longer has. Replace them with the text in
  `appstore-review-notes.md` before sending a build.

## App Store listing: empty today

- Name: the record is still "NorthKeep (94730e)". Try to claim "NorthKeep".
- Subtitle, description, keywords, category, copyright, support URL, privacy policy URL.
- Screenshots, taken from the demo or a made-up vault.
- App Privacy answers (`appstore-privacy-label.md`) and age rating
  (`appstore-age-rating.md`).
- Review notes (`appstore-review-notes.md`).

## Decisions and gaps before a public release

1. **Payment basis.** Decided: the subscription is also sold inside the app (ADR 0110).
   Still needed: the paid apps agreement, bank and tax details, the product and price, the
   address for Apple's messages, and one real test purchase from TestFlight.
2. **Deleting hosted data.** Built: Settings > Delete my hosted data (ADR 0107).
3. **License exception.** `LICENSE-APPSTORE-EXCEPTION` is a draft pending counsel.
4. **Export compliance.** `app.config.ts` says to confirm the open-source basis with
   export counsel before a public release.

## Mac

The Mac app stays a notarized download. Connect writes other apps' settings files (for
example `~/.cursor/mcp.json`) and those apps start NorthKeep themselves. The Mac App Store
requires the sandbox, which blocks both.
