import { evaluatePriceTimeline } from "./engine";
import type { MarketLegalProfile, PriceObservation } from "./types";

export type CatalogHistories = Readonly<Record<string, readonly PriceObservation[]>>;

export interface CampaignPlan {
  id: string;
  name: string;
  startsAt: string;
  endsAt: string;
  /** Integer percent off the base price. */
  discountPct: number;
}

export interface CampaignCollision {
  variantId: string;
  laterCampaignId: string;
  causedByCampaignIds: string[];
  referenceWithoutEarlierCents: number;
  referenceWithEarlierCents: number;
  degradationCents: number;
  maxLegalDiscountPctWithout: number | null;
  maxLegalDiscountPctWith: number | null;
  /** Later campaign's planned discount exceeds the degraded legal maximum. */
  exceedsLegalMax: boolean;
}

const DAY_MS = 86_400_000;
const WINDOW_DAYS = 30;

const ms = (iso: string): number => Date.parse(iso);

const isPracticed = (o: PriceObservation): boolean =>
  o.productStatus === "ACTIVE" &&
  o.publishedOnOnlineStore &&
  o.availableForSale &&
  o.channel === "ONLINE_STORE";

const promoPrice = (baseCents: number, pct: number): number =>
  Math.round((baseCents * (100 - pct)) / 100);

const synthetic = (template: PriceObservation, at: string, priceCents: number): PriceObservation => ({
  ...template,
  priceCents,
  compareAtPriceCents: null,
  observedAt: at,
  source: "simulation",
});

/**
 * Projects how earlier campaigns lower the 30-day reference price of later ones.
 * Calls the single pure engine for both the clean and the degraded projection.
 */
export function detectCampaignCollisions(
  catalogHistories: CatalogHistories,
  upcomingCampaigns: readonly CampaignPlan[],
  profile: MarketLegalProfile,
): CampaignCollision[] {
  const campaigns = [...upcomingCampaigns].sort((a, b) => ms(a.startsAt) - ms(b.startsAt));
  const out: CampaignCollision[] = [];

  for (const variantId of Object.keys(catalogHistories).sort()) {
    const history = catalogHistories[variantId] ?? [];

    campaigns.forEach((later, idx) => {
      const laterStart = ms(later.startsAt);
      const base = [...history]
        .filter((o) => isPracticed(o) && ms(o.observedAt) < laterStart)
        .sort((a, b) => ms(a.observedAt) - ms(b.observedAt))
        .at(-1);
      if (!base) return;

      const earlier = campaigns
        .slice(0, idx)
        .filter((c) => ms(c.startsAt) < laterStart && ms(c.endsAt) > laterStart - WINDOW_DAYS * DAY_MS);
      if (earlier.length === 0) return;

      const synth = earlier.flatMap((c) => [
        synthetic(base, c.startsAt, promoPrice(base.priceCents, c.discountPct)),
        synthetic(base, c.endsAt, base.priceCents),
      ]);
      const candidate: PriceObservation = {
        ...synthetic(base, later.startsAt, promoPrice(base.priceCents, later.discountPct)),
        compareAtPriceCents: base.priceCents,
      };

      const clean = evaluatePriceTimeline(history, candidate, profile);
      const degraded = evaluatePriceTimeline([...history, ...synth], candidate, profile);
      const refWithout = clean.legalReferencePriceCents;
      const refWith = degraded.legalReferencePriceCents;
      if (refWithout === null || refWith === null || refWith >= refWithout) return;

      out.push({
        variantId,
        laterCampaignId: later.id,
        causedByCampaignIds: earlier.map((c) => c.id),
        referenceWithoutEarlierCents: refWithout,
        referenceWithEarlierCents: refWith,
        degradationCents: refWithout - refWith,
        maxLegalDiscountPctWithout: clean.maxLegalDiscountPct,
        maxLegalDiscountPctWith: degraded.maxLegalDiscountPct,
        exceedsLegalMax:
          degraded.maxLegalDiscountPct !== null && later.discountPct > degraded.maxLegalDiscountPct,
      });
    });
  }
  return out;
}

/** Variant ids with at least one practiced price and zero price drops in the past 30 days. */
export function findCleanSkusReadyNow(catalogHistories: CatalogHistories, asOfDate: string): string[] {
  const asOf = ms(asOfDate);
  const windowStart = asOf - WINDOW_DAYS * DAY_MS;

  return Object.keys(catalogHistories)
    .sort()
    .filter((variantId) => {
      const practiced = (catalogHistories[variantId] ?? [])
        .filter((o) => isPracticed(o) && ms(o.observedAt) <= asOf)
        .sort((a, b) => ms(a.observedAt) - ms(b.observedAt));
      if (practiced.length === 0) return false;
      return !practiced.some((o, i) => {
        const prev = practiced[i - 1];
        return prev !== undefined && ms(o.observedAt) >= windowStart && o.priceCents < prev.priceCents;
      });
    });
}
