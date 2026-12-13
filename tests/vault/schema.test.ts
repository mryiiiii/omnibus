import { execSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";

const MODELS = [
  "ShopSettings",
  "MarketConfig",
  "PriceEvent",
  "DailyAnchor",
  "VariantMarketState",
  "ExemptionRule",
  "AlertAcknowledgement",
  "AlignmentBatch",
  "AlignmentBatchItem",
  "SyncHealth",
  "AuditExport",
];

const schema = readFileSync("prisma/schema.prisma", "utf8");

describe("prisma schema (static)", () => {
  it.each(MODELS)("declares model %s", (m) => {
    expect(schema).toMatch(new RegExp(`^model ${m} \\{`, "m"));
  });

  it("uses no SQLite-only constructs (PostgreSQL-compatible)", () => {
    expect(schema).not.toMatch(/@db\.\w*Lite/i);
    expect(schema).not.toMatch(/\bFloat\b/); // integer cents only
  });

  it("has a committed dev migration", () => {
    expect(existsSync("prisma/migrations")).toBe(true);
    const dirs = readdirSync("prisma/migrations").filter((d) => !d.endsWith(".toml"));
    expect(dirs.length).toBeGreaterThan(0);
  });
});

describe("prisma schema (runtime smoke)", () => {
  let prisma: PrismaClient;
  beforeAll(() => {
    const dir = mkdtempSync(join(tmpdir(), "omnibus-schema-"));
    const url = `file:${join(dir, "t.db")}`;
    execSync("npx prisma migrate deploy", { env: { ...process.env, DATABASE_URL: url }, stdio: "pipe" });
    prisma = new PrismaClient({ datasources: { db: { url } } });
  });
  afterAll(async () => {
    await prisma?.$disconnect();
  });

  const ev = (seq: number, over: Record<string, unknown> = {}) => ({
    shop: "a.myshopify.com",
    seq,
    variantId: "gid://shopify/ProductVariant/1",
    marketCode: "FR",
    channel: "ONLINE_STORE",
    priceCents: 1000,
    compareAtPriceCents: null,
    currency: "EUR",
    productStatus: "ACTIVE",
    publishedOnOnlineStore: true,
    availableForSale: true,
    countsTowardLegalWindow: true,
    source: "webhook",
    observedAt: new Date("2026-11-01T00:00:00Z"),
    prevHash: "GENESIS",
    rowHash: `h${seq}`,
    ...over,
  });

  it("stores PriceEvent with integer cents and enforces (shop, seq) uniqueness", async () => {
    await prisma.priceEvent.create({ data: ev(1) });
    await expect(prisma.priceEvent.create({ data: ev(1) })).rejects.toThrow();
    const row = await prisma.priceEvent.findFirstOrThrow({ where: { shop: "a.myshopify.com" } });
    expect(row.priceCents).toBe(1000);
    expect(row.compareAtPriceCents).toBeNull();
  });

  it("links AlignmentBatch -> AlignmentBatchItem and DailyAnchor per (shop, date)", async () => {
    const batch = await prisma.alignmentBatch.create({
      data: {
        shop: "a.myshopify.com",
        rollbackExpiresAt: new Date("2026-11-08T00:00:00Z"),
        items: {
          create: [
            {
              variantId: "v1",
              productId: "p1",
              previousPriceCents: 1000,
              previousCompareAtPriceCents: 1500,
              newCompareAtPriceCents: 1200,
            },
          ],
        },
      },
      include: { items: true },
    });
    expect(batch.status).toBe("PENDING");
    expect(batch.items).toHaveLength(1);

    const anchor = { shop: "a.myshopify.com", anchorDate: "2026-11-01", merkleRoot: "r", eventCount: 1 };
    await prisma.dailyAnchor.create({ data: anchor });
    await expect(prisma.dailyAnchor.create({ data: anchor })).rejects.toThrow();
  });

  it("creates settings/config/state/exemption/ack/sync/export rows", async () => {
    const shop = "b.myshopify.com";
    const s = await prisma.shopSettings.create({ data: { shop } });
    expect(s.shadowMode).toBe(true);
    await prisma.marketConfig.create({ data: { shop, marketCode: "FR" } });
    await prisma.variantMarketState.create({
      data: { shop, variantId: "v1", marketCode: "FR", channel: "ONLINE_STORE", stateHash: "x" },
    });
    await prisma.exemptionRule.create({
      data: { shop, scopeType: "PRODUCT", scopeId: "p1", exemption: "EXEMPT_PERISHABLE" },
    });
    await prisma.alertAcknowledgement.create({
      data: { shop, variantId: "v1", marketCode: "FR", reasonCode: "NO_REAL_REDUCTION" },
    });
    await prisma.syncHealth.create({ data: { shop } });
    await prisma.auditExport.create({
      data: { shop, rangeStart: new Date("2026-10-01"), rangeEnd: new Date("2026-11-01"), format: "CSV", rowCount: 0, fileSha256: "z" },
    });
    expect(await prisma.shopSettings.count({ where: { shop } })).toBe(1);
  });
});
