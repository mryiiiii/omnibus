import { execSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { bootstrapOrders, type AdminGraphql } from "../../app/shopify/order-bootstrap.server";
import { importPriceHistoryCsv } from "../../app/shopify/csv-history-import.server";
import { evaluatePriceTimeline } from "../../app/core/engine";
import { getProfile } from "../../app/core/profiles";
import type { PriceObservation } from "../../app/core/types";
import { verifyVaultIntegrity } from "../../app/vault/hash-chain.server";

let prisma: PrismaClient;
beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), "order-bootstrap-"));
  const url = `file:${join(dir, "test.db")}`;
  execSync("npx prisma migrate deploy", { env: { ...process.env, DATABASE_URL: url }, stdio: "pipe" });
  prisma = new PrismaClient({ datasources: { db: { url } } });
});
afterAll(async () => {
  await prisma.$disconnect();
});

const NOW = new Date("2026-12-01T00:00:00Z");
const money = (amount: string) => ({ presentmentMoney: { amount, currencyCode: "EUR" } });
const order = (id: string, createdAt: string, country: string | null, net: string, orig = net, variant: string | null = "gid://shopify/ProductVariant/1") => ({
  id,
  createdAt,
  cancelledAt: null,
  currencyCode: "EUR",
  presentmentCurrencyCode: "EUR",
  discountCodes: ["SAVE10"],
  // Extra PII a misbehaving payload might carry: must never be persisted.
  email: "buyer@example.com",
  customer: { firstName: "Jean" },
  shippingAddress: country ? { countryCodeV2: country, address1: "1 rue de Paris" } : null,
  lineItems: {
    nodes: [
      {
        quantity: 1,
        variant: variant ? { id: variant } : null,
        originalUnitPriceSet: money(orig),
        discountedUnitPriceAfterAllDiscountsSet: money(net),
      },
    ],
  },
});
const resp = (orders: unknown[], hasNext = false, endCursor: string | null = null) => ({
  data: { orders: { pageInfo: { hasNextPage: hasNext, endCursor }, edges: orders.map((node) => ({ node })) } },
});
const client = (pages: unknown[], calls: Record<string, unknown>[] = []): AdminGraphql => async (_q, vars) => {
  calls.push(vars);
  const next = pages.shift();
  if (next === undefined) throw new Error("no more pages");
  return next;
};

describe("bootstrapOrders", () => {
  it("writes order_bootstrap events with net integer cents and queries a 30d non-cancelled filter", async () => {
    const shop = "b1.myshopify.com";
    const calls: Record<string, unknown>[] = [];
    const r = await bootstrapOrders({
      shop, prisma, now: NOW,
      admin: client([resp([order("gid://shopify/Order/1", "2026-11-20T10:00:00Z", "FR", "7.99", "10.00")])], calls),
    });
    expect(r.written).toBe(1);
    expect(String(calls[0]?.queryFilter)).toContain("created_at:>=2026-11-01");
    expect(String(calls[0]?.queryFilter)).toContain("-status:cancelled");
    const [ev] = await prisma.priceEvent.findMany({ where: { shop } });
    expect(ev).toMatchObject({
      variantId: "gid://shopify/ProductVariant/1", marketCode: "FR", channel: "ONLINE_STORE", priceCents: 799,
      compareAtPriceCents: null, currency: "EUR", source: "order_bootstrap", countsTowardLegalWindow: true,
    });
    expect(ev?.observedAt.toISOString()).toBe("2026-11-20T10:00:00.000Z");
    expect((await verifyVaultIntegrity(shop, prisma)).valid).toBe(true);
    const settings = await prisma.shopSettings.findUnique({ where: { shop } });
    expect(settings?.bootstrapCompletedAt).not.toBeNull();
  });

  it("stores ZERO PII: no email, name, address or raw order id anywhere in the DB", async () => {
    const shop = "b2.myshopify.com";
    await bootstrapOrders({
      shop, prisma, now: NOW,
      admin: client([resp([order("gid://shopify/Order/987654", "2026-11-20T10:00:00Z", "DE", "5.00")])]),
    });
    const dump = JSON.stringify({
      ev: await prisma.priceEvent.findMany({ where: { shop } }),
      st: await prisma.shopSettings.findMany({ where: { shop } }),
      sh: await prisma.syncHealth.findMany({ where: { shop } }),
    });
    for (const s of ["buyer@example.com", "Jean", "rue de Paris", "987654", "SAVE10"]) expect(dump).not.toContain(s);
  });

  it("skips cancelled orders and lines without a variant, and is idempotent on replay", async () => {
    const shop = "b3.myshopify.com";
    const cancelled = { ...order("gid://shopify/Order/2", "2026-11-21T10:00:00Z", "FR", "3.00"), cancelledAt: "2026-11-22T00:00:00Z" };
    const pages = () => [resp([cancelled, order("gid://shopify/Order/3", "2026-11-21T11:00:00Z", "FR", "4.00", "4.00", null), order("gid://shopify/Order/4", "2026-11-21T12:00:00Z", "FR", "6.00")])];
    expect((await bootstrapOrders({ shop, prisma, now: NOW, admin: client(pages()) })).written).toBe(1);
    const again = await bootstrapOrders({ shop, prisma, now: NOW, admin: client(pages()) });
    expect(again.written).toBe(0);
    expect(await prisma.priceEvent.count({ where: { shop } })).toBe(1);
  });

  it("follows pagination and maps unknown/missing countries to EU_DEFAULT / FR", async () => {
    const shop = "b4.myshopify.com";
    const calls: Record<string, unknown>[] = [];
    await bootstrapOrders({
      shop, prisma, now: NOW,
      admin: client([
        resp([order("gid://shopify/Order/5", "2026-11-10T00:00:00Z", "JP", "1.00")], true, "C1"),
        resp([order("gid://shopify/Order/6", "2026-11-11T00:00:00Z", null, "2.00")]),
      ], calls),
    });
    expect(calls[1]).toMatchObject({ cursor: "C1" });
    const evs = await prisma.priceEvent.findMany({ where: { shop }, orderBy: { seq: "asc" } });
    expect(evs.map((e) => e.marketCode)).toEqual(["EU_DEFAULT", "FR"]);
  });

  it("gives Day-1 floor detection: engine flags a compare-at above the bootstrapped 30d low", async () => {
    const shop = "b5.myshopify.com";
    await bootstrapOrders({
      shop, prisma, now: NOW,
      admin: client([resp([
        order("gid://shopify/Order/7", "2026-11-05T00:00:00Z", "FR", "80.00"),
        order("gid://shopify/Order/8", "2026-11-15T00:00:00Z", "FR", "100.00"),
      ])]),
    });
    const evs = await prisma.priceEvent.findMany({ where: { shop }, orderBy: { seq: "asc" } });
    const history: PriceObservation[] = evs.map((e) => ({
      priceCents: e.priceCents, compareAtPriceCents: e.compareAtPriceCents, observedAt: e.observedAt.toISOString(),
      productStatus: "ACTIVE", publishedOnOnlineStore: true, availableForSale: true, channel: "ONLINE_STORE",
      source: "order_bootstrap", requiresShipping: true, marketCode: e.marketCode,
    }));
    const res = evaluatePriceTimeline(history, {
      priceCents: 7000, compareAtPriceCents: 10000, observedAt: NOW.toISOString(), productStatus: "ACTIVE",
      publishedOnOnlineStore: true, availableForSale: true, channel: "ONLINE_STORE", source: "webhook",
      requiresShipping: true, marketCode: "FR",
    }, getProfile("FR"));
    expect(res.windowLowest30dCents).toBe(8000);
    expect(res.reasonCodes).toContain("COMPARE_AT_EXCEEDS_30D_LOW");
    expect(res.reasonCodes).toContain("ORDER_BOOTSTRAP_FLOOR_USED");
  });
});

describe("importPriceHistoryCsv", () => {
  const csv = [
    "variant_id,market_code,price,compare_at_price,currency,observed_at",
    "gid://shopify/ProductVariant/9,FR,19.99,29.90,EUR,2026-11-01T00:00:00Z",
    "gid://shopify/ProductVariant/9,FR,15.00,,EUR,2026-11-10T00:00:00Z",
  ].join("\n");

  it("imports rows as csv_import events in chronological order", async () => {
    const shop = "c2.myshopify.com";
    const r = await importPriceHistoryCsv({ shop, csv, prisma });
    expect(r).toMatchObject({ imported: 2, skipped: 0, errors: [] });
    const evs = await prisma.priceEvent.findMany({ where: { shop }, orderBy: { seq: "asc" } });
    expect(evs.map((e) => [e.priceCents, e.compareAtPriceCents, e.source])).toEqual([
      [1999, 2990, "csv_import"], [1500, null, "csv_import"],
    ]);
    expect((await verifyVaultIntegrity(shop, prisma)).valid).toBe(true);
  });

  it("reports invalid rows without aborting and skips duplicates on replay", async () => {
    const shop = "c3.myshopify.com";
    const bad = `${csv}\nv,FR,abc,,EUR,2026-11-12T00:00:00Z\nv,FR,1.00,,EUR,not-a-date`;
    const r = await importPriceHistoryCsv({ shop, csv: bad, prisma });
    expect(r.imported).toBe(2);
    expect(r.errors.map((e) => e.line)).toEqual([4, 5]);
    const again = await importPriceHistoryCsv({ shop, csv, prisma });
    expect(again).toMatchObject({ imported: 0, skipped: 2 });
  });

  it("rejects a CSV missing required headers", async () => {
    await expect(importPriceHistoryCsv({ shop: "c4.myshopify.com", csv: "a,b\n1,2", prisma })).rejects.toThrow(/header/i);
  });
});
