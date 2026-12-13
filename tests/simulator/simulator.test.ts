import { execSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { appendPriceEvent } from "../../app/vault/hash-chain.server";
import {
  exportAdjustedCsv,
  parseSimulationCsv,
  resolveScopeVariants,
  runSimulation,
} from "../../app/simulator.server";

let prisma: PrismaClient;
beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), "sim-"));
  const url = `file:${join(dir, "test.db")}`;
  execSync("npx prisma migrate deploy", { env: { ...process.env, DATABASE_URL: url }, stdio: "pipe" });
  prisma = new PrismaClient({ datasources: { db: { url } } });
});
afterAll(async () => {
  await prisma.$disconnect();
});

const SHOP = "sim.myshopify.com";
const NOW = new Date("2026-06-30T12:00:00Z");
const daysAgo = (d: number): Date => new Date(NOW.getTime() - d * 86_400_000);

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
      observedAt: daysAgo(d),
    }, prisma);
  }
}

describe("parseSimulationCsv", () => {
  it("parses integer cents and reports bad rows", () => {
    const r = parseSimulationCsv(
      ["variant_id,market_code,price,compare_at_price", "v1,FR,79.90,100.00", "v2,FR,abc,10", "v3,DE,5,", ""].join("\n"),
    );
    expect(r.rows).toEqual([
      { variantId: "v1", marketCode: "FR", priceCents: 7990, compareAtPriceCents: 10000 },
      { variantId: "v3", marketCode: "DE", priceCents: 500, compareAtPriceCents: null },
    ]);
    expect(r.errors.map((e) => e.line)).toEqual([3]);
  });
});

describe("runSimulation", () => {
  it("flags a compare-at above the 30d low, with gap and nextSafeDate, and writes nothing", async () => {
    await seed("sim-a", [[40, 10000], [20, 8000], [10, 9500]]);
    const before = await prisma.priceEvent.count();
    const r = await runSimulation({
      shop: SHOP,
      prisma,
      now: NOW,
      rows: [{ variantId: "sim-a", marketCode: "FR", priceCents: 6000, compareAtPriceCents: 9000 }],
    });
    expect(await prisma.priceEvent.count()).toBe(before);
    expect(r.summary).toMatchObject({ ok: 0, warning: 0, deviation: 1 });
    const row = r.rows[0]!;
    expect(row.legalReferencePriceCents).toBe(8000);
    expect(row.priceGapCents).toBe(1000);
    expect(row.reasonCodes).toContain("COMPARE_AT_EXCEEDS_30D_LOW");
    expect(row.nextSafeDate).toMatch(/^2026-/);
  });

  it("counts a compliant promo as OK", async () => {
    await seed("sim-b", [[40, 10000]]);
    const r = await runSimulation({
      shop: SHOP,
      prisma,
      now: NOW,
      rows: [{ variantId: "sim-b", marketCode: "FR", priceCents: 7000, compareAtPriceCents: 10000 }],
    });
    expect(r.summary).toMatchObject({ ok: 1, deviation: 0 });
  });

  it("applies Soldes FR eligibility: product offered < 30d before Soldes start warns", async () => {
    await seed("sim-c", [[10, 10000]]);
    await prisma.variantMeta.create({ data: { shop: SHOP, variantId: "sim-c", productFirstPublishedAt: daysAgo(10) } });
    const r = await runSimulation({
      shop: SHOP,
      prisma,
      now: NOW,
      soldesStartDate: "2026-06-30T00:00:00Z",
      rows: [{ variantId: "sim-c", marketCode: "FR", priceCents: 7000, compareAtPriceCents: 10000 }],
    });
    expect(r.rows[0]!.reasonCodes).toContain("SOLDES_FR_UNDER_30D");
    expect(r.summary.warning + r.summary.deviation).toBe(1);
  });

  it("does not flag Soldes when the product is old enough", async () => {
    await seed("sim-d", [[60, 10000]]);
    const r = await runSimulation({
      shop: SHOP,
      prisma,
      now: NOW,
      soldesStartDate: "2026-06-30T00:00:00Z",
      rows: [{ variantId: "sim-d", marketCode: "FR", priceCents: 7000, compareAtPriceCents: 10000 }],
    });
    expect(r.rows[0]!.reasonCodes).not.toContain("SOLDES_FR_UNDER_30D");
  });

  it("builds rows from a discount % over the current price", async () => {
    const r = await runSimulation({
      shop: SHOP,
      prisma,
      now: NOW,
      discountPct: 30,
      rows: [{ variantId: "sim-b", marketCode: "FR" }],
    });
    expect(r.rows[0]).toMatchObject({ priceCents: 7000, compareAtPriceCents: 10000 });
  });
});

describe("exportAdjustedCsv", () => {
  it("aligns compare-at to the legal floor for deviations and keeps OK rows", async () => {
    const r = await runSimulation({
      shop: SHOP,
      prisma,
      now: NOW,
      rows: [
        { variantId: "sim-a", marketCode: "FR", priceCents: 6000, compareAtPriceCents: 10000 },
        { variantId: "sim-b", marketCode: "FR", priceCents: 7000, compareAtPriceCents: 10000 },
      ],
    });
    const lines = exportAdjustedCsv(r).trim().split("\n");
    expect(lines[0]).toBe("variant_id,market_code,price,compare_at_price,status,adjustment");
    expect(lines[1]).toBe("sim-a,FR,60.00,80.00,DEVIATION,COMPARE_AT_ALIGNED_TO_30D_LOW");
    expect(lines[2]).toBe("sim-b,FR,70.00,100.00,OK,NONE");
  });
});

describe("resolveScopeVariants", () => {
  it("resolves a collection and a tag via GraphQL", async () => {
    const calls: string[] = [];
    const admin = async (query: string) => {
      calls.push(query);
      return query.includes("collection(")
        ? { data: { collection: { products: { nodes: [{ variants: { nodes: [{ id: "v1" }, { id: "v2" }] } }] } } } }
        : { data: { products: { nodes: [{ variants: { nodes: [{ id: "v3" }] } }] } } };
    };
    expect(await resolveScopeVariants(admin, "COLLECTION", "gid://c/1")).toEqual(["v1", "v2"]);
    expect(await resolveScopeVariants(admin, "TAG", "summer")).toEqual(["v3"]);
    expect(calls).toHaveLength(2);
  });
});
