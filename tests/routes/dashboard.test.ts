import { execSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { appendPriceEvent } from "../../app/vault/hash-chain.server";
import {
  acknowledgeAlert,
  loadDashboard,
  requestResync,
  runBootstrap,
} from "../../app/dashboard.server";
import { syncMarketCatalog } from "../../app/shopify/catalog-sync.server";

let prisma: PrismaClient;
beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), "dash-"));
  const url = `file:${join(dir, "test.db")}`;
  execSync("npx prisma migrate deploy", { env: { ...process.env, DATABASE_URL: url }, stdio: "pipe" });
  prisma = new PrismaClient({ datasources: { db: { url } } });
});
afterAll(async () => {
  await prisma.$disconnect();
});

const SHOP = "dash.myshopify.com";
const NOW = new Date("2026-12-05T10:00:00Z");
const day = (n: number) => new Date(NOW.getTime() - n * 86_400_000);

async function ev(variantId: string, priceCents: number, compareAt: number | null, observedAt: Date) {
  await appendPriceEvent(SHOP, {
    variantId,
    marketCode: "FR",
    channel: "ONLINE_STORE",
    priceCents,
    compareAtPriceCents: compareAt,
    currency: "EUR",
    productStatus: "ACTIVE",
    publishedOnOnlineStore: true,
    availableForSale: true,
    countsTowardLegalWindow: true,
    source: "cron",
    observedAt,
  }, prisma);
}
const state = (variantId: string, severity: string, reason: string) =>
  prisma.variantMarketState.create({
    data: {
      shop: SHOP,
      variantId,
      marketCode: "FR",
      channel: "ONLINE_STORE",
      status: severity === "DEVIATION" ? "DEVIATION" : "NORMAL",
      severity,
      reasonCodes: JSON.stringify([reason]),
      legalReferencePriceCents: 8000,
      stateHash: "h",
    },
  });

describe("loadDashboard", () => {
  it("empty shop: onboarding steps all pending, no rows", async () => {
    const d = await loadDashboard(prisma, "empty.myshopify.com", NOW);
    expect(d.onboarding.map((s) => s.done)).toEqual([false, false, false]);
    expect(d.rows).toEqual([]);
    expect(d.kpis).toEqual({ deviations: 0, warnings: 0, info: 0, tracked: 0 });
    expect(d.health.lastWebhookAt).toBeNull();
    expect(d.health.lastAnchorDate).toBeNull();
  });

  it("returns health, KPIs, filterable rows with gap and nextSafeDate", async () => {
    await prisma.shopSettings.create({ data: { shop: SHOP, bootstrapCompletedAt: day(1) } });
    await prisma.marketConfig.create({ data: { shop: SHOP, marketCode: "FR" } });
    await prisma.syncHealth.create({ data: { shop: SHOP, lastWebhookAt: day(0), lastCronAt: day(1) } });
    await prisma.dailyAnchor.create({ data: { shop: SHOP, anchorDate: "2026-12-04", merkleRoot: "r", eventCount: 3 } });
    // 80.00 for a while, then 100 -> compare-at 100 exceeds the 30d low (80)
    await ev("v1", 8000, null, day(20));
    await ev("v1", 7000, 10000, day(0));
    await ev("v2", 5000, null, day(10));
    await state("v1", "DEVIATION", "COMPARE_AT_EXCEEDS_30D_LOW");
    await state("v2", "WARNING", "EXCESSIVE_PROMO_DURATION");
    await state("v3", "INFO", "WARMING_UP");

    const d = await loadDashboard(prisma, SHOP, NOW);
    expect(d.onboarding.map((s) => s.done)).toEqual([true, true, true]);
    expect(d.health.lastWebhookAt).toBe(day(0).toISOString());
    expect(d.health.lastMarketsSyncAt).toBe(day(1).toISOString());
    expect(d.health.lastAnchorDate).toBe("2026-12-04");
    expect(d.kpis).toEqual({ deviations: 1, warnings: 1, info: 1, tracked: 3 });

    const dev = d.rows.find((r) => r.variantId === "v1");
    expect(dev?.severity).toBe("DEVIATION");
    expect(dev?.priceGapCents).toBeGreaterThan(0);
    expect(dev?.nextSafeDate === null || typeof dev?.nextSafeDate === "string").toBe(true);
    expect(d.rows[0]?.severity).toBe("DEVIATION"); // sorted most severe first

    const only = await loadDashboard(prisma, SHOP, NOW, { severity: "WARNING" });
    expect(only.rows.map((r) => r.variantId)).toEqual(["v2"]);
    expect(only.kpis.tracked).toBe(3);
    const none = await loadDashboard(prisma, SHOP, NOW, { severity: "INFO", hideAcknowledged: true });
    expect(none.rows).toHaveLength(1);
  });
});

describe("acknowledgeAlert", () => {
  it("requires a reason note", async () => {
    const r = await acknowledgeAlert(prisma, SHOP, { variantId: "v1", marketCode: "FR", reasonCode: "COMPARE_AT_EXCEEDS_30D_LOW", note: "  " });
    expect(r.ok).toBe(false);
  });
  it("saves an AlertAcknowledgement (upsert) and flags the row", async () => {
    const input = { variantId: "v1", marketCode: "FR", reasonCode: "COMPARE_AT_EXCEEDS_30D_LOW", note: "Prix de lancement validé", acknowledgedBy: "ops" };
    expect((await acknowledgeAlert(prisma, SHOP, input)).ok).toBe(true);
    expect((await acknowledgeAlert(prisma, SHOP, { ...input, note: "maj" })).ok).toBe(true);
    const rows = await prisma.alertAcknowledgement.findMany({ where: { shop: SHOP } });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.note).toBe("maj");
    const d = await loadDashboard(prisma, SHOP, NOW);
    expect(d.rows.find((r) => r.variantId === "v1")?.acknowledged).toBe(true);
    const hidden = await loadDashboard(prisma, SHOP, NOW, { hideAcknowledged: true });
    expect(hidden.rows.find((r) => r.variantId === "v1")).toBeUndefined();
  });
  it("never mutates Shopify prices: no price tables touched", async () => {
    const before = await prisma.priceEvent.count({ where: { shop: SHOP } });
    await acknowledgeAlert(prisma, SHOP, { variantId: "v2", marketCode: "FR", reasonCode: "X", note: "ok" });
    expect(await prisma.priceEvent.count({ where: { shop: SHOP } })).toBe(before);
  });
});

describe("requestResync", () => {
  it("runs the sync for every enabled market via injected admin and reports totals", async () => {
    const calls: string[] = [];
    const res = await requestResync({
      prisma,
      shop: SHOP,
      now: NOW,
      sync: async (a) => {
        calls.push(a.marketCode);
        return { observed: 2, written: 1, skipped: 1 };
      },
    });
    expect(calls).toEqual(["FR"]);
    expect(res).toEqual({ ok: true, observed: 2, written: 1, skipped: 1 });
  });
  it("records failure in SyncHealth and returns ok:false", async () => {
    const res = await requestResync({
      prisma,
      shop: SHOP,
      now: NOW,
      sync: async () => {
        throw new Error("boom");
      },
    });
    expect(res.ok).toBe(false);
    const h = await prisma.syncHealth.findUnique({ where: { shop: SHOP } });
    expect(h?.lastError).toContain("boom");
    expect(h?.consecutiveFailures).toBe(1);
  });
});

describe("onboarding actions (bootstrap + live resync)", () => {
  const SHOP2 = "onboard.myshopify.com";
  const VAR = "gid://shopify/ProductVariant/77";
  const ordersPage = {
    data: {
      orders: {
        pageInfo: { hasNextPage: false, endCursor: null },
        edges: [
          {
            node: {
              id: "gid://shopify/Order/1",
              createdAt: "2026-11-20T10:00:00Z",
              cancelledAt: null,
              shippingAddress: { countryCodeV2: "FR" },
              lineItems: {
                nodes: [
                  {
                    variant: { id: VAR },
                    discountedUnitPriceAfterAllDiscountsSet: { presentmentMoney: { amount: "40.00", currencyCode: "EUR" } },
                  },
                ],
              },
            },
          },
        ],
      },
    },
  };

  it("runBootstrap imports orders, evaluates the touched variants and completes the onboarding step", async () => {
    const res = await runBootstrap({ prisma, shop: SHOP2, now: NOW, admin: async () => ordersPage });
    expect(res).toEqual({ ok: true, orders: 1, written: 1, skipped: 0 });
    expect(await prisma.variantMarketState.findFirst({ where: { shop: SHOP2, variantId: VAR } })).not.toBeNull();
    const d = await loadDashboard(prisma, SHOP2, NOW);
    expect(d.onboarding.find((o) => o.key === "bootstrap")?.done).toBe(true);
    expect(d.kpis.tracked).toBe(1);
  });

  it("runBootstrap reports a Shopify failure instead of throwing and records it in SyncHealth", async () => {
    const res = await runBootstrap({
      prisma,
      shop: "fail.myshopify.com",
      now: NOW,
      admin: async () => {
        throw new Error("Shopify GraphQL 401");
      },
    });
    expect(res).toEqual({ ok: false, error: "Shopify GraphQL 401" });
    expect((await prisma.syncHealth.findUnique({ where: { shop: "fail.myshopify.com" } }))?.lastError).toContain("401");
  });

  it("resync runs the live catalog sync with the authenticated admin, skipping EU_DEFAULT", async () => {
    await prisma.marketConfig.createMany({
      data: [
        { shop: SHOP2, marketCode: "FR" },
        { shop: SHOP2, marketCode: "EU_DEFAULT" },
      ],
    });
    const countries: unknown[] = [];
    const admin = async (_q: string, v: Record<string, unknown>) => {
      countries.push(v.country);
      return {
        data: {
          products: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                id: "gid://shopify/Product/9",
                status: "ACTIVE",
                publishedAt: "2026-01-01T00:00:00Z",
                variants: {
                  nodes: [
                    {
                      id: "gid://shopify/ProductVariant/88",
                      availableForSale: true,
                      contextualPricing: { price: { amount: "12.00", currencyCode: "EUR" }, compareAtPrice: null },
                    },
                  ],
                },
              },
            ],
          },
        },
      };
    };
    const res = await requestResync({
      prisma,
      shop: SHOP2,
      now: NOW,
      sync: (a) => syncMarketCatalog({ ...a, admin, prisma }),
    });
    expect(countries).toEqual(["FR"]);
    expect(res).toMatchObject({ ok: true, written: 1 });
    expect(await prisma.priceEvent.count({ where: { shop: SHOP2, source: "catalog_sync" } })).toBe(1);
  });
});
