# CLAUDE.md — Static Engineering Laws & Loop Engineering Protocol (EU Omnibus Vault)

## 1. Project Mission
Build **v0 of a France-first, EU-ready Shopify Back-Office Omnibus Compliance Vault & Promo Simulator** (Art. L. 112-1-1 French Consumer Code, EU Directive 98/6/CE Art. 6bis, CJEU *Aldi Süd* C-330/23).

Core pillars:
1. **100% Deterministic Legal Engine** (ZERO LLM calls, zero hallucination risk, integer minor-unit cents only).
2. **Shadow Mode by Default (Strictly Non-Blocking)**: NEVER silently mutate `price`, `compareAtPrice`, or unpublish products. Inform merchants via 3-tier graduated warnings (`INFO`, `WARNING`, `DEVIATION`), quantified gaps, and actionable recommendations.
3. **Instant Value on Day 1**: Kill the 30-day Cold Start via a zero-PII 30-day Shopify Orders Bootstrap (+ optional CSV history import).
4. **Proactive Planning & Assisted Action**: What-If Promo Simulator, Campaign Collision & Cooldown Calendar, and explicit **opt-in** 1-Click Alignment with mandatory 7-day Rollback Snapshots.
5. **Tamper-Evident Audit Vault (3-Year Retention)**: Append-only SHA-256 hash-chained `PriceEvent` ledger anchored daily via external **RFC 3161 TSA** timestamps, with targeted DGCCRF/regulator exports.

## 2. Stack & Platform Constraints (2026 Shopify Standards)
- **Framework**: `shopify-app-template-react-router` (TypeScript, `strict: true`).
- **Shopify API**: GraphQL Admin API `2026-10` ONLY. **NEVER** use the deprecated REST Admin API.
- **Database**: Prisma (SQLite for local dev, PostgreSQL-compatible schema for production).
- **Testing**: Vitest (unit, golden oracle, cryptographic vault, webhook/simulator integration) + Playwright headless smoke tests for Polaris UI (`T20`).
- **UI**: Shopify Polaris (embedded admin) + optional **pure-Liquid, zero-JavaScript** Online Store 2.0 App Block reading `$app:omnibus` metafields.

## 3. Hard Legal & Architectural Invariants (Regulator-Audited)

### A. Single Pure Evaluation Engine
- Implement one pure, side-effect-free function:
  `evaluatePriceTimeline(history, candidate, profile, options)`
- ZERO database queries, ZERO network requests, ZERO floating-point money math (strict integer `priceCents` / `compareAtPriceCents`).
- Live ingestion (webhooks/cron), What-If Simulation, and Campaign Collision Calendar MUST all call this exact function.

### B. Legal Scope & Country Profiles (`MarketLegalProfile`)
- Primary isolation key: `(shop, variantId, marketCode, channel)` separating `ONLINE_STORE` from `POS`.
- **France (`FR`)**:
  - **Services & digital goods ARE included** (`includeServices: true`). NEVER exempt `requiresShipping === false` on `FR`.
  - `allowProgressiveFreeze: true` bounded to a defined campaign (`maxContinuousWaveDays: 35`).
  - `enableSoldesEligibilityCheck: true` (Art. L. 310-3 Code de commerce: product offered >= 30 days before Soldes start).
- **Other EU Markets (`DE`, `NL`, `BE`, `ES`, `IT`, `PL`, `SE`, `EU_DEFAULT`)**:
  - Driven by `MarketLegalProfile` (`includeServices`, `allowProgressiveFreeze`, `fxMode: "FIXED" | "DYNAMIC_FX"`, `fxRoundingToleranceCents`).
  - For `DYNAMIC_FX` markets (PLN, SEK, DKK, RON), ignore price drift within `fxRoundingToleranceCents` so daily FX movement NEVER creates false alerts.

### C. Ghost-Price Filter (Only *Practiced* Prices Count)
- A `PriceEvent` enters the legal 30-day window ONLY if ALL three hold:
  1. `productStatus === "ACTIVE"`
  2. `publishedOnOnlineStore === true`
  3. `availableForSale === true`
- Non-qualifying events are still logged with `countsTowardLegalWindow = false` and emit `GHOST_PRICE_IGNORED` (`INFO`) when relevant.

### D. Aldi Süd, Progressive Waves & Anti-Abuse Warnings
- **Aldi Süd (C-330/23)**:
  - `maxLegalDiscountPct = Math.floor((1 - effectivePriceCents / legalReferencePriceCents) * 100)`.
  - `compareAtPriceCents > legalReferencePriceCents` -> `DEVIATION` (`COMPARE_AT_EXCEEDS_30D_LOW`) + `priceGapCents` + `nextSafeDateForTargetCompareAt`.
  - `effectivePriceCents >= legalReferencePriceCents` while announcing a discount -> `DEVIATION` (`NO_REAL_REDUCTION`).
- **Progressive Markdown Freeze**: holds ONLY while `effectivePriceCents <= waveLowestPriceCents` without interruption (a 24h return to normal or an upward tick breaks the wave -> `PROGRESSIVE_WAVE_BROKEN`).
- **Anti-Abuse (Art. L. 121-2)**:
  - `EXCESSIVE_PROMO_DURATION` (`WARNING`): continuous promo `> 30 days`.
  - `EXCESSIVE_PROMO_RATIO_90D` (`WARNING`): on promo `> 50%` of the last 90 days.
  - `SUSPICIOUS_BRIEF_PRICE_SPIKE` (`WARNING`): higher price practiced `< 24 hours` before a drop.
  - `LAUNCH_OFFER_HIGH_RISK`: discount announced when product published `< 30 days` with no prior practiced price.
- **Discounts**: Public `DiscountCodeBasic` (`customerSelection: ALL`) / `DiscountAutomaticBasic` -> `UNTRACKED_PUBLIC_DISCOUNT_ACTIVE` (`WARNING`) or net effective price. Personalized segments & BXGY offers are excluded.

### E. Non-Blocking Shadow Mode, Exemptions & Opt-In Alignment
- Webhooks & crons NEVER mutate Shopify prices (`productVariantsBulkUpdate` is strictly forbidden outside explicit opt-in alignment).
- Exemptions separate `EXEMPT_PERISHABLE`, `EXEMPT_RRP` (warns `RRP_DISPLAY_UNCONFIRMED` unless non-ambiguous display confirmed), and `EXEMPT_OUT_OF_SCOPE`. Keep recording `PriceEvent` even when exempt.
- **1-Click Alignment (Opt-In Only)**: MUST save `AlignmentBatch` + `AlignmentBatchItem` rollback snapshot BEFORE mutating Shopify; 1-click rollback valid for 7 days.

### F. Tamper-Evident Vault, Zero PII & Efficiency
- `PriceEvent` is strictly append-only (`rowHash = SHA256(prevHash | canonicalPayload)`).
- Daily Merkle Root anchored externally via RFC 3161 TSA (`DailyAnchor`).
- 30-Day Orders Bootstrap extracts **ZERO customer PII** (only `variantId`, `countryCodeV2`, `netUnitPriceCents`, `discountCodes`, `createdAt`, `sha256(orderId)`).
- Differential `metafieldsSet` (batched max 25) ONLY when `stateHash !== lastSyncedHash`.
- Wire all 3 mandatory GDPR webhooks (`customers/data_request`, `customers/redact`, `shop/redact`).

## 4. Mechanical Loop Engineering Rules (Enforced by Hooks & `verify-gate.sh`)
This repo runs a **true loop-engineering harness**:
- **Immutable Files (blocked by `.claude/settings.json` hooks)**: `fixtures/omnibus.cases.json`, `fixtures/.checksums.sha256`, `scripts/verify-gate.sh`, `scripts/loop.sh`, `.claude/settings.json`, `.claude/hooks/*`.
- **One Atomic Task Per Iteration**: Execute strictly ONE unchecked task (`T01`–`T20`) from `PLAN.md`.
- **TDD First**: Write failing tests first, verify failure, implement minimal code, run `./scripts/verify-gate.sh Txx`.
- **Handoff Memory**: Update `PLAN.md` (`[x]`) and append a concise summary to `PROGRESS.md` before finishing your turn.
- **Anti-Cheating (mechanically blocked)**: ZERO `.skip`, `.only`, `.todo`, `@ts-ignore`, `@ts-expect-error`, `: any`, `as any`, `parseFloat` in `app/core`, or REST Admin API URLs.
- **Circuit Breaker**: If the exact same failure repeats 3 times, write `BLOCKER.md` and stop immediately.
