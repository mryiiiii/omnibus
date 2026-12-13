# PLAN.md — Atomic Loop Engineering Roadmap (20 Tasks / 6 Milestones)

> **Execution Rule**: Execute strictly **ONE** unchecked `- [ ] **Txx**` task per iteration.
> Verify mechanically with `./scripts/verify-gate.sh Txx`, check it off `- [x]`, and append a handoff note to `PROGRESS.md`.

---

## Milestone 1 — Pure Legal Engine & Cooldown Projector (`T01`–`T04`)

- [x] **T01**: Domain Types, Integer-Cents Helpers, Country Legal Profiles & Vitest Scripts
  - Create `app/core/types.ts` (strict integer cents `priceCents`, `MarketLegalProfile`, `PriceObservation`, `Severity`, `VariantStatus`, `ReasonCode`, `EvaluationResult`) and `app/core/profiles.ts` (`FR`, `DE`, `NL`, `BE`, `ES`, `IT`, `PL`, `SE`, `EU_DEFAULT` + `DYNAMIC_FX` tolerance helper).
  - Ensure `package.json` defines `typecheck`, `lint`, `test`, `test:core`, `test:golden`, `test:vault`, `test:webhook`, `test:simulator`, `test:pw` scripts.
  - Add unit tests in `tests/core/profiles.test.ts` verifying FR includes services (`includeServices: true`) and PLN dynamic FX tolerance.
  - **Gate**: `./scripts/verify-gate.sh T01`

- [x] **T02**: Pure Omnibus State Machine (`evaluatePriceTimeline`)
  - Implement `app/core/engine.ts`: ghost-price filter (`ACTIVE` + `ONLINE_STORE` + `availableForSale`), 30-day rolling floor `[t-30d, t)`, progressive wave freeze & break rules, CJEU *Aldi Süd* `maxLegalDiscountPct` & `priceGapCents`, anti-abuse warnings (`EXCESSIVE_PROMO_DURATION`, `EXCESSIVE_PROMO_RATIO_90D`, `SUSPICIOUS_BRIEF_PRICE_SPIKE`, `LAUNCH_OFFER_HIGH_RISK`, `SOLDES_FR_UNDER_30D`, `UNTRACKED_PUBLIC_DISCOUNT_ACTIVE`), `WARMING_UP`, exemptions (`EXEMPT_PERISHABLE`, `EXEMPT_RRP` + `RRP_DISPLAY_UNCONFIRMED`), and `nextSafeDateForTargetCompareAt`.
  - Add focused unit tests in `tests/core/engine.unit.test.ts`.
  - **Gate**: `./scripts/verify-gate.sh T02`

- [x] **T03**: Immutable Golden Oracle Runner (30/30 Scenarios in `fixtures/omnibus.cases.json`)
  - Implement `tests/golden/omnibus.cases.test.ts` loading read-only `fixtures/omnibus.cases.json` and asserting every single expected field (`status`, `severity`, `legalReferencePriceCents`, `maxLegalDiscountPct`, `priceGapCents`, `effectivePriceCents`, `daysOfHistoryObserved`, `reasonCodesInclude`, `reasonCodesExclude`, `nextSafeDateStartsWith`).
  - Refine `app/core/engine.ts` until **30/30** golden scenarios pass with 0 skips.
  - **Gate**: `./scripts/verify-gate.sh T03`

- [x] **T04**: Campaign Collision Detector & Clean-SKU Cooldown Projector
  - Implement `app/core/collision.ts`: `detectCampaignCollisions(catalogHistories, upcomingCampaigns, profile)` projecting how earlier campaigns degrade reference prices for later campaigns (e.g. Singles Day -> Black Friday), plus `findCleanSkusReadyNow(catalogHistories, asOfDate)` (zero drops in past 30d).
  - Add unit tests in `tests/core/collision.test.ts`.
  - **Gate**: `./scripts/verify-gate.sh T04`

---

## Milestone 2 — Tamper-Evident Audit Vault & RFC 3161 TSA (`T05`–`T07`)

- [x] **T05**: Prisma Schema (10 PostgreSQL-Compatible Tables) & Dev Migration
  - Update `prisma/schema.prisma` with: `ShopSettings`, `MarketConfig`, `PriceEvent` (append-only), `DailyAnchor`, `VariantMarketState`, `ExemptionRule`, `AlertAcknowledgement`, `AlignmentBatch`, `AlignmentBatchItem`, `SyncHealth`, and `AuditExport`.
  - Run Prisma generate & migration + schema smoke test in `tests/vault/schema.test.ts`.
  - **Gate**: `./scripts/verify-gate.sh T05`

- [x] **T06**: Append-Only SHA-256 Hash Chain & Vault Integrity Verifier
  - Implement `app/vault/hash-chain.server.ts`: canonical deterministic payload serialization (`CONTRACTS.md`), `appendPriceEvent()` chaining `prevHash -> rowHash`, and `verifyVaultIntegrity(shop, prisma)`.
  - Write tests in `tests/vault/integrity.test.ts` proving valid chains pass and tampering a single historical `priceCents` or `observedAt` fails immediately.
  - **Gate**: `./scripts/verify-gate.sh T06`

- [x] **T07**: Daily Merkle Root Builder & RFC 3161 TSA Anchoring Client
  - Implement `app/vault/rfc3161.server.ts`: binary SHA-256 Merkle tree over daily `PriceEvent.rowHash` entries + ASN.1 DER `TimeStampReq` client with injectable mock transport for offline tests + `anchorDailyVault(shop, date)`.
  - Extend `tests/vault/integrity.test.ts` verifying Merkle root determinism, mocked TSA round-trip, and Merkle mismatch detection.
  - **Gate**: `./scripts/verify-gate.sh T07`

---

## Milestone 3 — Shopify Plumbing, 30-Day Orders Bootstrap & Ingestion (`T08`–`T11`)

- [x] **T08**: Shopify Markets Contextual Pricing Sync & Deduplicated Ledger Writer
  - Implement `app/shopify/catalog-sync.server.ts` using GraphQL `2026-10` `contextualPricing(context: { country })` (`CONTRACTS.md`), parsing decimal strings to integer cents strictly at the boundary, deduplicating unchanged observations, updating `VariantMarketState` & `SyncHealth`.
  - Add unit/mocked-GraphQL tests in `tests/webhooks/catalog-sync.test.ts`.
  - **Gate**: `./scripts/verify-gate.sh T08`

- [x] **T09**: Zero-PII 30-Day Orders Bootstrap & Optional Historical CSV Importer
  - Implement `app/shopify/order-bootstrap.server.ts` querying last 30 days of non-cancelled orders (`CONTRACTS.md`), hashing `orderId`, extracting ZERO buyer PII, and writing `source: "order_bootstrap"` `PriceEvent`s.
  - Implement `app/shopify/csv-history-import.server.ts` for optional ERP historical price CSV import.
  - Add tests in `tests/webhooks/order-bootstrap.test.ts` proving 0 PII fields stored and Day-1 floor detection.
  - **Gate**: `./scripts/verify-gate.sh T09`

- [x] **T10**: Active Public Discounts Scanner, Differential `$app:omnibus` Metafields Sync & Flow Triggers
  - Implement `app/shopify/discounts-scanner.server.ts` classifying `DiscountCodeBasic` (`ALL` vs segment), `DiscountAutomaticBasic`, and excluding BXGY (`CONTRACTS.md`).
  - Implement `app/shopify/metafields-sync.server.ts` batching max 25 `metafieldsSet` writes ONLY when `stateHash !== lastSyncedHash` and `syncMetafields === true`, plus Flow trigger payload emitter.
  - Add tests in `tests/webhooks/discounts-and-metafields.test.ts`.
  - **Gate**: `./scripts/verify-gate.sh T10`

- [x] **T11**: `products/update` Idempotent Webhook & All 3 Mandatory GDPR Webhooks
  - Implement `app/routes/webhooks.products.update.tsx` (HMAC verified, idempotent, updates `SyncHealth.lastWebhookAt`, shadow-mode safe, always HTTP `200`).
  - Implement `webhooks.customers.data_request.tsx`, `webhooks.customers.redact.tsx`, and `webhooks.shop.redact.tsx` (purges all shop rows on `shop/redact`).
  - Add integration tests in `tests/webhooks/ingestion.test.ts` proving idempotent replay, 0 automatic price mutations, and GDPR compliance.
  - **Gate**: `./scripts/verify-gate.sh T11`

---

## Milestone 4 — Admin Dashboard, Health Monitor, Markets FX & Exceptions (`T12`–`T14`)

- [x] **T12**: Main Polaris Dashboard, 3-Step Onboarding, Health Monitor & Graduated Deviations Table
  - Build `app/routes/app._index.tsx`: 3-step onboarding checklist, Collection Health Monitor card (last webhook/Markets sync/RFC 3161 anchor + **"Resynchroniser le catalogue"** action), KPI summary cards, filterable Deviations/Warnings table with gap & `nextSafeDate`, and **"Acquitter avec motif"** modal saving `AlertAcknowledgement`.
  - Add loader/action tests in `tests/routes/dashboard.test.ts`.
  - **Gate**: `./scripts/verify-gate.sh T12`

- [x] **T13**: Shopify Markets & FX Rounding Configuration UI
  - Build `app/routes/app.markets.tsx`: enable/disable EU vs non-EU markets, auto-detect `FIXED` vs `DYNAMIC_FX`, configure `fxRoundingToleranceCents`, `includeServices` (with FR legal lock/warning), `allowProgressiveFreeze`, and `enableSoldesCheck`.
  - Add route tests in `tests/routes/markets.test.ts`.
  - **Gate**: `./scripts/verify-gate.sh T13`

- [x] **T14**: Exceptions Registry & Acknowledgement Audit Trail UI
  - Build `app/routes/app.exceptions.tsx`: bulk-create `ExemptionRule` by Collection/Tag/Variant with mandatory reason (`EXEMPT_PERISHABLE`, `EXEMPT_RRP` + storefront confirmation + source note, `EXEMPT_OUT_OF_SCOPE`), plus read-only `AlertAcknowledgement` history table.
  - Add route tests in `tests/routes/exceptions.test.ts`.
  - **Gate**: `./scripts/verify-gate.sh T14`

---

## Milestone 5 — Simulator, Cooldown Calendar & Opt-In 1-Click Alignment (`T15`–`T17`)

- [x] **T15**: What-If Promo Simulator (Collection/Tag + CSV + Soldes FR + Export Adjusted CSV)
  - Build `app/routes/app.simulator.tsx` executing `evaluatePriceTimeline()` strictly in memory (`dryRun: true`, ZERO `PriceEvent` writes), showing OK/Warning/Deviation summary, gap table with `nextSafeDate`, and 1-click **"Export Adjusted CSV"**.
  - Add tests in `tests/simulator/simulator.test.ts` proving 0 DB writes to `PriceEvent` and accurate Soldes FR & CSV simulation.
  - **Gate**: `./scripts/verify-gate.sh T15`

- [x] **T16**: Campaign Collision & Cooldown Calendar UI
  - Build `app/routes/app.cooldown.tsx`: define 2+ upcoming campaigns to inspect cross-campaign reference degradation, plus **"Clean SKUs Ready Now"** tab (0 drops in last 30 days).
  - Add tests in `tests/simulator/cooldown.test.ts`.
  - **Gate**: `./scripts/verify-gate.sh T16`

- [x] **T17**: Opt-In 1-Click Assisted Alignment & 7-Day Rollback Snapshot
  - Implement `app/shopify/alignment.server.ts` + action endpoints: align `compareAtPrice` to legal 30d floor OR remove non-compliant `compareAtPrice` on merchant-selected variants, persisting `AlignmentBatch` + `AlignmentBatchItem` BEFORE `productVariantsBulkUpdate`, plus 1-click **Rollback** valid for 7 days.
  - Add tests in `tests/simulator/alignment-rollback.test.ts` proving snapshot-before-mutate and exact prior `compareAtPrice` restoration.
  - **Gate**: `./scripts/verify-gate.sh T17`

---

## Milestone 6 — Targeted DGCCRF Audit Export, Digest, Liquid Block & Playwright E2E (`T18`–`T20`)

- [x] **T18**: Targeted DGCCRF Audit Export (CSV + Printable Dossier) & Live Vault Integrity Verifier
  - Build `app/routes/app.audit.tsx`: filter by SKU/Product, Market, and Date Range; generate downloadable CSV (with `rowHash`, `prevHash`, `merkleRoot`) and printable HTML/PDF-ready Regulator Dossier (chronological curve, active public discounts, anonymized order proof count, acknowledgements, RFC 3161 TSA bundle); add live **"Vérifier l'intégrité du coffre-fort"** action.
  - Add tests in `tests/e2e/audit-export.test.ts`.
  - **Gate**: `./scripts/verify-gate.sh T18`

- [x] **T19**: Proactive Weekly Digest Builder & Optional Pure-Liquid Zero-JS Theme App Block
  - Implement `app/shopify/weekly-digest.server.ts` building weekly merchant digest (new deviations, SKUs exiting cooldown, active public discounts, sync health) for Shopify Flow trigger `omnibus_weekly_digest`.
  - Create `extensions/omnibus-price-block/blocks/omnibus-reference-price.liquid` (**strictly zero `<script>` tags**) reading `$app:omnibus` variant metafield.
  - Add tests in `tests/e2e/digest-and-liquid.test.ts` asserting 0 `<script` tags in the Liquid block.
  - **Gate**: `./scripts/verify-gate.sh T19`

- [x] **T20**: Playwright Headless UI Smoke Suite & Final Full-Gate Sign-Off
  - Configure `playwright.config.ts` and `tests/e2e/playwright.smoke.spec.ts` launching the built app (with mocked Shopify auth session in test mode) to verify Dashboard, Markets, Exceptions, Simulator, Cooldown, and Audit routes render with **zero console errors**, zero uncaught page errors, and working core simulation flow.
  - Wire `"test:pw": "playwright test"` in `package.json` and pass full gate.
  - **Gate**: `./scripts/verify-gate.sh all`

---

## Final Exit Criteria
- [ ] All 20 atomic tasks (`T01`–`T20`) checked off above with clean atomic commits.
- [ ] `fixtures/omnibus.cases.json` SHA-256 unchanged; 30/30 golden scenarios passing.
- [ ] `./scripts/verify-gate.sh all` exits `0` (typecheck, lint, Vitest unit/golden/vault/webhook/simulator/e2e, Playwright smoke, and production build).
