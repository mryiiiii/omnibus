import { describe, expect, it } from "vitest";
import { detectCampaignCollisions, findCleanSkusReadyNow } from "../../app/core/collision";
import type { CampaignPlan } from "../../app/core/collision";
import { getProfile } from "../../app/core/profiles";
import type { PriceObservation } from "../../app/core/types";

const obs = (observedAt: string, priceCents: number): PriceObservation => ({
  priceCents,
  compareAtPriceCents: null,
  observedAt,
  productStatus: "ACTIVE",
  publishedOnOnlineStore: true,
  availableForSale: true,
  channel: "ONLINE_STORE",
  source: "cron",
  requiresShipping: true,
});

const singlesDay: CampaignPlan = {
  id: "singles",
  name: "Singles Day",
  startsAt: "2026-11-11T00:00:00.000Z",
  endsAt: "2026-11-12T00:00:00.000Z",
  discountPct: 20,
};
const blackFriday: CampaignPlan = {
  id: "bf",
  name: "Black Friday",
  startsAt: "2026-11-27T00:00:00.000Z",
  endsAt: "2026-11-30T00:00:00.000Z",
  discountPct: 30,
};
const fr = getProfile("FR");

describe("detectCampaignCollisions", () => {
  const histories = { v1: [obs("2026-01-01T00:00:00.000Z", 10000)] };

  it("Singles Day degrades the Black Friday reference price", () => {
    const res = detectCampaignCollisions(histories, [blackFriday, singlesDay], fr);
    expect(res).toHaveLength(1);
    const c = res[0]!;
    expect(c.variantId).toBe("v1");
    expect(c.laterCampaignId).toBe("bf");
    expect(c.causedByCampaignIds).toEqual(["singles"]);
    expect(c.referenceWithoutEarlierCents).toBe(10000);
    expect(c.referenceWithEarlierCents).toBe(8000);
    expect(c.degradationCents).toBe(2000);
    expect(c.maxLegalDiscountPctWithout).toBe(30);
    expect(c.maxLegalDiscountPctWith).toBe(12);
    expect(c.exceedsLegalMax).toBe(true);
  });

  it("no collision when the earlier campaign is >30d before", () => {
    const early = { ...singlesDay, startsAt: "2026-09-01T00:00:00.000Z", endsAt: "2026-09-02T00:00:00.000Z" };
    expect(detectCampaignCollisions(histories, [early, blackFriday], fr)).toEqual([]);
  });

  it("ignores variants with no practiced history", () => {
    expect(detectCampaignCollisions({ v2: [] }, [singlesDay, blackFriday], fr)).toEqual([]);
  });
});

describe("findCleanSkusReadyNow", () => {
  const asOf = "2026-12-05T00:00:00.000Z";
  it("returns only SKUs with zero drops in the past 30d", () => {
    const res = findCleanSkusReadyNow(
      {
        clean: [obs("2026-10-01T00:00:00.000Z", 5000), obs("2026-11-20T00:00:00.000Z", 5500)],
        dropped: [obs("2026-10-01T00:00:00.000Z", 5000), obs("2026-11-20T00:00:00.000Z", 4000)],
        oldDrop: [obs("2026-09-01T00:00:00.000Z", 5000), obs("2026-10-01T00:00:00.000Z", 4000)],
        empty: [],
      },
      asOf,
    );
    expect(res).toEqual(["clean", "oldDrop"]);
  });
});
