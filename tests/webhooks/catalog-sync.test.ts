import { execSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { syncMarketCatalog, type AdminGraphql } from "../../app/shopify/catalog-sync.server";
import { verifyVaultIntegrity } from "../../app/vault/hash-chain.server";

let prisma: PrismaClient;

beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), "catalog-sync-"));
  const url = `file:${join(dir, "test.db")}`;
  execSync("npx prisma migrate deploy", { env: { ...process.env, DATABASE_URL: url }, stdio: "pipe" });
  prisma = new PrismaClient({ datasources: { db: { url } } });
});
afterAll(async () => {
  await prisma.$disconnect();
});

interface VariantFixture {
  id: string;
  price: string | null;
  compareAt?: string | null;
  available?: boolean;
}
const page = (
  variants: VariantFixture[],
  opts: { status?: string; publishedAt?: string | null; hasNext?: boolean; cursor?: string | null } = {},
) => ({
  data: {
    products: {
      pageInfo: { hasNextPage: opts.hasNext ?? false, endCursor: opts.cursor ?? null },
      nodes: [
        {
          id: "gid://shopify/Product/1",
          status: opts.status ?? "ACTIVE",
          publishedAt: opts.publishedAt === undefined ? "2026-01-01T00:00:00Z" : opts.publishedAt,
          tags: [],
          variants: {
            nodes: variants.map((v) => ({
              id: v.id,
              sku: "S",
              availableForSale: v.available ?? true,
              inventoryItem: { requiresShipping: true },
              contextualPricing: v.price
                ? {
                    price: { amount: v.price, currencyCode: "EUR" },
                    compareAtPrice: v.compareAt ? { amount: v.compareAt, currencyCode: "EUR" } : null,
                  }
                : null,
            })),
          },
        },
      ],
    },
  },
});

const client = (pages: unknown[], calls: Record<string, unknown>[] = []): AdminGraphql => async (_q, variables) => {
  calls.push(variables);
  const next = pages.shift();
  if (next === undefined) throw new Error("no more pages");
  if (next instanceof Error) throw next;
  return next;
};

const run = (shop: string, pages: unknown[], now = new Date("2026-12-01T00:00:00Z"), calls: Record<string, unknown>[] = []) =>
  syncMarketCatalog({ shop, countryCode: "FR", marketCode: "FR", admin: client(pages, calls), prisma, now });

describe("syncMarketCatalog", () => {
  it("writes events with integer cents, source and ghost-price flags", async () => {
    const shop = "s1.myshopify.com";
    const r = await run(shop, [
      page([
        { id: "v1", price: "19.99", compareAt: "29.90" },
        { id: "v2", price: "5", available: false },
      ]),
    ]);
    expect(r).toMatchObject({ observed: 2, written: 2, skipped: 0 });
    const evs = await prisma.priceEvent.findMany({ where: { shop }, orderBy: { seq: "asc" } });
    expect(evs[0]).toMatchObject({
      variantId: "v1", marketCode: "FR", channel: "ONLINE_STORE", priceCents: 1999,
      compareAtPriceCents: 2990, currency: "EUR", countsTowardLegalWindow: true, source: "catalog_sync",
    });
    expect(evs[1]).toMatchObject({ priceCents: 500, compareAtPriceCents: null, availableForSale: false, countsTowardLegalWindow: false });
    expect((await verifyVaultIntegrity(shop, prisma)).valid).toBe(true);
  });

  it("deduplicates unchanged observations and writes only changes", async () => {
    const shop = "s2.myshopify.com";
    await run(shop, [page([{ id: "v1", price: "10.00" }])]);
    const again = await run(shop, [page([{ id: "v1", price: "10.00" }])]);
    expect(again).toMatchObject({ written: 0, skipped: 1 });
    const changed = await run(shop, [page([{ id: "v1", price: "9.00" }])]);
    expect(changed.written).toBe(1);
    expect(await prisma.priceEvent.count({ where: { shop } })).toBe(2);
  });

  it("logs non-practiced events (draft product) with countsTowardLegalWindow=false", async () => {
    const shop = "s3.myshopify.com";
    await run(shop, [page([{ id: "v1", price: "10.00" }], { status: "DRAFT" })]);
    await run(shop, [page([{ id: "v2", price: "10.00" }], { publishedAt: null })]);
    const evs = await prisma.priceEvent.findMany({ where: { shop } });
    expect(evs.map((e) => e.countsTowardLegalWindow)).toEqual([false, false]);
  });

  it("follows pagination cursors and passes the country", async () => {
    const shop = "s4.myshopify.com";
    const calls: Record<string, unknown>[] = [];
    const r = await run(
      shop,
      [page([{ id: "v1", price: "1.00" }], { hasNext: true, cursor: "C1" }), page([{ id: "v2", price: "2.00" }])],
      new Date("2026-12-01T00:00:00Z"),
      calls,
    );
    expect(r.written).toBe(2);
    expect(calls).toEqual([{ cursor: null, country: "FR" }, { cursor: "C1", country: "FR" }]);
  });

  it("skips variants without contextual price (not sold in market)", async () => {
    const shop = "s5.myshopify.com";
    const r = await run(shop, [page([{ id: "v1", price: null }])]);
    expect(r).toMatchObject({ observed: 1, written: 0, skipped: 1 });
  });

  it("upserts VariantMarketState and SyncHealth", async () => {
    const shop = "s6.myshopify.com";
    const now = new Date("2026-12-02T00:00:00Z");
    await run(shop, [page([{ id: "v1", price: "10.00" }])], now);
    const st = await prisma.variantMarketState.findFirst({ where: { shop, variantId: "v1" } });
    expect(st).toMatchObject({ marketCode: "FR", channel: "ONLINE_STORE" });
    expect(st?.stateHash).toMatch(/^[0-9a-f]{64}$/);
    const h1 = st?.stateHash;
    await run(shop, [page([{ id: "v1", price: "8.00" }])], now);
    const st2 = await prisma.variantMarketState.findFirst({ where: { shop, variantId: "v1" } });
    expect(st2?.stateHash).not.toBe(h1);
    expect(await prisma.variantMarketState.count({ where: { shop } })).toBe(1);
    const health = await prisma.syncHealth.findUnique({ where: { shop } });
    expect(health).toMatchObject({ lastCronAt: now, consecutiveFailures: 0, lastError: null });
  });

  it("records failures in SyncHealth and rethrows", async () => {
    const shop = "s7.myshopify.com";
    await expect(run(shop, [new Error("boom")])).rejects.toThrow("boom");
    await expect(run(shop, [new Error("boom2")])).rejects.toThrow("boom2");
    const h = await prisma.syncHealth.findUnique({ where: { shop } });
    expect(h).toMatchObject({ consecutiveFailures: 2, lastError: "boom2" });
  });

  it("rejects GraphQL errors payloads", async () => {
    await expect(run("s8.myshopify.com", [{ errors: [{ message: "Throttled" }] }])).rejects.toThrow("Throttled");
  });

  it("never mutates Shopify prices", async () => {
    const calls: string[] = [];
    const admin: AdminGraphql = async (q) => {
      calls.push(q);
      return page([{ id: "v1", price: "1.00" }]);
    };
    await syncMarketCatalog({ shop: "s9.myshopify.com", countryCode: "FR", marketCode: "FR", admin, prisma, now: new Date() });
    expect(calls.every((q) => !/mutation|productVariantsBulkUpdate/.test(q))).toBe(true);
  });
});
