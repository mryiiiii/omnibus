import { execSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { appendPriceEvent } from "../../app/vault/hash-chain.server";
import { loadCooldown, validateCampaigns } from "../../app/cooldown.server";

let prisma: PrismaClient;
beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), "cool-"));
  const url = `file:${join(dir, "test.db")}`;
  execSync("npx prisma migrate deploy", { env: { ...process.env, DATABASE_URL: url }, stdio: "pipe" });
  prisma = new PrismaClient({ datasources: { db: { url } } });
});
afterAll(async () => {
  await prisma.$disconnect();
});

const SHOP = "cool.myshopify.com";
const NOW = new Date("2026-06-30T12:00:00Z");
const day = (d: number): Date => new Date(NOW.getTime() + d * 86_400_000);

async function seed(variantId: string, points: Array<[number, number]>, market = "FR"): Promise<void> {
  for (const [d, priceCents] of points) {
    await appendPriceEvent(SHOP, {
      variantId,
      marketCode: market,
      channel: "ONLINE_STORE",
      priceCents,
      compareAtPriceCents: null,
      currency: "EUR",
      productStatus: "ACTIVE",
      publishedOnOnlineStore: true,
      availableForSale: true,
      countsTowardLegalWindow: true,
      source: "cron",
      observedAt: day(d),
    }, prisma);
  }
}

const A = { id: "A", name: "Flash", startsAt: day(5).toISOString(), endsAt: day(15).toISOString(), discountPct: 30 };
const B = { id: "B", name: "Black", startsAt: day(20).toISOString(), endsAt: day(30).toISOString(), discountPct: 40 };

describe("validateCampaigns", () => {
  it("requires 2+ campaigns", () => {
    expect(validateCampaigns([A]).error).toMatch(/2/);
  });
  it("rejects bad pct and inverted dates", () => {
    expect(validateCampaigns([A, { ...B, discountPct: 0 }]).error).toBeDefined();
    expect(validateCampaigns([A, { ...B, endsAt: B.startsAt }]).error).toBeDefined();
  });
  it("accepts two valid campaigns", () => {
    expect(validateCampaigns([A, B])).toEqual({ campaigns: [A, B] });
  });
});

describe("loadCooldown", () => {
  it("projects cross-campaign degradation and lists clean SKUs, reading only", async () => {
    await seed("cd-clean", [[-60, 10000]]);
    await seed("cd-dropped", [[-60, 10000], [-10, 8000]]);
    const before = await prisma.priceEvent.count();
    const r = await loadCooldown({ shop: SHOP, prisma, campaigns: [B, A], marketCode: "FR", now: NOW });
    expect(await prisma.priceEvent.count()).toBe(before);

    const c = r.collisions.find((x) => x.variantId === "cd-clean");
    expect(c).toMatchObject({ laterCampaignId: "B", causedByCampaignIds: ["A"], exceedsLegalMax: true });
    expect(c!.degradationCents).toBeGreaterThan(0);
    expect(r.campaigns.map((x) => x.id)).toEqual(["A", "B"]);

    expect(r.cleanSkus).toContain("cd-clean");
    expect(r.cleanSkus).not.toContain("cd-dropped");
  });

  it("isolates by market", async () => {
    await seed("cd-de", [[-60, 10000]], "DE");
    const r = await loadCooldown({ shop: SHOP, prisma, campaigns: [A, B], marketCode: "FR", now: NOW });
    expect(r.cleanSkus).not.toContain("cd-de");
  });
});
