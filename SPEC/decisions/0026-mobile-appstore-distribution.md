# ADR 0026: Mobile App Store distribution and licensing

Status: Accepted (shipped; TestFlight builds since), dated 2026-07-16; amended 2026-12-01 (ADR 0104 removes mobile Converse and fixes D5) · Live App Store Connect check and EAS App Store submission still pending.

## Context
Track M ships to iOS first, Android later. NorthKeep is AGPL-licensed and sells sync/Cloud Connect on the web; each intersects an App Store rule, so the review posture is decided deliberately.

## Decision
- D1: Build and submit with Expo SDK 55+ (New Architecture), expo-router, and EAS Build / EAS Submit (`apps/mobile/app.config.ts`). Platform choice is ADR 0023.
- D2: No in-app purchase and no in-app steering. The $10/month subscription is bought on northkeep.ai; the app works when the device-secret-derived token is entitled (guideline 3.1.3(b), provided the app stays silent about external purchase).
- D3: Review-risk mitigations for guidelines 4.2 and 2.1: a seeded throwaway demo vault ("Try NorthKeep") plus reviewer notes. (BYOK and on-device Converse chat mitigations were retired when ADR 0104 removed mobile Converse.)
- D4: Licensing: AGPL-3.0-only, relying on Jay being sole copyright holder, with `LICENSE-APPSTORE-EXCEPTION` and contributor CLA/DCO required before public distribution.
- D5: Privacy label (amended 2026-12-01): no telemetry (invariant #5), crash reports off; sync stores ciphertext only (invariant #2). However, `"Data Not Collected"` is inapplicable because the app syncs stored vault blobs and opt-in Cloud Connect shared scopes (`apps/connector-server`). Per `docs/appstore-privacy-label.md` and `legal/PRIVACY.md`, App Store Connect must disclose **User Content: Other User Content** (Yes/Yes), **Identifiers: User ID** (Yes/Yes), and recommended **Usage Data: Product Interaction** (Yes/Yes, `connector_audit`). Age rating no longer needs user-generated AI chat disclosure after ADR 0104.

## Consequences
- Easier: no Apple commission on the subscription; a reviewer without a subscription still finds a working demo vault.
- Harder: the app must stay silent about where to buy; Jay must verify the live App Store Connect nutrition label matches `docs/appstore-privacy-label.md`.
- Limits: compliance claims (3.1.3(b), 4.2/2.1, privacy label, age rating) are confirmed only when a real EAS build clears App Store review.

## Rejected
- In-app purchase; relicensing away from AGPL; Android first; TestFlight-only distribution.

## What leaves the machine
Amended 2026-12-01 (ADR 0104): mobile Converse/BYOK chat is removed. What can leave the phone is strictly (1) client-side-encrypted vault ciphertext + derived token hash to the sync server, (2) opt-in Cloud Connect shared scopes and `connector_audit` activity, and (3) user-sent `mailto:` support drafts.

## Links
Full record: docs/design/adr-0026-mobile-appstore-distribution.md · Label checklist: docs/appstore-privacy-label.md · Related: ADRs 0023, 0025, 0083, 0104
