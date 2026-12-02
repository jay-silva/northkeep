# ADR 0025: Mobile on-device models (private chat and Tier-2 redaction)

Status: **Superseded by ADR 0104 (2026-12-01)** for mobile Converse, BYOK, and on-device chat redaction. Dated 2026-07-16; Apple FM NER was replaced on 2026-07-21 by iOS `NLTagger` (`apps/mobile/src/lib/nltagger-ner.ts`) and per-kind NER adapters (`packages/platform-mobile/src/local-model/per-kind-ner.ts`), leaving only the `NLTagger` diagnostic screen (`apps/mobile/app/model-eval.tsx`) if retained — which remains untested on a physical iPhone.

## Context
Mobile originally needed an on-phone model for airplane-mode private chat and Tier-2 redaction in cloud Converse. Without an on-device model, the phone offered Tier-1 as its floor under invariant #6.

## Decision
- D1: A `LocalModel` interface (`generateText`, `generateStructured`, `isReady`) with `AppleFMModel` (`@react-native-ai/apple`, iOS 26+ on iPhone 15 Pro+) and `LlamaRnModel` (llama.rn GGUF fallback, de-linked 2026-07-17 to an import-free stub). On 2026-07-21, `nltagger-ner.ts` replaced Apple FM NER with built-in iOS `NLTagger` for name spans.
- D2: When no model was available, Tier-1 stayed the floor behind a loud degradation banner.
- D3: Tier-2-on-phone was gated by the seeded-secrets leak corpus (`evaluateNer` in `packages/redact/src/eval.ts`), selecting Parity, Near ("beta"), or Poor (no redaction).
- D4: Private chat ran retrieval and generation locally (tier 0); superseded by ADR 0104 removing mobile Converse.
- D5: On-device embeddings stayed disposable cache keyed by `(memory_id, model)` (invariant #4).

## Consequences
- Superseded: mobile Converse (`converse.tsx`, `local-provider.ts`, `redaction-tier.ts`, `ner-degrade.ts`) is removed by ADR 0104, eliminating mobile chat egress and Tier-2 chat redaction claims.
- Remaining diagnostic: `apps/mobile/app/model-eval.tsx` runs `evaluateNer` with `NLTagger` on-device if retained; physical-iPhone numbers have not been logged in `docs/evidence/`.

## Rejected
- Cloud model for everything; shipping unmeasured Tier-2-on-phone.

## What leaves the machine
Superseded by ADR 0104: mobile Converse chat and BYOK cloud egress no longer exist. `NLTagger` runs strictly on-device.

## Links
Full record: docs/design/adr-0025-mobile-on-device-models.md · Related: ADR 0023 · Superseded by: ADR 0104
