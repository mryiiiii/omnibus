# PROGRESS.md — Append-Only Iteration Memory

Each fresh-context loop iteration appends a concise entry (3–6 lines) after passing `./scripts/verify-gate.sh Txx`.
Never delete prior entries; future iterations read the bottom of this file to inherit technical gotchas without context rot.

---

## Template Entry
```markdown
### T00 — Bootstrap Harness
- **Status**: Complete
- **Files**: `.claude/settings.json`, `scripts/verify-gate.sh`, `scripts/loop.sh`, `fixtures/omnibus.cases.json`
- **Gotchas / Decisions**: Oracle SHA-256 locked in `fixtures/.checksums.sha256`. All money values use integer cents.
```

---

### INIT — Loop Engineering Starter Kit v2 Installed
- **Status**: Ready for `T01`
- **Files**: `CLAUDE.md`, `PLAN.md`, `CONTRACTS.md`, `PROGRESS.md`, `fixtures/omnibus.cases.json`, `fixtures/.checksums.sha256`, `.claude/settings.json`, `.claude/hooks/*`, `scripts/verify-gate.sh`, `scripts/loop.sh`
- **Gotchas / Decisions**: Ensure `package.json` wires the exact scripts expected by `scripts/verify-gate.sh` (`typecheck`, `lint`, `test`, `test:core`, `test:golden`, `test:vault`, `test:webhook`, `test:simulator`, `test:pw`, `build`) during `T01`.

### T01 — Domain Types, Cents Helpers, Country Profiles
- **Status**: Complete (`verify-gate.sh T01` exits 0, 10 tests)
- **Files**: `app/core/types.ts`, `app/core/profiles.ts`, `tests/core/profiles.test.ts`, `package.json` (all contract scripts), `tsconfig.json` (strict), `eslint.config.js`, `vitest.config.ts`
- **Decisions**: `toCents` is regex/string-based (no floats); `getProfile(code, overrides)` falls back to `EU_DEFAULT`; PL/SE tolerance = 100 cents (placeholder, tune later). Scripts use `--passWithNoTests` so empty suites pass.
- **Gotchas**: Only typescript/vitest/eslint installed; `react-router`/`@playwright/test` are NOT installed yet (`build`, `test:pw` scripts exist but need deps in T08/T20). Fixtures use `marketCode: "STRICT_EU"` (OMN-07) and `profileOverride`/`options` fields (soldes, exemption) — T02/T03 must map `STRICT_EU` to a non-freeze EU profile (e.g. `getProfile("DE", {allowProgressiveFreeze:false})`) and `PriceObservation` already carries `activePublicDiscountPct`/`hasActiveBxgyOnly`.

### T02 — Pure Omnibus State Machine (`evaluatePriceTimeline`)
- **Status**: Complete (`verify-gate.sh T02` exits 0, 41 core tests; a throwaway run of all 30 golden fixtures also passed — T03 only needs to add the runner `tests/golden/omnibus.cases.test.ts`)
- **Files**: `app/core/engine.ts` (exports `evaluatePriceTimeline`, `EngineOptions`), `tests/core/engine.unit.test.ts`
- **Decisions**: Options carry `productFirstPublishedAt`, `isFrenchSoldes`, `soldesStartDate`, `exemption`. Freeze anchor = 30d floor at first markdown of the wave; single-level ongoing promo holds its reference unbounded (WARNING after 30d), multi-step needs `allowProgressiveFreeze` and ≤ `maxContinuousWaveDays`. `nextSafeDate` = end of last sub-target price + 30d. `WARMING_UP` only when a promo is announced, <30d observed, product older than 30d, no deviation. `LAUNCH_OFFER_HIGH_RISK` forces DEVIATION status (fixture OMN-18).
- **Gotchas**: Runner must call `getProfile(marketCode, profileOverride)` (`STRICT_EU` falls back to EU_DEFAULT) and pass `productFirstPublishedAt` via options. Market filter only applies when both observation and candidate carry `marketCode`.

### T03 — Immutable Golden Oracle Runner
- **Status**: Complete (`verify-gate.sh T03` exits 0; 30/30 scenarios + a count guard = 31 golden tests, 0 skips)
- **Files**: `tests/golden/omnibus.cases.test.ts` (no engine changes needed)
- **Decisions**: Runner reads the fixture with `readFileSync` and uses `describe.each`, mapping `getProfile(marketCode, profileOverride)` and `options` + `productFirstPublishedAt`. It asserts only the `expected` fields each case defines.
- **Gotchas**: The engine from T02 already passed every case, so the new runner was green on first run (no red phase was possible). The count guard fails if the fixture is not exactly 30 cases.

### T04 — Campaign Collision Detector & Clean-SKU Cooldown Projector
- **Status**: Complete (`verify-gate.sh T04` exits 0; 4 new tests in `tests/core/collision.test.ts`, 45 core + 31 golden)
- **Files**: `app/core/collision.ts` (`detectCampaignCollisions`, `findCleanSkusReadyNow`, types `CampaignPlan`/`CampaignCollision`/`CatalogHistories`), `tests/core/collision.test.ts`
- **Decisions**: Collisions call `evaluatePriceTimeline` twice (clean history vs history + synthetic `simulation` promo/restore points of earlier campaigns overlapping the 30d pre-window); base price = last practiced price before later campaign start; promo price = integer floor. One collision per (variant, later campaign), only when reference drops. Clean SKU = ≥1 practiced obs and no price decrease vs previous obs within `[asOf-30d, asOf]`.
- **Gotchas**: `CatalogHistories` is `Record<variantId, PriceObservation[]>` (single market per call; pass pre-filtered histories). Results sorted by variantId; `findCleanSkusReadyNow` returns sorted ids.

### T05 — Prisma Schema & Dev Migration
- **Status**: Complete (`verify-gate.sh T05` exits 0; 16 tests in `tests/vault/schema.test.ts`)
- **Files**: `prisma/schema.prisma` (11 models — PLAN says "10" but lists 11, all created), `prisma/migrations/*_init`, `tests/vault/schema.test.ts`, `package.json` (+`prisma@6`, `@prisma/client@6`)
- **Decisions**: Enums stored as `String` for SQLite/PG portability; no Float columns; `PriceEvent` unique `(shop, seq)` with `prevHash`/`rowHash`; `DailyAnchor` unique `(shop, anchorDate)` with `tsaTokenBase64`; `AlignmentBatch.rollbackExpiresAt` required.
- **Gotchas**: Pinned Prisma 6 (latest is 8 rc). Tests apply migrations to a temp SQLite file via `DATABASE_URL`; run `npx prisma generate` after fresh `npm i`. Append-only isn't DB-enforced — T06 must only expose insert helpers.

### T06 — Append-Only Hash Chain & Vault Integrity Verifier
- **Status**: Complete (`verify-gate.sh T06` exits 0; 7 new tests in `tests/vault/integrity.test.ts`)
- **Files**: `app/vault/hash-chain.server.ts` (`canonicalPayload`, `computeRowHash`, `appendPriceEvent`, `verifyVaultIntegrity`, `GENESIS_HASH`, `PriceEventInput`), `tests/vault/integrity.test.ts`
- **Decisions**: Chain is per shop; append runs in a `$transaction` (read last seq/rowHash, insert). Verifier returns `{valid, checked}` or `{valid:false, brokenAtSeq, reason}` and detects tampered fields, prevHash breaks and seq gaps/deletions. `appendPriceEvent` is the only insert helper — use it for all ledger writes.
- **Gotchas**: Tail truncation (deleting latest rows) is undetectable by the chain alone — T07 daily anchors (eventCount/Merkle root) must cover that. SQLite doesn't serialize concurrent appends beyond the `(shop, seq)` unique constraint; callers may need retry on conflict.

### T07 — Daily Merkle Root Builder & RFC 3161 TSA Client
- **Status**: Complete (`verify-gate.sh T07` exits 0; 12 new tests appended to `tests/vault/integrity.test.ts`, mocked TSA, no network)
- **Files**: `app/vault/rfc3161.server.ts` (`merkleRoot`, `buildTimeStampReq`, `anchorDailyVault(shop, date, prisma, {transport?, tsaUrl?})`, `verifyDailyAnchor`, `TsaTransport`)
- **Decisions**: Leaves = UTC-day `rowHash`es by seq; odd nodes promoted (not duplicated); empty day root = sha256(""). Anchor is idempotent per (shop, date); TSA response only checked for PKIStatus 0/1 (token CMS signature is NOT validated — future work); URL from `RFC3161_TSA_URL`. `verifyDailyAnchor` recomputes root + eventCount, so it also catches tail truncation that T06 can't.
- **Gotchas**: Plan signature lacked `prisma`; added as 3rd arg. Day bucketing uses `observedAt`. Anchor a day only after it ends, or late rows will break verification.

### T08 — Shopify Markets Contextual Pricing Sync & Deduplicated Ledger Writer
- **Status**: Complete (`verify-gate.sh T08` exits 0; 9 tests in `tests/webhooks/catalog-sync.test.ts`, mocked GraphQL)
- **Files**: `app/shopify/catalog-sync.server.ts` (`syncMarketCatalog({shop,countryCode,marketCode,admin,prisma,now?})`, `AdminGraphql` = `(query, vars) => Promise<json>`); build scaffold: `react-router.config.ts`, `vite.config.ts`, `app/root.tsx`, `app/routes.ts`, `app/routes/_index.tsx`, `tsconfig.json` (+`jsx`), react-router/vite deps installed so gate step 6 (`react-router build`) passes.
- **Decisions**: Dedup compares the last `PriceEvent` per (shop, variant, market, channel) on price/compareAt/currency/status/published/available; changes append via `appendPriceEvent` (`source: "catalog_sync"`, ghost filter sets `countsTowardLegalWindow`). `VariantMarketState` upserted with `stateHash` = sha256 of observation only (engine status/severity fields NOT computed here — later tasks must). `SyncHealth.lastCronAt` set on success; failures increment `consecutiveFailures` and rethrow. Variants with null `contextualPricing` are skipped.
- **Gotchas**: Pagination covers products only (variants capped at first 50 per product, as in CONTRACTS). Only the ONLINE_STORE channel is synced (POS not covered). The app scaffold is minimal, not the full Shopify template (no shopify-app-react-router auth yet).

### T09 — Zero-PII 30-Day Orders Bootstrap & Historical CSV Importer
- **Status**: Complete (`verify-gate.sh T09` exits 0; 8 tests in `tests/webhooks/order-bootstrap.test.ts`, mocked GraphQL)
- **Files**: `app/shopify/order-bootstrap.server.ts` (`bootstrapOrders({shop,admin,prisma,now?})`, `ORDERS_BOOTSTRAP_30D`), `app/shopify/csv-history-import.server.ts` (`importPriceHistoryCsv({shop,csv,prisma})`), test file.
- **Decisions**: Event price = net `discountedUnitPriceAfterAllDiscounts`, compareAt null, ACTIVE/published/available (a sale proves practiced); market = shipping `countryCodeV2` (unknown → `EU_DEFAULT`, none → `FR`). `sha256(orderId)` is returned in `orderHashes` only, NOT persisted (no schema column); replay idempotency by (variant, market, source, observedAt, priceCents). Sets `ShopSettings.bootstrapCompletedAt`. CSV cols: `variant_id,market_code,price,[compare_at_price],currency,observed_at`; bad rows go to `errors[{line}]`, rows appended chronologically.
- **Gotchas**: Added `$cursor` to the CONTRACTS query for pagination. `ORDER_BOOTSTRAP_FLOOR_USED` is emitted by the engine from source `order_bootstrap`. T18's "anonymized order proof count" would need a schema column to persist the order hash.

### T10 — Active Public Discounts Scanner, Differential Metafields Sync & Flow Triggers
- **Status**: Complete (`verify-gate.sh T10` exits 0; 10 tests in `tests/webhooks/discounts-and-metafields.test.ts`, mocked GraphQL; red phase confirmed: modules missing)
- **Files**: `app/shopify/discounts-scanner.server.ts` (`scanActiveDiscounts({admin})` → `{discounts, excluded}`; percentage as basis points, amounts as cents), `app/shopify/metafields-sync.server.ts` (`syncMetafields({shop,admin,prisma,syncMetafields,now?})`, `buildFlowTriggerPayload`, `FLOW_DEVIATION_HANDLE`)
- **Decisions**: Only `DiscountCodeBasic`+`DiscountCustomerAll` and `DiscountAutomaticBasic` are kept; segments/customers/BXGY go to `excluded` with a reason. Sync groups `VariantMarketState` by variant (one `compliance_state` metafield with all markets), writes only variants with any `stateHash !== lastSyncedHash` in batches of 25, then sets `lastSyncedHash`. `flowTriggerReceive` (`omnibus_deviation_detected`) fires only for dirty DEVIATION rows after a successful write. userErrors throw, record `SyncHealth.lastError`, and leave hashes unsynced.
- **Gotchas**: No `syncMetafields` column exists in the schema, so it is an explicit argument (default-off; T12/T14 settings must pass it). Flow handle is not in CONTRACTS; `omnibus_weekly_digest` will need its own emitter. `VariantMarketState.status/severity` are only meaningful once a later task has the engine populate them (T08 leaves defaults).

### T11 — `products/update` Idempotent Webhook & 3 Mandatory GDPR Webhooks
- **Status**: Complete (`verify-gate.sh T11` exits 0; 9 tests in `tests/webhooks/ingestion.test.ts`; red phase confirmed: module missing)
- **Files**: `app/shopify/webhooks.server.ts` (`verifyShopifyHmac`, `handleWebhookRequest({request,topic,prisma,secret,now?})`, `purgeShop`), `app/db.server.ts` (Prisma singleton), 4 thin routes `app/routes/webhooks.{products.update,customers.data_request,customers.redact,shop.redact}.tsx`, route entries in `app/routes.ts`.
- **Decisions**: Logic lives in one testable module; routes only pass `SHOPIFY_API_SECRET`. Bad/missing HMAC → 401 (Shopify requirement), everything else → 200 (errors go to `SyncHealth.lastError`). Idempotency is by content (skip if identical to last event) since no webhook-id column exists; events use `source:"webhook"` and the shop's `defaultMarketCode` (payload has no per-market prices; Markets sync stays T08's job). No Admin API calls (shadow mode). GDPR customer topics are no-ops (zero PII stored); `shop/redact` deletes every shop-keyed table in one transaction, including the append-only ledger.
- **Gotchas**: `@shopify/shopify-app-react-router` `authenticate.webhook` isn't installed, so HMAC is verified manually; swap in if the template is added. Currency comes from `MarketConfig`, else `EUR`. Register the webhook topics in `shopify.app.toml` when that file exists.

### T12 — Main Dashboard, 3-Step Onboarding, Health Monitor & Deviations Table
- **Status**: Complete (`verify-gate.sh T12` exits 0; 8 tests in `tests/routes/dashboard.test.ts`; red phase confirmed: module missing)
- **Files**: `app/dashboard.server.ts` (`loadDashboard`, `acknowledgeAlert`, `requestResync`, `adminFromEnv`), `app/routes/app._index.tsx` (loader/action/UI at `/app`, route added to `app/routes.ts`), `tests/routes/dashboard.test.ts`.
- **Decisions**: Logic lives in a `.server` module (testable, kept out of the client bundle). Gap/`nextSafeDate` are computed on load by calling `evaluatePriceTimeline` on each flagged variant's ledger, since `VariantMarketState` doesn't store them. Ack is an upsert on `(shop,variant,market,reason)`, a note is mandatory, and it never touches prices. Resync only appends events via `syncMarketCatalog` and records failures in `SyncHealth`.
- **Gotchas**: Polaris and Shopify auth packages aren't installed, so the UI uses plain semantic HTML and the shop comes from `?shop=` or the `x-shopify-shop-domain` header (swap in `authenticate.admin` and Polaris when the template is added). Resync needs `SHOPIFY_ADMIN_ACCESS_TOKEN`. Playwright isn't set up (T20).

### T13 — Shopify Markets & FX Rounding Configuration UI
- **Status**: Complete (`verify-gate.sh T13` exits 0; 11 tests in `tests/routes/markets.test.ts`; red phase confirmed: module missing)
- **Files**: `app/markets.server.ts` (`loadMarkets`, `saveMarketConfig`, `disableMarket`, `detectFxMode`), `app/routes/app.markets.tsx` (`/app/markets`, route added to `app/routes.ts`), `tests/routes/markets.test.ts`.
- **Decisions**: No schema change: "enabled" = a `MarketConfig` row exists (disable deletes the row, never touches the ledger). `fxMode` is auto-detected from currency (EUR→FIXED, else DYNAMIC_FX); tolerance is forced to 0 on FIXED. FR `includeServices=false` is rejected (legal lock); FR gets warnings if Soldes/progressive freeze are turned off; Soldes check is stored only for FR.
- **Gotchas**: Disabled markets display profile defaults (PL/SE currency default PLN/SEK). Currency is a free 3-letter field, not read from Shopify Markets yet. Plain HTML (no Polaris), shop from `?shop=`, as in T12.

### T14 — Exceptions Registry & Acknowledgement Audit Trail UI
- **Status**: Complete (`verify-gate.sh T14` exits 0; 9 tests in `tests/routes/exceptions.test.ts`; red phase: module missing)
- **Files**: `app/exceptions.server.ts` (`createExemptionRules`, `deleteExemptionRule`, `loadExceptions`), `app/exemption-options.ts` (shared constants), `app/routes/app.exceptions.tsx` (`/app/exceptions`, route added to `app/routes.ts`), test file.
- **Decisions**: Bulk create = upsert per scope id on `(shop,scopeType,scopeId)`, deduped/trimmed; note mandatory; `EXEMPT_RRP` needs `rrpDisplayConfirmed` + source note. Ack history is read-only, newest first. Delete is shop-scoped and never touches ack history or `PriceEvent`.
- **Gotchas**: Constants live in a non-`.server` file because the client bundle can't import `.server` modules (build fails). Rules are stored but the engine does not yet read `ExemptionRule` (no resolver of Collection/Tag → variants); a later task must wire it into `evaluatePriceTimeline` options.exemption. Scope IDs are free text (no Shopify lookup).

### T15 — What-If Promo Simulator (Collection/Tag + CSV + Soldes FR + Export Adjusted CSV)
- **Status**: Complete (`verify-gate.sh T15` exits 0; 8 tests in `tests/simulator/simulator.test.ts`; red phase: module missing)
- **Files**: `app/simulator.server.ts` (`parseSimulationCsv`, `resolveScopeVariants`, `runSimulation`, `exportAdjustedCsv`), `app/routes/app.simulator.tsx` (`/app/simulator`, route added), test file.
- **Decisions**: Dry run = reads `PriceEvent`, calls `evaluatePriceTimeline` in memory with source `simulation`; test asserts the row count is unchanged. Collection/Tag scope resolves to variants via read-only GraphQL; a discount % sets price=current×(1−pct), compareAt=current. Soldes: `soldesStartDate` sets the candidate date + `isFrenchSoldes`. Adjusted CSV aligns compareAt to the legal 30d low for DEVIATION rows (removes it if no reduction remains); export is a `data:` link.
- **Gotchas**: FR progressive freeze legitimately keeps the old reference in a monotone markdown (10000→8000→6000), so fixtures need a price rise to trigger deviations. `nextSafeDate` is null if no later price can restore the compare-at. `ExemptionRule` still isn't read by the simulator (same gap as T14).

### T16 — Campaign Collision & Cooldown Calendar UI
- **Status**: Complete (`verify-gate.sh T16` exits 0; 5 tests in `tests/simulator/cooldown.test.ts`; red phase: module missing)
- **Files**: `app/cooldown.server.ts` (`validateCampaigns`, `loadCooldown`), `app/routes/app.cooldown.tsx` (`/app/cooldown`, route added), test file.
- **Decisions**: Read-only; builds per-variant `PriceEvent` histories for one market and calls the existing pure `detectCampaignCollisions` / `findCleanSkusReadyNow` (app/core/collision.ts). Form takes 2–3 campaigns (≥2 required, integer 1–99%, end > start); "Clean SKUs Ready Now" tab uses `?tab=clean` and is loaded by the loader (0 drops in 30 days).
- **Gotchas**: Campaign names/ids are `C1..C3` per form slot, not persisted. Collisions only appear when a later campaign starts within 30d of an earlier one's window. Plain HTML, shop from `?shop=`; `ExemptionRule` still not read.

### T17 — Opt-In 1-Click Assisted Alignment & 7-Day Rollback Snapshot
- **Status**: Complete (`verify-gate.sh T17` exits 0; 8 tests in `tests/simulator/alignment-rollback.test.ts`; red phase: module missing)
- **Files**: `app/shopify/alignment.server.ts` (`applyAlignment`, `rollbackAlignment`, `listAlignmentBatches`; the only `productVariantsBulkUpdate` caller), `app/routes/app.alignment.tsx` (`/app/alignment`, route added), test file.
- **Decisions**: `confirmed: true` is mandatory. Live price/compareAt are read via GraphQL, snapshotted into `AlignmentBatch`+`Item` (PENDING, expires createdAt+7d), then mutated per product. ALIGN target = `runSimulation` `adjustedCompareAtPriceCents` (30d low, or null if no reduction remains); REMOVE = null. Only `compareAtPrice` is sent, never `price`. Rollback restores the exact snapshot, is shop-scoped, and rejects ROLLED_BACK or past-7d batches (marks EXPIRED).
- **Gotchas**: userErrors leave the item and batch FAILED (a batch with any failure is FAILED and not rollbackable from the UI, though APPLIED items still restore via the API). Items with no compareAt or already compliant are skipped. The ledger isn't appended; the next `products/update` webhook records the change. Plain HTML, shop from `?shop=`.

### T18 — Targeted DGCCRF Audit Export (CSV + Printable Dossier) & Live Vault Integrity Verifier
- **Status**: Complete (`verify-gate.sh T18` exits 0; 7 tests in `tests/e2e/audit-export.test.ts`; red phase confirmed: module missing)
- **Files**: `app/audit.server.ts` (`buildAuditExport`, `verifyVaultAction`), `app/routes/app.audit.tsx` (`/app/audit`, route added; `?download=csv|dossier` streams the file, POST runs "Vérifier l'intégrité du coffre-fort"), test file.
- **Decisions**: CSV adds `merkleRoot` per row from the `DailyAnchor` of the row's UTC day (empty if unanchored); CSV cells starting with `=+-@` are quote-prefixed (formula injection). Dossier is script-free HTML with `@media print`. Every export writes an `AuditExport` row with the CSV sha256. Order proof count = `order_bootstrap` events in scope (zero PII). Integrity check reuses `verifyVaultIntegrity`.
- **Gotchas**: "Active public discounts" come from `VariantMarketState.reasonCodes` (no discount table exists). Acks are filtered by `acknowledgedAt` in range. Integrity check covers the whole shop chain regardless of filters. Under `rtk`, use `rtk proxy npx vitest ...` to see raw failure output.

### T19 — Weekly Digest Builder & Zero-JS Theme App Block
- **Status**: Complete (`verify-gate.sh T19` exits 0; 9 tests in `tests/e2e/digest-and-liquid.test.ts`; red phase: module missing)
- **Files**: `app/shopify/weekly-digest.server.ts` (`buildWeeklyDigest`, `buildDigestPayload`, `sendWeeklyDigest`, `FLOW_WEEKLY_DIGEST_HANDLE`), `extensions/omnibus-price-block/blocks/omnibus-reference-price.liquid`, test file.
- **Decisions**: Read-only, shop-scoped. New deviations = `DEVIATION` states updated in last 7d. Cooldown exit = `findCleanSkusReadyNow(now)` minus the same at `now-7d`. Flow payload is flat and PII-free; reuses `FLOW_TRIGGER_RECEIVE` and throws on `userErrors`. Liquid reads `metafields['$app:omnibus'].compliance_state`, market from `localization.country.iso_code` with `EU_DEFAULT` fallback.
- **Gotchas**: Nothing schedules `sendWeeklyDigest` yet (no cron route; caller must supply `admin`). The extension has no `shopify.extension.toml` yet, so it isn't deployable until one is added. Liquid is only checked statically (no Liquid renderer in tests).

### T20 — Playwright Headless UI Smoke Suite & Final Full-Gate Sign-Off
- **Status**: Complete (`verify-gate.sh all` exits 0; 7 Playwright tests in `tests/e2e/playwright.smoke.spec.ts`). Red phase caveat: spec and config were written together, so the first run was already green (missing `@playwright/test` was the only pre-existing gap).
- **Files**: `playwright.config.ts`, `tests/e2e/playwright.smoke.spec.ts`; added devDeps `@playwright/test`, `@react-router/serve`. `test:pw` script already existed.
- **Decisions**: webServer runs a fresh SQLite (`prisma/pw-smoke.sqlite`) via `prisma migrate deploy`, then `npm run build` + `react-router-serve` on port 3417. "Mocked auth" = the existing `?shop=` param (no real Shopify session exists). Covers Dashboard, Markets, Exceptions, Simulator, Cooldown, Audit with zero console/page errors, plus the CSV simulation flow.
- **Gotchas**: Vitest only includes `*.test.ts`, Playwright only `*.spec.ts`, so they don't collide. The DB file `prisma/pw-smoke.sqlite` is left behind (recreated each run); gitignore it. Alignment route isn't in the smoke list (not requested).

## Review fixes (2026-12-06)
- Evaluated state now persisted (`app/state.server.ts`): catalog sync + products/update refresh `VariantMarketState`; exemptions, publish date and requiresShipping come from new `VariantMeta`.
- Auth: session-token verification + token exchange (`app/auth.server.ts`); `?shop=` no longer trusted (dev bypass `OMNIBUS_INSECURE_DEV_AUTH=1`, refused if `SHOPIFY_API_SECRET` set). Webhook HMAC fails closed on empty secret.
- Vault: append retries seq collisions; anchors bounded by `DailyAnchor.maxSeq`; batched integrity verify; `/cron/daily` anchors yesterday (needs `CRON_SECRET`, `RFC3161_ENABLED=true`).
- UI/logic: dashboard GET filter keeps shop, acknowledges all reason codes, rollback shown for partial batches, EU_DEFAULT skipped on resync, health uses `lastCronAt`; paginated variants/order lines, throttle retry; added app/uninstalled + scopes_update routes, extension toml, .gitignore, .env.example.
- Not done: Polaris UI, Merkle leaf/node domain separation (tests pin plain form), dashboard per-row event loading, bootstrap net-price semantics (needs product decision).
