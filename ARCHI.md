+========================================================================================+
|                                    SHOPIFY PLATFORM                                    |
|  +---------------------+  +-----------------------+  +-------------------+  +--------+ |
|  | Webhooks (HMAC)     |  | GraphQL Admin 2026-10 |  | Storefront OS 2.0 |  | Flow   | |
|  | - products/update   |  | - contextualPricing   |  | Pure-Liquid Block |  | Events | |
|  | - GDPR (3 topics)   |  | - orders (30d, 0 PII) |  | (0 JS, 0 network) |  | Alerts | |
|  +----------+----------+  | - discountNodes       |  | reads $app:omnibus|  +---+----+ |
|             |             | - metafieldsSet       |  +---------+---------+      ^      |
|             |             | - variantsBulkUpdate* |            ^                |      |
|             |             +-----------+-----------+            |                |      |
+=============|=========================|========================|================|======+
              v  (HMAC)                 | (Read / Opt-In Write)  ^ (Metafields)   | (Flow)
+=============|=========================|========================|================|======+
|             v                         v                        |                |      |
|  +-------------------------------------------------------------+----------------+---+  |
|  | INGESTION & EGRESS LAYER (app/shopify/* & app/routes/webhooks.*)                 |  |
|  | - Idempotent Webhook Handler          - 30d Orders Bootstrap (0 PII, SHA-256 ID) |  |
|  | - Daily Markets & FX Cron Sync        - Public Discounts Scanner (no BXGY / VIP) |  |
|  | - Differential Metafield Sync (<=25)  - Opt-In 1-Click Align* + 7-Day Rollback   |  |
|  +----------------------+--------------------------------------+--------------------+  |
|                         v (Integer Cents at API Boundary)      ^ (Metafields / Flow)   |
|  +-------------------------------------------------------------+--------------------+  |
|  | PURE DETERMINISTIC LEGAL ENGINE (app/core/ -- 0% LLM, 0 DB/Net, Integer Cents)   |  |
|  | evaluatePriceTimeline(history, candidate, MarketLegalProfile, options)           |  |
|  |  1. Ghost-Price Filter   : ACTIVE + ONLINE_STORE + availableForSale ONLY         |  |
|  |  2. Scope & FX Isolation : (shop, variant, market, channel) + Dynamic FX Drift   |  |
|  |  3. Legal Core           : 30d Floor + Progressive Freeze + CJEU Aldi Sud Max %  |  |
|  |  4. Anti-Abuse (L.121-2) : >30d Wave, >50%/90d, <24h Spike, Launch, Soldes 30d   |  |
|  |  5. Cooldown Projector   : nextSafeDate + Campaign Collisions + Clean SKUs Now   |  |
|  +-------------------+-----------------------------------------+--------------------+  |
|                      v (Persist State & Ledger)                ^ (Dry-Run Sim: 0 DB)   |
|  +---------------------------------------+   +-----------------+--------------------+  |
|  | TAMPER-EVIDENT VAULT & DB (Prisma)    |   | EMBEDDED POLARIS ADMIN UI (/app/*)   |  |
|  | [Append-Only Ledger -- 3yr Retention] |   | - /app            Dashboard, Health  |  |
|  | * PriceEvent (SHA-256 hash chain)     |   |                   & Graduated Alerts |  |
|  | * DailyAnchor (Merkle + RFC 3161)     |   | - /app/markets    EU Markets & FX    |  |
|  | [State, Config & Safety Tables]       |<->| - /app/exceptions Perishable / RRP   |  |
|  | * VariantMarketState (stateHash)      |   | - /app/simulator  What-If (CSV/Coll) |  |
|  | * ShopSettings / MarketConfig         |   | - /app/cooldown   Collisions / Ready |  |
|  | * ExemptionRule / AlertAck / Health   |   | - /app/audit      DGCCRF Export &    |  |
|  | * AlignmentBatch + Items (7d Undo)    |   |                   Integrity Verifier |  |
|  | * AuditExport                         |   | * 1-Click Opt-In Align* (+ 7d Undo)  |  |
|  +-------------------+-------------------+   +--------------------------------------+  |
+======================|=================================================================+
                       | Daily Merkle Root (ASN.1 DER TimeStampReq)
                       v
       +-------------------------------+
       |    EXTERNAL RFC 3161 TSA      |
       |  (freetsa.org / eIDAS Prod)   |
       |  Returns signed TSA Token     |
       +-------------------------------+

* variantsBulkUpdate is strictly opt-in (merchant-triggered after saving a 7-day
  AlignmentBatch rollback snapshot); never called automatically in Shadow Mode.