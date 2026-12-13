import { execSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { appendPriceEvent } from "../../app/vault/hash-chain.server";
import { applyAlignment, rollbackAlignment } from "../../app/shopify/alignment.server";

let prisma: PrismaClient;
beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), "align-"));
  const url = `file:${join(dir, "test.db")}`;
  execSync("npx prisma migrate deploy", { env: { ...process.env, DATABASE_URL: url }, stdio: "pipe" });
  prisma = new PrismaClient({ datasources: { db: { url } } });
});
afterAll(async () => {
  await prisma.$disconnect();
});

const SHOP = "align.myshopify.com";
const NOW = new Date("2026-06-30T12:00:00Z");
const day = (d: number): Date => new Date(NOW.getTime() + d * 86_400_000);

async function seed(variantId: string, points: Array<[number, number, number | null]>): Promise<void> {
  for (const [d, priceCents, compareAtPriceCents] of points) {
    await appendPriceEvent(SHOP, {
      variantId, marketCode: "FR", channel: "ONLINE_STORE", priceCents, compareAtPriceCents,
      currency: "EUR", productStatus: "ACTIVE", publishedOnOnlineStore: true, availableForSale: true,
      countsTowardLegalWindow: true, source: "cron", observedAt: day(d),
    }, prisma);
  }
}

interface Call { query: string; variables: Record<string, unknown>; batchesAtCall: number; itemsAtCall: number }

function fakeAdmin(live: Record<string, { price: string; compareAtPrice: string | null; productId: string }>, opts: { userError?: boolean } = {}) {
  const calls: Call[] = [];
  const admin = async (query: string, variables: Record<string, unknown>): Promise<unknown> => {
    if (query.includes("productVariantsBulkUpdate")) {
      calls.push({
        query, variables,
        batchesAtCall: await prisma.alignmentBatch.count({ where: { shop: SHOP } }),
        itemsAtCall: await prisma.alignmentBatchItem.count(),
      });
      if (opts.userError) return { data: { productVariantsBulkUpdate: { productVariants: [], userErrors: [{ field: ["x"], message: "boom" }] } } };
      for (const v of variables.variants as Array<{ id: string; compareAtPrice: string | null }>) {
        const l = live[v.id];
        if (l) l.compareAtPrice = v.compareAtPrice;
      }
      return { data: { productVariantsBulkUpdate: { productVariants: [], userErrors: [] } } };
    }
    const l = live[String(variables.id)];
    return { data: { productVariant: l ? { id: variables.id, price: l.price, compareAtPrice: l.compareAtPrice, product: { id: l.productId } } : null } };
  };
  return { admin, calls };
}

// 100.00 for 40 days, then dropped to 80.00 with a compare-at of 150.00 (above the 30d low of 100.00 -> deviation)
async function seedDeviation(v: string): Promise<void> {
  await seed(v, [[-40, 10000, null], [-5, 8000, 15000]]);
}

describe("T17 opt-in alignment & rollback", () => {
  it("refuses to run without explicit confirmation and mutates nothing", async () => {
    await seedDeviation("gid://shopify/ProductVariant/1");
    const { admin, calls } = fakeAdmin({ "gid://shopify/ProductVariant/1": { price: "80.00", compareAtPrice: "150.00", productId: "gid://shopify/Product/1" } });
    await expect(
      applyAlignment({ shop: SHOP, prisma, admin, now: NOW, confirmed: false, selections: [{ variantId: "gid://shopify/ProductVariant/1", marketCode: "FR", action: "ALIGN" }] }),
    ).rejects.toThrow(/confirm/i);
    expect(calls).toHaveLength(0);
    expect(await prisma.alignmentBatch.count({ where: { shop: SHOP } })).toBe(0);
  });

  it("persists snapshot BEFORE productVariantsBulkUpdate and aligns compareAt to the 30d low", async () => {
    const id = "gid://shopify/ProductVariant/2";
    await seedDeviation(id);
    const live = { [id]: { price: "80.00", compareAtPrice: "150.00", productId: "gid://shopify/Product/2" } };
    const { admin, calls } = fakeAdmin(live);
    const before = await prisma.alignmentBatch.count({ where: { shop: SHOP } });
    const res = await applyAlignment({ shop: SHOP, prisma, admin, now: NOW, confirmed: true, selections: [{ variantId: id, marketCode: "FR", action: "ALIGN" }] });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.batchesAtCall).toBe(before + 1);
    expect(calls[0]?.itemsAtCall).toBeGreaterThan(0);
    expect(calls[0]?.variables.productId).toBe("gid://shopify/Product/2");
    expect(calls[0]?.variables.variants).toEqual([{ id, compareAtPrice: "100.00" }]);
    expect(res.status).toBe("APPLIED");
    const batch = await prisma.alignmentBatch.findUniqueOrThrow({ where: { id: res.batchId }, include: { items: true } });
    expect(batch.rollbackExpiresAt.toISOString()).toBe(day(7).toISOString());
    expect(batch.items[0]).toMatchObject({ previousPriceCents: 8000, previousCompareAtPriceCents: 15000, newCompareAtPriceCents: 10000, status: "APPLIED" });
    expect(live[id]?.compareAtPrice).toBe("100.00");
  });

  it("REMOVE sets compareAtPrice to null and never touches price", async () => {
    const id = "gid://shopify/ProductVariant/3";
    await seedDeviation(id);
    const live = { [id]: { price: "80.00", compareAtPrice: "150.00", productId: "gid://shopify/Product/3" } };
    const { admin, calls } = fakeAdmin(live);
    await applyAlignment({ shop: SHOP, prisma, admin, now: NOW, confirmed: true, selections: [{ variantId: id, marketCode: "FR", action: "REMOVE" }] });
    expect(calls[0]?.variables.variants).toEqual([{ id, compareAtPrice: null }]);
    expect(live[id]?.price).toBe("80.00");
  });

  it("rollback restores the exact prior compareAtPrice within 7 days", async () => {
    const id = "gid://shopify/ProductVariant/4";
    await seedDeviation(id);
    const live = { [id]: { price: "80.00", compareAtPrice: "150.00", productId: "gid://shopify/Product/4" } };
    const { admin, calls } = fakeAdmin(live);
    const res = await applyAlignment({ shop: SHOP, prisma, admin, now: NOW, confirmed: true, selections: [{ variantId: id, marketCode: "FR", action: "ALIGN" }] });
    await rollbackAlignment({ shop: SHOP, prisma, admin, batchId: res.batchId, now: day(6) });
    expect(live[id]?.compareAtPrice).toBe("150.00");
    expect(calls.at(-1)?.variables.variants).toEqual([{ id, compareAtPrice: "150.00" }]);
    const batch = await prisma.alignmentBatch.findUniqueOrThrow({ where: { id: res.batchId }, include: { items: true } });
    expect(batch.status).toBe("ROLLED_BACK");
    expect(batch.items[0]?.status).toBe("ROLLED_BACK");
    await expect(rollbackAlignment({ shop: SHOP, prisma, admin, batchId: res.batchId, now: day(6) })).rejects.toThrow(/already/i);
  });

  it("restores a previously absent compareAtPrice as null", async () => {
    const id = "gid://shopify/ProductVariant/5";
    await seedDeviation(id);
    const live = { [id]: { price: "80.00", compareAtPrice: null as string | null, productId: "gid://shopify/Product/5" } };
    live[id].compareAtPrice = "150.00";
    const { admin } = fakeAdmin(live);
    const res = await applyAlignment({ shop: SHOP, prisma, admin, now: NOW, confirmed: true, selections: [{ variantId: id, marketCode: "FR", action: "REMOVE" }] });
    await rollbackAlignment({ shop: SHOP, prisma, admin, batchId: res.batchId, now: day(1) });
    expect(live[id]?.compareAtPrice).toBe("150.00");
  });

  it("rejects rollback after 7 days and marks the batch EXPIRED", async () => {
    const id = "gid://shopify/ProductVariant/6";
    await seedDeviation(id);
    const live = { [id]: { price: "80.00", compareAtPrice: "150.00", productId: "gid://shopify/Product/6" } };
    const { admin, calls } = fakeAdmin(live);
    const res = await applyAlignment({ shop: SHOP, prisma, admin, now: NOW, confirmed: true, selections: [{ variantId: id, marketCode: "FR", action: "ALIGN" }] });
    const n = calls.length;
    await expect(rollbackAlignment({ shop: SHOP, prisma, admin, batchId: res.batchId, now: new Date(day(7).getTime() + 1) })).rejects.toThrow(/expired/i);
    expect(calls).toHaveLength(n);
    expect((await prisma.alignmentBatch.findUniqueOrThrow({ where: { id: res.batchId } })).status).toBe("EXPIRED");
  });

  it("marks items FAILED and leaves the batch non-rollbackable on userErrors", async () => {
    const id = "gid://shopify/ProductVariant/7";
    await seedDeviation(id);
    const live = { [id]: { price: "80.00", compareAtPrice: "150.00", productId: "gid://shopify/Product/7" } };
    const { admin } = fakeAdmin(live, { userError: true });
    const res = await applyAlignment({ shop: SHOP, prisma, admin, now: NOW, confirmed: true, selections: [{ variantId: id, marketCode: "FR", action: "ALIGN" }] });
    expect(res.status).toBe("FAILED");
    const batch = await prisma.alignmentBatch.findUniqueOrThrow({ where: { id: res.batchId }, include: { items: true } });
    expect(batch.items[0]?.status).toBe("FAILED");
  });

  it("rejects rollback of another shop's batch", async () => {
    const id = "gid://shopify/ProductVariant/8";
    await seedDeviation(id);
    const live = { [id]: { price: "80.00", compareAtPrice: "150.00", productId: "gid://shopify/Product/8" } };
    const { admin } = fakeAdmin(live);
    const res = await applyAlignment({ shop: SHOP, prisma, admin, now: NOW, confirmed: true, selections: [{ variantId: id, marketCode: "FR", action: "ALIGN" }] });
    await expect(rollbackAlignment({ shop: "other.myshopify.com", prisma, admin, batchId: res.batchId, now: day(1) })).rejects.toThrow(/not found/i);
  });
});
