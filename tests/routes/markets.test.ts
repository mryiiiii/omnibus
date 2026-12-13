import { execSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import {
  detectFxMode,
  disableMarket,
  loadMarkets,
  saveMarketConfig,
} from "../../app/markets.server";

let prisma: PrismaClient;
beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), "mkts-"));
  const url = `file:${join(dir, "test.db")}`;
  execSync("npx prisma migrate deploy", { env: { ...process.env, DATABASE_URL: url }, stdio: "pipe" });
  prisma = new PrismaClient({ datasources: { db: { url } } });
});
afterAll(async () => {
  await prisma.$disconnect();
});

const SHOP = "mkts.myshopify.com";
const base = {
  includeServices: false,
  allowProgressiveFreeze: false,
  enableSoldesCheck: false,
  fxRoundingToleranceCents: 0,
};

describe("detectFxMode", () => {
  it("EUR is FIXED; PLN/SEK/DKK/RON are DYNAMIC_FX", () => {
    expect(detectFxMode("EUR")).toBe("FIXED");
    for (const c of ["PLN", "SEK", "DKK", "RON"]) expect(detectFxMode(c)).toBe("DYNAMIC_FX");
  });
});

describe("loadMarkets", () => {
  it("lists all 9 markets disabled by default with profile defaults and FR lock", async () => {
    const { markets } = await loadMarkets(prisma, "fresh.myshopify.com");
    expect(markets).toHaveLength(9);
    expect(markets.every((m) => !m.enabled)).toBe(true);
    const fr = markets.find((m) => m.marketCode === "FR")!;
    expect(fr).toMatchObject({ includeServices: true, includeServicesLocked: true, enableSoldesCheck: true, allowProgressiveFreeze: true });
    const pl = markets.find((m) => m.marketCode === "PL")!;
    expect(pl).toMatchObject({ currency: "PLN", fxMode: "DYNAMIC_FX", includeServicesLocked: false });
  });
});

describe("saveMarketConfig", () => {
  it("enables a DYNAMIC_FX market with auto-detected mode and tolerance", async () => {
    const r = await saveMarketConfig(prisma, SHOP, { ...base, marketCode: "PL", currency: "PLN", fxRoundingToleranceCents: 150 });
    expect(r).toMatchObject({ ok: true });
    const row = await prisma.marketConfig.findUniqueOrThrow({ where: { shop_marketCode: { shop: SHOP, marketCode: "PL" } } });
    expect(row).toMatchObject({ fxMode: "DYNAMIC_FX", fxRoundingToleranceCents: 150, currency: "PLN" });
    const pl = (await loadMarkets(prisma, SHOP)).markets.find((m) => m.marketCode === "PL")!;
    expect(pl.enabled).toBe(true);
  });

  it("forces tolerance to 0 on FIXED markets", async () => {
    await saveMarketConfig(prisma, SHOP, { ...base, marketCode: "DE", currency: "EUR", fxRoundingToleranceCents: 50 });
    const row = await prisma.marketConfig.findUniqueOrThrow({ where: { shop_marketCode: { shop: SHOP, marketCode: "DE" } } });
    expect(row).toMatchObject({ fxMode: "FIXED", fxRoundingToleranceCents: 0 });
  });

  it("rejects negative or non-integer tolerance", async () => {
    for (const t of [-1, 1.5, Number.NaN]) {
      const r = await saveMarketConfig(prisma, SHOP, { ...base, marketCode: "SE", currency: "SEK", fxRoundingToleranceCents: t });
      expect(r.ok).toBe(false);
    }
  });

  it("FR legal lock: includeServices=false is rejected; true persists with Soldes", async () => {
    const bad = await saveMarketConfig(prisma, SHOP, { ...base, marketCode: "FR", currency: "EUR", includeServices: false });
    expect(bad).toMatchObject({ ok: false });
    const ok = await saveMarketConfig(prisma, SHOP, { ...base, marketCode: "FR", currency: "EUR", includeServices: true, allowProgressiveFreeze: true, enableSoldesCheck: true });
    expect(ok.ok).toBe(true);
    const row = await prisma.marketConfig.findUniqueOrThrow({ where: { shop_marketCode: { shop: SHOP, marketCode: "FR" } } });
    expect(row).toMatchObject({ includeServices: true, enableSoldesEligibilityCheck: true, allowProgressiveFreeze: true, maxContinuousWaveDays: 35 });
  });

  it("warns when disabling Soldes check or progressive freeze on FR", async () => {
    const r = await saveMarketConfig(prisma, SHOP, { ...base, marketCode: "FR", currency: "EUR", includeServices: true });
    expect(r.ok && r.warnings.length).toBeGreaterThan(0);
  });

  it("Soldes check is FR-only; other markets store false", async () => {
    await saveMarketConfig(prisma, SHOP, { ...base, marketCode: "NL", currency: "EUR", enableSoldesCheck: true });
    const row = await prisma.marketConfig.findUniqueOrThrow({ where: { shop_marketCode: { shop: SHOP, marketCode: "NL" } } });
    expect(row.enableSoldesEligibilityCheck).toBe(false);
  });

  it("rejects unknown market codes", async () => {
    const r = await saveMarketConfig(prisma, SHOP, { ...base, marketCode: "XX", currency: "EUR" });
    expect(r.ok).toBe(false);
  });

  it("is isolated per shop", async () => {
    expect(await prisma.marketConfig.count({ where: { shop: "other.myshopify.com" } })).toBe(0);
  });
});

describe("disableMarket", () => {
  it("removes the config but never touches the price ledger", async () => {
    const before = await prisma.priceEvent.count();
    const r = await disableMarket(prisma, SHOP, "DE");
    expect(r.ok).toBe(true);
    expect(await prisma.marketConfig.count({ where: { shop: SHOP, marketCode: "DE" } })).toBe(0);
    expect(await prisma.priceEvent.count()).toBe(before);
  });
});
