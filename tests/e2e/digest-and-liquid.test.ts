import { execSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { appendPriceEvent } from "../../app/vault/hash-chain.server";
import type { PriceEventInput } from "../../app/vault/hash-chain.server";
import { buildWeeklyDigest, sendWeeklyDigest, FLOW_WEEKLY_DIGEST_HANDLE } from "../../app/shopify/weekly-digest.server";

let prisma: PrismaClient;
beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), "digest-"));
  const url = `file:${join(dir, "test.db")}`;
  execSync("npx prisma migrate deploy", { env: { ...process.env, DATABASE_URL: url }, stdio: "pipe" });
  prisma = new PrismaClient({ datasources: { db: { url } } });
});
afterAll(async () => {
  await prisma.$disconnect();
});

const SHOP = "digest.myshopify.com";
const NOW = new Date("2026-12-05T10:00:00Z");
const ev = (over: Partial<PriceEventInput>): PriceEventInput => ({
  variantId: "gid://v/1",
  marketCode: "FR",
  channel: "ONLINE_STORE",
  priceCents: 10000,
  compareAtPriceCents: null,
  currency: "EUR",
  productStatus: "ACTIVE",
  publishedOnOnlineStore: true,
  availableForSale: true,
  countsTowardLegalWindow: true,
  source: "webhook",
  observedAt: new Date("2026-09-01T10:00:00Z"),
  ...over,
});
const state = (variantId: string, severity: string, reasons: string[], updatedAt: Date) =>
  prisma.variantMarketState.create({
    data: { shop: SHOP, variantId, marketCode: "FR", channel: "ONLINE_STORE", severity, status: severity, reasonCodes: JSON.stringify(reasons), stateHash: "h", updatedAt },
  });

beforeAll(async () => {
  // v/1: price drop on 2026-11-03 -> 30d cooldown ended 2026-12-03 (inside last 7 days)
  await appendPriceEvent(SHOP, ev({}), prisma);
  await appendPriceEvent(SHOP, ev({ priceCents: 8000, observedAt: new Date("2026-11-03T10:00:00Z") }), prisma);
  // v/2: price drop 2026-11-25 -> still cooling down
  await appendPriceEvent(SHOP, ev({ variantId: "gid://v/2" }), prisma);
  await appendPriceEvent(SHOP, ev({ variantId: "gid://v/2", priceCents: 7000, observedAt: new Date("2026-11-25T10:00:00Z") }), prisma);
  await state("gid://v/1", "DEVIATION", ["COMPARE_AT_EXCEEDS_30D_LOW"], new Date("2026-12-03T10:00:00Z"));
  await state("gid://v/2", "DEVIATION", ["NO_REAL_REDUCTION"], new Date("2026-11-01T10:00:00Z")); // old
  await state("gid://v/3", "WARNING", ["UNTRACKED_PUBLIC_DISCOUNT_ACTIVE"], new Date("2026-12-04T10:00:00Z"));
  await prisma.syncHealth.create({
    data: { shop: SHOP, lastWebhookAt: new Date("2026-12-05T09:00:00Z"), lastMetafieldSyncAt: new Date("2026-12-05T08:00:00Z"), consecutiveFailures: 2, lastError: "boom" },
  });
  await prisma.variantMarketState.create({
    data: { shop: "other.myshopify.com", variantId: "gid://v/9", marketCode: "FR", channel: "ONLINE_STORE", severity: "DEVIATION", reasonCodes: "[]", stateHash: "h", updatedAt: new Date("2026-12-04T10:00:00Z") },
  });
});

describe("buildWeeklyDigest", () => {
  it("lists only deviations from the last 7 days, shop-scoped", async () => {
    const d = await buildWeeklyDigest({ shop: SHOP, prisma, now: NOW });
    expect(d.newDeviations.map((x) => x.variantId)).toEqual(["gid://v/1"]);
    expect(d.newDeviations[0]?.reasonCodes).toEqual(["COMPARE_AT_EXCEEDS_30D_LOW"]);
  });
  it("lists SKUs that exited cooldown during the week", async () => {
    const d = await buildWeeklyDigest({ shop: SHOP, prisma, now: NOW });
    expect(d.skusExitingCooldown).toEqual(["gid://v/1"]);
  });
  it("lists active public discounts and sync health", async () => {
    const d = await buildWeeklyDigest({ shop: SHOP, prisma, now: NOW });
    expect(d.activePublicDiscounts.map((x) => x.variantId)).toEqual(["gid://v/3"]);
    expect(d.syncHealth.consecutiveFailures).toBe(2);
    expect(d.syncHealth.lastError).toBe("boom");
    expect(d.periodEnd).toBe(NOW.toISOString());
  });
  it("returns an empty-safe sync health when no row exists", async () => {
    const d = await buildWeeklyDigest({ shop: "none.myshopify.com", prisma, now: NOW });
    expect(d.newDeviations).toEqual([]);
    expect(d.syncHealth.consecutiveFailures).toBe(0);
  });
});

describe("sendWeeklyDigest", () => {
  it("fires the omnibus_weekly_digest Flow trigger with the digest payload and no price mutation", async () => {
    const calls: { query: string; vars: Record<string, unknown> }[] = [];
    const admin = async (query: string, vars: Record<string, unknown>) => {
      calls.push({ query, vars });
      return { data: { flowTriggerReceive: { userErrors: [] } } };
    };
    const d = await buildWeeklyDigest({ shop: SHOP, prisma, now: NOW });
    await sendWeeklyDigest({ admin, digest: d });
    expect(calls).toHaveLength(1);
    expect(FLOW_WEEKLY_DIGEST_HANDLE).toBe("omnibus_weekly_digest");
    expect(calls[0]?.vars.handle).toBe("omnibus_weekly_digest");
    expect(calls[0]?.query).not.toContain("productVariantsBulkUpdate");
    expect(JSON.stringify(calls[0]?.vars.payload)).toContain("gid://v/1");
  });
  it("throws on userErrors", async () => {
    const admin = async () => ({ data: { flowTriggerReceive: { userErrors: [{ message: "nope" }] } } });
    const d = await buildWeeklyDigest({ shop: SHOP, prisma, now: NOW });
    await expect(sendWeeklyDigest({ admin, digest: d })).rejects.toThrow(/nope/);
  });
});

describe("omnibus-reference-price.liquid", () => {
  const liquid = readFileSync(join(__dirname, "../../extensions/omnibus-price-block/blocks/omnibus-reference-price.liquid"), "utf8");
  it("contains zero <script tags", () => {
    expect(liquid.match(/<script/gi)).toBeNull();
  });
  it("reads the $app:omnibus compliance_state variant metafield and has a schema", () => {
    expect(liquid).toContain("metafields['$app:omnibus'].compliance_state");
    expect(liquid).toContain("{% schema %}");
    expect(liquid).toContain('"target": "section"');
  });
  it("has no inline event handlers or javascript: URLs", () => {
    expect(liquid).not.toMatch(/\son[a-z]+\s*=/i);
    expect(liquid).not.toMatch(/javascript:/i);
  });
});
