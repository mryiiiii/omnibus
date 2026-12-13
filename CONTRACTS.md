# CONTRACTS.md — Pinned External Schemas & API Contracts (EU Omnibus Vault)

Use these exact schemas, script names, and GraphQL `2026-10` queries/mutations. NEVER fall back to deprecated REST endpoints or guess field names.

---

## 0. Required `package.json` Scripts Contract (Used by `scripts/verify-gate.sh`)

Ensure `package.json` defines these exact script names during `T01`:
```json
{
  "scripts": {
    "typecheck": "tsc --noEmit",
    "lint": "eslint .",
    "test": "vitest run",
    "test:core": "vitest run tests/core",
    "test:golden": "vitest run tests/golden",
    "test:vault": "vitest run tests/vault",
    "test:webhook": "vitest run tests/webhooks",
    "test:simulator": "vitest run tests/simulator",
    "test:e2e": "vitest run tests/e2e",
    "test:pw": "playwright test",
    "build": "react-router build"
  }
}
```

---

## 1. Core Pure Engine Contract (`app/core/engine.ts`)

```ts
export type Severity = "INFO" | "WARNING" | "DEVIATION";

export type VariantStatus =
  | "NORMAL"
  | "PROMO_WAVE"
  | "DEVIATION"
  | "EXEMPT"
  | "WARMING_UP";

export type ReasonCode =
  // INFO
  | "WARMING_UP"
  | "SILENT_PRICE_DROP"
  | "EXEMPT_PERISHABLE"
  | "EXEMPT_RRP"
  | "EXEMPT_OUT_OF_SCOPE"
  | "GHOST_PRICE_IGNORED"
  | "FX_DRIFT_WITHIN_TOLERANCE"
  | "PROGRESSIVE_FREEZE_ACTIVE"
  | "ORDER_BOOTSTRAP_FLOOR_USED"
  // WARNING (Art. L. 121-2 / operational risk)
  | "EXCESSIVE_PROMO_DURATION"
  | "EXCESSIVE_PROMO_RATIO_90D"
  | "UNTRACKED_PUBLIC_DISCOUNT_ACTIVE"
  | "LAUNCH_OFFER_HIGH_RISK"
  | "SUSPICIOUS_BRIEF_PRICE_SPIKE"
  | "SOLDES_FR_UNDER_30D"
  | "RRP_DISPLAY_UNCONFIRMED"
  // DEVIATION (Art. L. 112-1-1 / CJEU Aldi Süd)
  | "COMPARE_AT_EXCEEDS_30D_LOW"
  | "NO_REAL_REDUCTION"
  | "PROGRESSIVE_WAVE_BROKEN"
  | "DISCOUNT_PCT_EXCEEDS_LEGAL_MAX";
```

### Engine Output Shape (`EvaluationResult`)
```json
{
  "status": "DEVIATION",
  "severity": "DEVIATION",
  "legalReferencePriceCents": 7000,
  "windowLowest30dCents": 7000,
  "frozenReferencePriceCents": null,
  "effectivePriceCents": 6000,
  "compareAtPriceCents": 10000,
  "priceGapCents": 3000,
  "displayedDiscountPct": 40,
  "maxLegalDiscountPct": 14,
  "triggeringEventAt": "2026-11-11T09:00:00.000Z",
  "nextSafeDateForTargetCompareAt": "2026-12-12T00:00:00.000Z",
  "daysOfHistoryObserved": 30,
  "reasonCodes": ["COMPARE_AT_EXCEEDS_30D_LOW", "DISCOUNT_PCT_EXCEEDS_LEGAL_MAX"],
  "recommendation": "Align compareAtPrice to 70.00 EUR (max -14%) or wait until 2026-12-12."
}
```

---

## 2. Shopify GraphQL Admin API (`2026-10`) — Contextual Pricing & Availability

```graphql
query FetchMarketCatalogPrices($cursor: String, $country: CountryCode!) {
  products(first: 50, after: $cursor) {
    pageInfo {
      hasNextPage
      endCursor
    }
    nodes {
      id
      status
      publishedAt
      tags
      variants(first: 50) {
        nodes {
          id
          sku
          availableForSale
          inventoryItem {
            requiresShipping
          }
          contextualPricing(context: { country: $country }) {
            price {
              amount
              currencyCode
            }
            compareAtPrice {
              amount
              currencyCode
            }
          }
        }
      }
    }
  }
}
```

---

## 3. 30-Day Orders Bootstrap Query (Zero Customer PII)

```graphql
query OrdersBootstrap30d($queryFilter: String!) {
  orders(first: 100, query: $queryFilter) {
    edges {
      node {
        id
        createdAt
        cancelledAt
        currencyCode
        presentmentCurrencyCode
        discountCodes
        shippingAddress {
          countryCodeV2
        }
        lineItems(first: 50) {
          nodes {
            quantity
            variant {
              id
            }
            originalUnitPriceSet {
              presentmentMoney {
                amount
                currencyCode
              }
            }
            discountedUnitPriceAfterAllDiscountsSet {
              presentmentMoney {
                amount
                currencyCode
              }
            }
          }
        }
      }
    }
  }
}
```

**Strict PII Rule**: Immediately hash `node.id` (`sha256`), read ONLY `shippingAddress.countryCodeV2`, and discard the raw payload. NEVER query `customer`, `email`, `phone`, or street lines.

---

## 4. Active Public Discounts Scanner (`discountNodes`)

```graphql
query ActiveDiscountsScan($cursor: String) {
  discountNodes(first: 50, after: $cursor, query: "status:active") {
    pageInfo {
      hasNextPage
      endCursor
    }
    nodes {
      id
      discount {
        __typename
        ... on DiscountCodeBasic {
          title
          startsAt
          endsAt
          customerSelection {
            __typename
            ... on DiscountCustomerAll {
              allCustomers
            }
          }
          customerGets {
            value {
              __typename
              ... on DiscountPercentage {
                percentage
              }
              ... on DiscountAmount {
                amount {
                  amount
                  currencyCode
                }
              }
            }
          }
        }
        ... on DiscountAutomaticBasic {
          title
          startsAt
          endsAt
          customerGets {
            value {
              __typename
              ... on DiscountPercentage {
                percentage
              }
              ... on DiscountAmount {
                amount {
                  amount
                  currencyCode
                }
              }
            }
          }
        }
        ... on DiscountCodeBxgy {
          title
        }
        ... on DiscountAutomaticBxgy {
          title
        }
      }
    }
  }
}
```

---

## 5. Differential Metafields Sync (`metafieldsSet`, max 25 per batch)

```graphql
mutation SyncOmnibusMetafields($metafields: [MetafieldsSetInput!]!) {
  metafieldsSet(metafields: $metafields) {
    metafields {
      id
      key
      namespace
      updatedAt
    }
    userErrors {
      field
      message
      code
    }
  }
}
```

### Variant Metafield JSON Contract (`namespace: "$app:omnibus"`, `key: "compliance_state"`, `type: "json"`)
```json
{
  "version": 1,
  "markets": {
    "FR": {
      "status": "PROMO_WAVE",
      "severity": "INFO",
      "currency": "EUR",
      "lowestPrice30dCents": 7000,
      "lowestPrice30dFormatted": "70,00 €",
      "maxLegalDiscountPct": 14,
      "daysObserved": 30,
      "isCompliant": true,
      "updatedAt": "2026-11-27T08:00:00.000Z"
    }
  }
}
```

---

## 6. Opt-In 1-Click Assisted Alignment & Rollback (`productVariantsBulkUpdate`)

Executed ONLY when explicitly confirmed by the merchant AFTER persisting `AlignmentBatch` rollback snapshot:

```graphql
mutation AssistedCompareAtAlign(
  $productId: ID!
  $variants: [ProductVariantsBulkInput!]!
) {
  productVariantsBulkUpdate(productId: $productId, variants: $variants) {
    productVariants {
      id
      price
      compareAtPrice
    }
    userErrors {
      field
      message
    }
  }
}
```

---

## 7. Tamper-Evident Vault Hash Chain & RFC 3161 TSA Contract

```text
canonical = [
  seq,
  shop,
  variantId,
  marketCode,
  channel,
  priceCents,
  compareAtPriceCents ?? "null",
  currency,
  productStatus,
  publishedOnOnlineStore ? "1" : "0",
  availableForSale ? "1" : "0",
  countsTowardLegalWindow ? "1" : "0",
  source,
  observedAt.toISOString()
].join("|")

rowHash = SHA256(prevHash + "|" + canonical)
```
*(Genesis row uses `prevHash = "GENESIS"`.)*

- Daily Merkle Root anchored via RFC 3161 `TimeStampReq` (`Content-Type: application/timestamp-query`) to `process.env.RFC3161_TSA_URL`, storing DER `TimeStampResp` base64 in `DailyAnchor.tsaTokenBase64`.

---

## 8. Pure-Liquid Zero-JS Theme App Block Contract

- File: `extensions/omnibus-price-block/blocks/omnibus-reference-price.liquid`
- **Strict Rule**: ZERO `<script>` tags, ZERO external requests, ZERO DOM mutation observers.
- Reads `product.selected_or_first_available_variant.metafields['$app:omnibus'].compliance_state.value.markets[localization.country.iso_code]`.
