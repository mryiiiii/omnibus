import { execSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { scanActiveDiscounts } from "../../app/shopify/discounts-scanner.server";
import {
  buildFlowTriggerPayload,
  syncMetafields,
  type AdminGraphql,
} from "../../app/shopify/metafields-sync.server";

let prisma: PrismaClient;
beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), "metafields-"));
  const url = `file:${join(dir, "test.db")}`;
  execSync("npx prisma migrate deploy", { env: { ...process.env, DATABASE_URL: url }, stdio: "pipe" });
  prisma = new PrismaClient({ datasources: { db: { url } } });
});
afterAll(async () => {
  await prisma.$disconnect();
});

const NOW = new Date("2026-12-01T08:00:00Z");

const pct = (p: number) => ({ __typename: "DiscountPercentage", percentage: p });
const amt = (a: string) => ({ __typename: "DiscountAmount", amount: { amount: a, currencyCode: "EUR" } });
const codeBasic = (id: string, selection: string, value: unknown) => ({
  id,
  discount: {
    __typename: "DiscountCodeBasic",
    title: id,
    startsAt: "2026-11-01T00:00:00Z",
    endsAt: null,
    customerSelection: selection === "ALL"
      ? { __typename: "DiscountCustomerAll", allCustomers: true }
      : { __typename: selection },
    customerGets: { value },
  },
});
const autoBasic = (id: string, value: unknown) => ({
  id,
  discount: {
    __typename: "DiscountAutomaticBasic",
    title: id,
    startsAt: "2026-11-01T00:00:00Z",
    endsAt: null,
    customerGets: { value },
  },
});
const bxgy = (id: string, t: string) => ({ id, discount: { __typename: t, title: id } });
const page = (nodes: unknown[], hasNextPage = false, endCursor: string | null = null) => ({
  data: { discountNodes: { pageInfo: { hasNextPage, endCursor }, nodes } },
});

describe("scanActiveDiscounts", () => {
  it("keeps public code (ALL) + automatic basic, excludes segments and BXGY", async () => {
    const pages = [
      page([
        codeBasic("c1", "ALL", pct(0.2)),
        codeBasic("c2", "DiscountCustomerSegments", pct(0.1)),
        codeBasic("c3", "DiscountCustomers", pct(0.1)),
        autoBasic("a1", amt("5.50")),
        bxgy("b1", "DiscountCodeBxgy"),
        bxgy("b2", "DiscountAutomaticBxgy"),
      ]),
    ];
    const r = await scanActiveDiscounts({ admin: async () => pages.shift() });
    expect(r.discounts.map((d) => d.id)).toEqual(["c1", "a1"]);
    expect(r.discounts[0]).toMatchObject({ kind: "CODE", percentageBp: 2000, amountCents: null });
    expect(r.discounts[1]).toMatchObject({ kind: "AUTOMATIC", percentageBp: null, amountCents: 550, currency: "EUR" });
    expect(r.excluded.map((e) => [e.id, e.reason])).toEqual([
      ["c2", "NON_PUBLIC_SEGMENT"],
      ["c3", "NON_PUBLIC_SEGMENT"],
      ["b1", "BXGY"],
      ["b2", "BXGY"],
    ]);
  });

  it("paginates with the cursor", async () => {
    const calls: Record<string, unknown>[] = [];
    const pages = [page([autoBasic("a1", pct(0.1))], true, "CUR"), page([autoBasic("a2", pct(0.15))])];
    const r = await scanActiveDiscounts({
      admin: async (_q, v) => {
        calls.push(v);
        return pages.shift();
      },
    });
    expect(r.discounts.map((d) => d.id)).toEqual(["a1", "a2"]);
    expect(calls[1]?.cursor).toBe("CUR");
    expect(r.discounts[1]?.percentageBp).toBe(1500);
  });
});

const seedState = async (shop: string, n: number, over: Partial<{ status: string; severity: string }> = {}) => {
  for (let i = 0; i < n; i++) {
    await prisma.variantMarketState.create({
      data: {
        shop,
        variantId: `gid://shopify/ProductVariant/${i}`,
        marketCode: "FR",
        channel: "ONLINE_STORE",
        status: over.status ?? "PROMO_WAVE",
        severity: over.severity ?? "INFO",
        legalReferencePriceCents: 7000,
        maxLegalDiscountPct: 14,
        daysObserved: 30,
        stateHash: `h${i}`,
      },
    });
  }
};
const okAdmin = (calls: { metafields: { ownerId: string }[] }[]): AdminGraphql => async (_q, v) => {
  const metafields = v.metafields as { ownerId: string }[];
  calls.push({ metafields });
  return { data: { metafieldsSet: { metafields: [], userErrors: [] } } };
};

describe("syncMetafields", () => {
  it("does nothing when syncMetafields is not true", async () => {
    const shop = "m0.myshopify.com";
    await seedState(shop, 2);
    const calls: { metafields: { ownerId: string }[] }[] = [];
    const r = await syncMetafields({ shop, admin: okAdmin(calls), prisma, syncMetafields: false, now: NOW });
    expect(calls).toHaveLength(0);
    expect(r.written).toBe(0);
  });

  it("batches max 25 per call and writes compliance_state JSON in $app:omnibus", async () => {
    const shop = "m1.myshopify.com";
    await seedState(shop, 30);
    const calls: { metafields: { ownerId: string }[] }[] = [];
    const r = await syncMetafields({ shop, admin: okAdmin(calls), prisma, syncMetafields: true, now: NOW });
    expect(calls.map((c) => c.metafields.length)).toEqual([25, 5]);
    expect(r.written).toBe(30);
    const mf = calls[0]?.metafields[0] as unknown as Record<string, string>;
    expect(mf).toMatchObject({ namespace: "$app:omnibus", key: "compliance_state", type: "json" });
    const value = JSON.parse(mf.value as string);
    expect(value.version).toBe(1);
    expect(value.markets.FR).toMatchObject({
      status: "PROMO_WAVE",
      severity: "INFO",
      lowestPrice30dCents: 7000,
      lowestPrice30dFormatted: "70,00 €",
      maxLegalDiscountPct: 14,
      daysObserved: 30,
      isCompliant: true,
      updatedAt: NOW.toISOString(),
    });
    const sh = await prisma.syncHealth.findUnique({ where: { shop } });
    expect(sh?.lastMetafieldSyncAt?.toISOString()).toBe(NOW.toISOString());
  });

  it("is differential: second run writes nothing; changed stateHash writes only that variant", async () => {
    const shop = "m2.myshopify.com";
    await seedState(shop, 3);
    const calls: { metafields: { ownerId: string }[] }[] = [];
    await syncMetafields({ shop, admin: okAdmin(calls), prisma, syncMetafields: true, now: NOW });
    calls.length = 0;
    const again = await syncMetafields({ shop, admin: okAdmin(calls), prisma, syncMetafields: true, now: NOW });
    expect(again.written).toBe(0);
    expect(calls).toHaveLength(0);
    await prisma.variantMarketState.updateMany({
      where: { shop, variantId: "gid://shopify/ProductVariant/1" },
      data: { stateHash: "changed" },
    });
    await syncMetafields({ shop, admin: okAdmin(calls), prisma, syncMetafields: true, now: NOW });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.metafields.map((m) => m.ownerId)).toEqual(["gid://shopify/ProductVariant/1"]);
  });

  it("does not mark synced and records the error when userErrors are returned", async () => {
    const shop = "m3.myshopify.com";
    await seedState(shop, 1);
    const admin: AdminGraphql = async () => ({
      data: { metafieldsSet: { metafields: [], userErrors: [{ field: ["x"], message: "boom", code: "INVALID" }] } },
    });
    await expect(syncMetafields({ shop, admin, prisma, syncMetafields: true, now: NOW })).rejects.toThrow(/boom/);
    const st = await prisma.variantMarketState.findFirst({ where: { shop } });
    expect(st?.lastSyncedHash).toBeNull();
    const sh = await prisma.syncHealth.findUnique({ where: { shop } });
    expect(sh?.lastError).toContain("boom");
  });

  it("never mutates prices", async () => {
    const shop = "m4.myshopify.com";
    await seedState(shop, 1);
    const queries: string[] = [];
    await syncMetafields({
      shop, prisma, syncMetafields: true, now: NOW,
      admin: async (q) => {
        queries.push(q);
        return { data: { metafieldsSet: { metafields: [], userErrors: [] } } };
      },
    });
    expect(queries.join("\n")).not.toContain("productVariantsBulkUpdate");
  });

  it("emits Flow triggers only for changed DEVIATION states", async () => {
    const shop = "m5.myshopify.com";
    await seedState(shop, 1, { status: "DEVIATION", severity: "DEVIATION" });
    await seedState(`${shop}-x`, 0);
    await prisma.variantMarketState.create({
      data: { shop, variantId: "gid://shopify/ProductVariant/99", marketCode: "FR", channel: "ONLINE_STORE", stateHash: "z" },
    });
    const flows: { q: string; v: Record<string, unknown> }[] = [];
    const r = await syncMetafields({
      shop, prisma, syncMetafields: true, now: NOW,
      admin: async (q, v) => {
        if (q.includes("flowTriggerReceive")) {
          flows.push({ q, v });
          return { data: { flowTriggerReceive: { userErrors: [] } } };
        }
        return { data: { metafieldsSet: { metafields: [], userErrors: [] } } };
      },
    });
    expect(r.flowTriggers).toBe(1);
    expect(flows).toHaveLength(1);
    expect(flows[0]?.v.handle).toBe("omnibus_deviation_detected");
    const payload = flows[0]?.v.payload as Record<string, unknown>;
    expect(payload).toMatchObject({ variant_id: "gid://shopify/ProductVariant/0", market_code: "FR", severity: "DEVIATION" });
  });
});

describe("buildFlowTriggerPayload", () => {
  it("contains no PII and only flat primitives", () => {
    const p = buildFlowTriggerPayload({
      variantId: "v", marketCode: "FR", status: "DEVIATION", severity: "DEVIATION",
      reasonCodes: ["NO_REAL_REDUCTION"], maxLegalDiscountPct: 5, legalReferencePriceCents: 1000,
    });
    expect(p).toEqual({
      variant_id: "v", market_code: "FR", status: "DEVIATION", severity: "DEVIATION",
      reason_codes: "NO_REAL_REDUCTION", max_legal_discount_pct: 5, legal_reference_price_cents: 1000,
    });
  });
});
