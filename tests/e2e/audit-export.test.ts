import { execSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { appendPriceEvent } from "../../app/vault/hash-chain.server";
import type { PriceEventInput } from "../../app/vault/hash-chain.server";
import { buildAuditExport, verifyVaultAction } from "../../app/audit.server";

let prisma: PrismaClient;
beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), "audit-"));
  const url = `file:${join(dir, "test.db")}`;
  execSync("npx prisma migrate deploy", { env: { ...process.env, DATABASE_URL: url }, stdio: "pipe" });
  prisma = new PrismaClient({ datasources: { db: { url } } });
});
afterAll(async () => {
  await prisma.$disconnect();
});

const SHOP = "audit.myshopify.com";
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
  observedAt: new Date("2026-11-01T10:00:00Z"),
  ...over,
});

beforeAll(async () => {
  await beforeAllSeed();
});
async function beforeAllSeed() {
  await appendPriceEvent(SHOP, ev({}), prisma);
  await appendPriceEvent(SHOP, ev({ priceCents: 8000, compareAtPriceCents: 10000, observedAt: new Date("2026-11-10T10:00:00Z") }), prisma);
  await appendPriceEvent(SHOP, ev({ variantId: "gid://v/2", priceCents: 500, source: "order_bootstrap", observedAt: new Date("2026-11-11T10:00:00Z") }), prisma);
  await appendPriceEvent(SHOP, ev({ marketCode: "DE", priceCents: 9000, observedAt: new Date("2026-11-12T10:00:00Z") }), prisma);
  await prisma.dailyAnchor.create({
    data: { shop: SHOP, anchorDate: "2026-11-10", merkleRoot: "ab".repeat(32), eventCount: 1, tsaTokenBase64: "VFNBVE9LRU4=", tsaUrl: "https://tsa.test" },
  });
  await prisma.variantMarketState.create({
    data: { shop: SHOP, variantId: "gid://v/1", marketCode: "FR", channel: "ONLINE_STORE", reasonCodes: JSON.stringify(["UNTRACKED_PUBLIC_DISCOUNT_ACTIVE"]), stateHash: "h" },
  });
  await prisma.alertAcknowledgement.create({
    data: { shop: SHOP, variantId: "gid://v/1", marketCode: "FR", reasonCode: "X", acknowledgedBy: "ops", note: "vu", acknowledgedAt: new Date("2026-11-15T10:00:00Z") },
  });
}

describe("buildAuditExport", () => {
  it("CSV filters by variant, market and date range and includes hash columns + merkleRoot", async () => {
    const r = await buildAuditExport(prisma, {
      shop: SHOP, variantId: "gid://v/1", marketCode: "FR",
      from: new Date("2026-11-01T00:00:00Z"), to: new Date("2026-11-30T23:59:59Z"),
    });
    const lines = r.csv.trim().split("\n");
    expect(lines[0]).toBe("seq,observedAt,variantId,marketCode,channel,priceCents,compareAtPriceCents,currency,countsTowardLegalWindow,source,prevHash,rowHash,merkleRoot");
    expect(lines).toHaveLength(3);
    expect(r.rowCount).toBe(2);
    expect(lines[2]).toContain(",8000,10000,");
    expect(lines[2]?.endsWith(`,${"ab".repeat(32)}`)).toBe(true); // row on anchored day
    expect(lines[1]?.endsWith(",")).toBe(true); // no anchor that day -> empty
  });

  it("date range excludes out-of-range rows", async () => {
    const r = await buildAuditExport(prisma, { shop: SHOP, from: new Date("2026-11-11T00:00:00Z"), to: new Date("2026-11-30T00:00:00Z") });
    expect(r.rowCount).toBe(2);
  });

  it("dossier is printable HTML with curve, discounts, order-proof count, acks, TSA bundle", async () => {
    const r = await buildAuditExport(prisma, { shop: SHOP, from: new Date("2026-11-01T00:00:00Z"), to: new Date("2026-11-30T23:59:59Z") });
    expect(r.html).toContain("@media print");
    expect(r.html).toContain("UNTRACKED_PUBLIC_DISCOUNT_ACTIVE");
    expect(r.html).toContain("VFNBVE9LRU4=");
    expect(r.html).toContain("Preuves de commandes anonymisées : 1");
    expect(r.html).toContain("ops");
    expect(r.html).toContain("80.00");
    expect(r.html).not.toContain("<script");
    expect(r.orderProofCount).toBe(1);
  });

  it("records an AuditExport row with the file sha256", async () => {
    const r = await buildAuditExport(prisma, { shop: SHOP, from: new Date("2026-11-01T00:00:00Z"), to: new Date("2026-11-30T23:59:59Z") });
    const row = await prisma.auditExport.findFirst({ where: { shop: SHOP }, orderBy: { createdAt: "desc" } });
    expect(row).toMatchObject({ format: "CSV", rowCount: r.rowCount, fileSha256: r.csvSha256 });
  });

  it("escapes CSV-hostile values", async () => {
    const r = await buildAuditExport(prisma, { shop: SHOP, variantId: 'x"y,z', from: new Date("2026-01-01"), to: new Date("2026-12-31") });
    expect(r.rowCount).toBe(0);
  });
});

describe("verifyVaultAction", () => {
  it("reports valid chain", async () => {
    expect(await verifyVaultAction(prisma, SHOP)).toMatchObject({ valid: true, checked: 4 });
  });
  it("detects tampering", async () => {
    await prisma.$executeRawUnsafe(`UPDATE PriceEvent SET priceCents = 1 WHERE shop = '${SHOP}' AND seq = 2`);
    expect(await verifyVaultAction(prisma, SHOP)).toMatchObject({ valid: false, brokenAtSeq: 2 });
  });
});
