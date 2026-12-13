import { describe, expect, it } from "vitest";
import { evaluatePriceTimeline } from "../../app/core/engine";
import { getProfile } from "../../app/core/profiles";
import type { PriceObservation } from "../../app/core/types";

const o = (
  observedAt: string,
  priceCents: number,
  compareAtPriceCents: number | null = null,
  extra: Partial<PriceObservation> = {},
): PriceObservation => ({
  productStatus: "ACTIVE",
  publishedOnOnlineStore: true,
  availableForSale: true,
  channel: "ONLINE_STORE",
  source: "cron",
  requiresShipping: true,
  observedAt,
  priceCents,
  compareAtPriceCents,
  ...extra,
});

const FR = getProfile("FR");
const OLD = { productFirstPublishedAt: "2026-01-01T00:00:00.000Z" };

describe("evaluatePriceTimeline — legal reference & Aldi Süd", () => {
  it("standard compliant promo is PROMO_WAVE/INFO with exact max discount", () => {
    const r = evaluatePriceTimeline(
      [o("2026-10-15T08:00:00.000Z", 10000)],
      o("2026-11-27T08:00:00.000Z", 8000, 10000),
      FR,
      OLD,
    );
    expect(r.status).toBe("PROMO_WAVE");
    expect(r.severity).toBe("INFO");
    expect(r.legalReferencePriceCents).toBe(10000);
    expect(r.maxLegalDiscountPct).toBe(20);
    expect(r.priceGapCents).toBe(0);
  });

  it("flash sale floor: DEVIATION with gap, pct and nextSafeDate", () => {
    const r = evaluatePriceTimeline(
      [
        o("2026-10-20T08:00:00.000Z", 10000),
        o("2026-11-11T00:00:00.000Z", 7000, 10000),
        o("2026-11-12T00:00:00.000Z", 10000),
      ],
      o("2026-11-27T00:00:00.000Z", 6000, 10000),
      FR,
      OLD,
    );
    expect(r.status).toBe("DEVIATION");
    expect(r.severity).toBe("DEVIATION");
    expect(r.legalReferencePriceCents).toBe(7000);
    expect(r.windowLowest30dCents).toBe(7000);
    expect(r.maxLegalDiscountPct).toBe(14);
    expect(r.displayedDiscountPct).toBe(40);
    expect(r.priceGapCents).toBe(3000);
    expect(r.reasonCodes).toContain("COMPARE_AT_EXCEEDS_30D_LOW");
    expect(r.reasonCodes).toContain("DISCOUNT_PCT_EXCEEDS_LEGAL_MAX");
    expect(r.nextSafeDateForTargetCompareAt).toBe("2026-12-12T00:00:00.000Z");
    expect(r.triggeringEventAt).toBe("2026-11-11T00:00:00.000Z");
  });

  it("effective price at/above the 30d low flags NO_REAL_REDUCTION with 0% max", () => {
    const r = evaluatePriceTimeline(
      [o("2026-10-20T08:00:00.000Z", 8000), o("2026-11-20T08:00:00.000Z", 12000)],
      o("2026-11-25T08:00:00.000Z", 9000, 12000),
      FR,
      OLD,
    );
    expect(r.legalReferencePriceCents).toBe(8000);
    expect(r.maxLegalDiscountPct).toBe(0);
    expect(r.reasonCodes).toContain("NO_REAL_REDUCTION");
    expect(r.reasonCodes).toContain("COMPARE_AT_EXCEEDS_30D_LOW");
  });

  it("a price older than 30 days no longer counts, but the carried-in price does", () => {
    const r = evaluatePriceTimeline(
      [o("2026-08-01T00:00:00.000Z", 5000), o("2026-09-01T00:00:00.000Z", 10000)],
      o("2026-11-27T08:00:00.000Z", 8000, 10000),
      FR,
      OLD,
    );
    expect(r.legalReferencePriceCents).toBe(10000);
    expect(r.status).toBe("PROMO_WAVE");
  });
});

describe("evaluatePriceTimeline — progressive freeze", () => {
  const hist = [
    o("2026-12-01T08:00:00.000Z", 10000),
    o("2027-01-07T08:00:00.000Z", 8000, 10000),
    o("2027-01-14T08:00:00.000Z", 6000, 10000),
  ];
  const cand = o("2027-01-21T08:00:00.000Z", 5000, 10000);

  it("keeps the reference frozen on FR for an uninterrupted wave", () => {
    const r = evaluatePriceTimeline(hist, cand, FR, OLD);
    expect(r.status).toBe("PROMO_WAVE");
    expect(r.legalReferencePriceCents).toBe(10000);
    expect(r.frozenReferencePriceCents).toBe(10000);
    expect(r.windowLowest30dCents).toBe(6000);
    expect(r.maxLegalDiscountPct).toBe(50);
    expect(r.reasonCodes).toContain("PROGRESSIVE_FREEZE_ACTIVE");
  });

  it("does not freeze when the profile disallows it", () => {
    const r = evaluatePriceTimeline(hist, cand, { ...FR, allowProgressiveFreeze: false }, OLD);
    expect(r.status).toBe("DEVIATION");
    expect(r.legalReferencePriceCents).toBe(6000);
    expect(r.frozenReferencePriceCents).toBeNull();
  });

  it("an upward tick breaks the wave", () => {
    const r = evaluatePriceTimeline(
      [o("2026-10-01T08:00:00.000Z", 10000), o("2026-11-10T08:00:00.000Z", 6000, 10000)],
      o("2026-11-15T08:00:00.000Z", 7500, 10000),
      FR,
      OLD,
    );
    expect(r.legalReferencePriceCents).toBe(6000);
    expect(r.reasonCodes).toContain("PROGRESSIVE_WAVE_BROKEN");
    expect(r.reasonCodes).toContain("NO_REAL_REDUCTION");
  });

  it("a 24h return to normal price breaks the freeze", () => {
    const r = evaluatePriceTimeline(
      [
        o("2026-10-01T08:00:00.000Z", 10000),
        o("2026-11-10T08:00:00.000Z", 8000, 10000),
        o("2026-11-15T08:00:00.000Z", 10000),
      ],
      o("2026-11-16T08:00:00.000Z", 7000, 10000),
      FR,
      OLD,
    );
    expect(r.legalReferencePriceCents).toBe(8000);
    expect(r.priceGapCents).toBe(2000);
    expect(r.maxLegalDiscountPct).toBe(12);
  });

  it("a wave longer than maxContinuousWaveDays lapses its freeze", () => {
    const r = evaluatePriceTimeline(
      [
        o("2026-09-01T08:00:00.000Z", 10000),
        o("2026-10-01T08:00:00.000Z", 8000, 10000),
      ],
      o("2026-11-20T08:00:00.000Z", 6000, 10000),
      FR,
      OLD,
    );
    expect(r.frozenReferencePriceCents).toBeNull();
    expect(r.legalReferencePriceCents).toBe(8000);
  });
});

describe("evaluatePriceTimeline — ghost prices & isolation", () => {
  const cand = o("2026-11-27T08:00:00.000Z", 8000, 10000);
  const base = o("2026-10-15T08:00:00.000Z", 10000);

  it.each([
    ["draft", { productStatus: "DRAFT" as const, publishedOnOnlineStore: false }],
    ["out of stock", { availableForSale: false }],
    ["unpublished", { publishedOnOnlineStore: false }],
    ["POS", { channel: "POS" as const }],
  ])("ignores %s price from the legal window", (_name, extra) => {
    const r = evaluatePriceTimeline(
      [base, o("2026-11-10T08:00:00.000Z", 5000, null, extra)],
      cand,
      FR,
      OLD,
    );
    expect(r.legalReferencePriceCents).toBe(10000);
    expect(r.status).toBe("PROMO_WAVE");
    expect(r.reasonCodes).toContain("GHOST_PRICE_IGNORED");
  });

  it("isolates markets", () => {
    const r = evaluatePriceTimeline(
      [
        o("2026-10-15T08:00:00.000Z", 10000, null, { marketCode: "FR" }),
        o("2026-11-15T08:00:00.000Z", 5000, 10000, { marketCode: "DE" }),
      ],
      { ...cand, marketCode: "FR" },
      FR,
      OLD,
    );
    expect(r.legalReferencePriceCents).toBe(10000);
    expect(r.status).toBe("PROMO_WAVE");
  });

  it("ignores history at or after the candidate time and does not mutate inputs", () => {
    const history = [base, o("2026-11-27T08:00:00.000Z", 1000), o("2026-12-01T08:00:00.000Z", 900)];
    const snapshot = JSON.stringify(history);
    const r = evaluatePriceTimeline(history, cand, FR, OLD);
    expect(r.legalReferencePriceCents).toBe(10000);
    expect(JSON.stringify(history)).toBe(snapshot);
  });
});

describe("evaluatePriceTimeline — anti-abuse", () => {
  it("EXCESSIVE_PROMO_DURATION after 30 continuous days", () => {
    const r = evaluatePriceTimeline(
      [o("2026-09-01T08:00:00.000Z", 10000), o("2026-10-15T08:00:00.000Z", 8000, 10000)],
      o("2026-11-22T08:00:00.000Z", 8000, 10000),
      FR,
      { productFirstPublishedAt: "2026-06-01T00:00:00.000Z" },
    );
    expect(r.status).toBe("PROMO_WAVE");
    expect(r.severity).toBe("WARNING");
    expect(r.legalReferencePriceCents).toBe(10000);
    expect(r.reasonCodes).toContain("EXCESSIVE_PROMO_DURATION");
  });

  it("EXCESSIVE_PROMO_RATIO_90D when on promo >50% of 90 days", () => {
    const r = evaluatePriceTimeline(
      [
        o("2026-08-01T00:00:00.000Z", 10000),
        o("2026-09-01T00:00:00.000Z", 8000, 10000),
        o("2026-10-25T00:00:00.000Z", 10000),
      ],
      o("2026-11-26T00:00:00.000Z", 8000, 10000),
      FR,
      OLD,
    );
    expect(r.severity).toBe("WARNING");
    expect(r.reasonCodes).toContain("EXCESSIVE_PROMO_RATIO_90D");
  });

  it("SUSPICIOUS_BRIEF_PRICE_SPIKE for a <24h higher price before a drop", () => {
    const r = evaluatePriceTimeline(
      [o("2026-10-15T08:00:00.000Z", 10000), o("2026-11-26T20:00:00.000Z", 14000)],
      o("2026-11-27T00:00:00.000Z", 9000, 10000),
      FR,
      OLD,
    );
    expect(r.severity).toBe("WARNING");
    expect(r.legalReferencePriceCents).toBe(10000);
    expect(r.reasonCodes).toContain("SUSPICIOUS_BRIEF_PRICE_SPIKE");
  });

  it("LAUNCH_OFFER_HIGH_RISK for a new product with no prior practiced price", () => {
    const r = evaluatePriceTimeline([], o("2026-11-27T08:00:00.000Z", 7900, 9900), FR, {
      productFirstPublishedAt: "2026-11-27T07:00:00.000Z",
    });
    expect(r.status).toBe("DEVIATION");
    expect(r.legalReferencePriceCents).toBeNull();
    expect(r.reasonCodes).toContain("LAUNCH_OFFER_HIGH_RISK");
  });

  it("WARMING_UP when <30 days observed on an older product announcing a promo", () => {
    const r = evaluatePriceTimeline(
      [o("2026-11-15T08:00:00.000Z", 10000, null, { source: "initial_sync" })],
      o("2026-11-27T08:00:00.000Z", 8000, 10000),
      FR,
      OLD,
    );
    expect(r.status).toBe("WARMING_UP");
    expect(r.severity).toBe("INFO");
    expect(r.daysOfHistoryObserved).toBe(12);
    expect(r.reasonCodes).toContain("WARMING_UP");
  });

  it("order-bootstrap floor kills the cold start", () => {
    const r = evaluatePriceTimeline(
      [
        o("2026-11-17T14:22:00.000Z", 7500, null, { source: "order_bootstrap" }),
        o("2026-11-27T07:00:00.000Z", 10000, null, { source: "initial_sync" }),
      ],
      o("2026-11-27T08:00:00.000Z", 7000, 10000),
      FR,
      OLD,
    );
    expect(r.status).toBe("DEVIATION");
    expect(r.legalReferencePriceCents).toBe(7500);
    expect(r.priceGapCents).toBe(2500);
    expect(r.reasonCodes).toContain("ORDER_BOOTSTRAP_FLOOR_USED");
  });
});

describe("evaluatePriceTimeline — scope, exemptions, soldes", () => {
  const hist = [o("2026-10-15T08:00:00.000Z", 5000, null, { requiresShipping: false })];
  const cand = o("2026-11-27T08:00:00.000Z", 3000, 5000, { requiresShipping: false });

  it("non-FR goods-only market exempts digital goods as out of scope", () => {
    const r = evaluatePriceTimeline(hist, cand, getProfile("DE"), OLD);
    expect(r.status).toBe("EXEMPT");
    expect(r.reasonCodes).toContain("EXEMPT_OUT_OF_SCOPE");
  });

  it("FR never exempts services even if includeServices is overridden", () => {
    const r = evaluatePriceTimeline(hist, cand, { ...FR, includeServices: false }, OLD);
    expect(r.status).not.toBe("EXEMPT");
  });

  it("FR includes digital goods and catches violations", () => {
    const r = evaluatePriceTimeline(
      [
        o("2026-10-15T08:00:00.000Z", 5000, null, { requiresShipping: false }),
        o("2026-11-10T08:00:00.000Z", 3500, 5000, { requiresShipping: false }),
        o("2026-11-12T08:00:00.000Z", 5000, null, { requiresShipping: false }),
      ],
      cand,
      FR,
      OLD,
    );
    expect(r.status).toBe("DEVIATION");
    expect(r.legalReferencePriceCents).toBe(3500);
  });

  it("perishable exemption is EXEMPT/INFO", () => {
    const r = evaluatePriceTimeline(
      [o("2026-11-01T08:00:00.000Z", 1200)],
      o("2026-11-27T08:00:00.000Z", 700, 1200),
      FR,
      { ...OLD, exemption: { reasonType: "EXEMPT_PERISHABLE", rrpDisplayConfirmed: false } },
    );
    expect(r.status).toBe("EXEMPT");
    expect(r.severity).toBe("INFO");
    expect(r.reasonCodes).toContain("EXEMPT_PERISHABLE");
  });

  it("RRP exemption warns unless display is confirmed", () => {
    const run = (rrpDisplayConfirmed: boolean) =>
      evaluatePriceTimeline(
        [o("2026-10-15T08:00:00.000Z", 10000)],
        o("2026-11-27T08:00:00.000Z", 8500, 12000),
        FR,
        { ...OLD, exemption: { reasonType: "EXEMPT_RRP", rrpDisplayConfirmed } },
      );
    const unconfirmed = run(false);
    expect(unconfirmed.status).toBe("EXEMPT");
    expect(unconfirmed.severity).toBe("WARNING");
    expect(unconfirmed.reasonCodes).toContain("RRP_DISPLAY_UNCONFIRMED");
    const confirmed = run(true);
    expect(confirmed.severity).toBe("INFO");
    expect(confirmed.reasonCodes).toContain("EXEMPT_RRP");
    expect(confirmed.reasonCodes).not.toContain("RRP_DISPLAY_UNCONFIRMED");
  });

  it("Soldes FR: eligible when published >=30d before start, warns otherwise", () => {
    const soldes = { isFrenchSoldes: true, soldesStartDate: "2027-01-07T08:00:00.000Z" };
    const eligible = evaluatePriceTimeline(
      [o("2026-11-01T08:00:00.000Z", 10000)],
      o("2027-01-07T08:00:00.000Z", 7000, 10000, { source: "simulation" }),
      FR,
      { ...soldes, productFirstPublishedAt: "2026-11-01T00:00:00.000Z" },
    );
    expect(eligible.reasonCodes).not.toContain("SOLDES_FR_UNDER_30D");
    const young = evaluatePriceTimeline(
      [o("2026-12-20T08:00:00.000Z", 5000)],
      o("2027-01-07T08:00:00.000Z", 3500, 5000, { source: "simulation" }),
      FR,
      { ...soldes, productFirstPublishedAt: "2026-12-20T08:00:00.000Z" },
    );
    expect(young.status).toBe("PROMO_WAVE");
    expect(young.severity).toBe("WARNING");
    expect(young.reasonCodes).toContain("SOLDES_FR_UNDER_30D");
  });
});

describe("evaluatePriceTimeline — silent drops, FX, discounts", () => {
  it("silent price drop is NORMAL/INFO", () => {
    const r = evaluatePriceTimeline(
      [o("2026-10-01T08:00:00.000Z", 10000)],
      o("2026-11-10T08:00:00.000Z", 8500),
      FR,
      OLD,
    );
    expect(r.status).toBe("NORMAL");
    expect(r.severity).toBe("INFO");
    expect(r.reasonCodes).toContain("SILENT_PRICE_DROP");
  });

  it("DYNAMIC_FX drift within tolerance is not a silent drop", () => {
    const pl = getProfile("PL", { fxRoundingToleranceCents: 200 });
    const r = evaluatePriceTimeline(
      [o("2026-11-01T08:00:00.000Z", 43000, null, { currency: "PLN" })],
      o("2026-11-10T08:00:00.000Z", 42920, null, { currency: "PLN" }),
      pl,
      OLD,
    );
    expect(r.status).toBe("NORMAL");
    expect(r.reasonCodes).toContain("FX_DRIFT_WITHIN_TOLERANCE");
    expect(r.reasonCodes).not.toContain("SILENT_PRICE_DROP");
  });

  it("FIXED markets get no FX tolerance", () => {
    const r = evaluatePriceTimeline(
      [o("2026-11-01T08:00:00.000Z", 43000)],
      o("2026-11-10T08:00:00.000Z", 42920),
      FR,
      OLD,
    );
    expect(r.reasonCodes).toContain("SILENT_PRICE_DROP");
  });

  it("public discount lowers effective price and warns; BXGY-only does not", () => {
    const hist = [o("2026-10-15T08:00:00.000Z", 10000)];
    const r = evaluatePriceTimeline(
      hist,
      o("2026-11-20T08:00:00.000Z", 10000, null, { activePublicDiscountPct: 20 }),
      FR,
      OLD,
    );
    expect(r.status).toBe("NORMAL");
    expect(r.severity).toBe("WARNING");
    expect(r.effectivePriceCents).toBe(8000);
    expect(r.reasonCodes).toContain("UNTRACKED_PUBLIC_DISCOUNT_ACTIVE");
    const bxgy = evaluatePriceTimeline(
      hist,
      o("2026-11-20T08:00:00.000Z", 10000, null, { hasActiveBxgyOnly: true }),
      FR,
      OLD,
    );
    expect(bxgy.severity).toBe("INFO");
    expect(bxgy.reasonCodes).not.toContain("UNTRACKED_PUBLIC_DISCOUNT_ACTIVE");
  });
});
