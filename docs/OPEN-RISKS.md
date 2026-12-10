# Open risks

Open questions where a record contradicts itself, contradicts the code, or still awaits Jay's physical-device / App Store Connect verification. None is resolved by prose alone; update alongside the code or human verification that closes it. Updated 2026-12-01 alongside ADR 0104.

## Needs Jay's physical-device or App Store Connect verification

- **ADR 0026, App Store Connect live label check:** ADR 0026 D5 and `docs/appstore-privacy-label.md` are now aligned with `legal/PRIVACY.md` (no `"Data Not Collected"`, mobile Converse/chat removed by ADR 0104). Remaining human ops step: Jay verifies the live App Store Connect nutrition label matches `docs/appstore-privacy-label.md` (`Other User Content`, `User ID`, and recommended `Product Interaction`) before public App Store submission.
- **ADRs 0023 & 0024, remaining physical iPhone checks & sign-off:** Both ADRs are reconciled with the code (`byte-exact.test.ts` passes 34/34 in Node; ADR 0024 desktop offline QR renderer is implemented in `apps/web`, passed its Invariant #3 code-level review, and end-to-end camera scan + vault unlock/pull from the desktop QR was verified on Jay's physical iPhone on 2026-12-09). Remaining human/device steps before public App Store release: verify RN crypto bindings edge cases, `.tmp`/`.bak` recovery, `expo-secure-store` (`WHEN_UNLOCKED_THIS_DEVICE_ONLY` backup exclusion and `requireAuthentication` biometric denial/re-enrollment paths) on a physical iPhone, and record formal mobile sign-off in `docs/evidence/` (plus `NLTagger` eval in `apps/mobile/app/model-eval.tsx` if that diagnostic screen is kept).

## Re-checked and still accurate

- **ADR 0039:** "two machines editing before sync still lose one side" holds only for accounts still on legacy v1 whole-vault sync; accounts upgraded to ADR 0103 Delta Sync (v2) merge concurrent edits per entry and field. ADR 0063 guards cloud project writes, not v1 vault sync.

## Already fixed (dropped)

- ADR 0049: D1 and D7 reconciled with `docs/design/adr-0049-local-search-controls.md:47-49` (embedding warmer exception); `"Open:"` dropped.
- ADR 0025: mobile Converse, BYOK, and on-device chat redaction superseded by ADR 0104 (with only `NLTagger` diagnostic noted if `model-eval.tsx` stays).
- ADR 0019 & ADR 0020: verified code/review/test verdicts recorded (`crypto.test.ts`, `crypto-review.test.ts`, `encryption.test.ts`, `c3-property.test.ts`, `security-review-2026-10.test.ts`, and ADR 0061 `code-r2-recheck.md` CLEARED).
- ADR 0042: states the byte limit (2048, then 4096, 4608 since ADR 0089).
- ADR 0050: D4 says every row in the group is applied, including the semantic row a review found.
- ADR 0059: D2 names the AWS exact-length exception.
- ADR 0061: no decisions listed as pending.
- ADR 0018: notes that its ADR 0019 citation landed as 0024.
- ADR 0011: catalog moved to `packages/models/src/catalog.ts` (concierge routing retired under ADR 0104).
- ADR 0017: says later ADRs added outbound hosts.

When an item is resolved, delete or close it here in the same pull request.
