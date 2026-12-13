import { execSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import {
  GENESIS_HASH,
  appendPriceEvent,
  canonicalPayload,
  computeRowHash,
  verifyVaultIntegrity,
  type PriceEventInput,
} from "../../app/vault/hash-chain.server";

const SHOP = "a.myshopify.com";
const input = (i: number, over: Partial<PriceEventInput> = {}): PriceEventInput => ({
  variantId: "gid://shopify/ProductVariant/1",
  marketCode: "FR",
  channel: "ONLINE_STORE",
  priceCents: 1000 + i,
  compareAtPriceCents: i % 2 === 0 ? null : 1500,
  currency: "EUR",
  productStatus: "ACTIVE",
  publishedOnOnlineStore: true,
  availableForSale: true,
  countsTowardLegalWindow: true,
  source: "webhook",
  observedAt: new Date(Date.UTC(2026, 10, 1 + i)),
  ...over,
});

describe("canonical payload & row hash", () => {
  it("matches the CONTRACTS.md canonical format", () => {
    const c = canonicalPayload({ seq: 1, shop: SHOP, ...input(0) });
    expect(c).toBe(
      `1|${SHOP}|gid://shopify/ProductVariant/1|FR|ONLINE_STORE|1000|null|EUR|ACTIVE|1|1|1|webhook|2026-11-01T00:00:00.000Z`,
    );
    const expected = createHash("sha256").update(`GENESIS|${c}`).digest("hex");
    expect(computeRowHash(GENESIS_HASH, c)).toBe(expected);
  });
});

describe("hash chain (sqlite)", () => {
  let prisma: PrismaClient;
  beforeAll(() => {
    const dir = mkdtempSync(join(tmpdir(), "omnibus-vault-"));
    const url = `file:${join(dir, "t.db")}`;
    execSync("npx prisma migrate deploy", { env: { ...process.env, DATABASE_URL: url }, stdio: "pipe" });
    prisma = new PrismaClient({ datasources: { db: { url } } });
  });
  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it("empty vault verifies", async () => {
    expect(await verifyVaultIntegrity("empty.myshopify.com", prisma)).toEqual({ valid: true, checked: 0 });
  });

  it("chains rows from GENESIS and verifies", async () => {
    const rows = [];
    for (let i = 0; i < 5; i++) rows.push(await appendPriceEvent(SHOP, input(i), prisma));
    expect(rows.map((r) => r.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(rows[0]?.prevHash).toBe("GENESIS");
    expect(rows[1]?.prevHash).toBe(rows[0]?.rowHash);
    expect(await verifyVaultIntegrity(SHOP, prisma)).toEqual({ valid: true, checked: 5 });
  });

  it("isolates chains per shop", async () => {
    const r = await appendPriceEvent("b.myshopify.com", input(0), prisma);
    expect(r.seq).toBe(1);
    expect(r.prevHash).toBe("GENESIS");
  });

  it("detects tampered priceCents at the exact seq", async () => {
    await prisma.priceEvent.update({ where: { shop_seq: { shop: SHOP, seq: 2 } }, data: { priceCents: 1 } });
    expect(await verifyVaultIntegrity(SHOP, prisma)).toMatchObject({ valid: false, brokenAtSeq: 2 });
  });

  it("detects tampered observedAt and broken prevHash linkage", async () => {
    await prisma.priceEvent.update({ where: { shop_seq: { shop: SHOP, seq: 2 }}, data: { priceCents: 1001 } });
    expect(await verifyVaultIntegrity(SHOP, prisma)).toEqual({ valid: true, checked: 5 });
    await prisma.priceEvent.update({
      where: { shop_seq: { shop: SHOP, seq: 4 } },
      data: { observedAt: new Date("2020-01-01T00:00:00Z") },
    });
    expect(await verifyVaultIntegrity(SHOP, prisma)).toMatchObject({ valid: false, brokenAtSeq: 4 });
  });

  it("detects deleted rows (seq gap)", async () => {
    await prisma.priceEvent.delete({ where: { shop_seq: { shop: SHOP, seq: 3 } } });
    expect(await verifyVaultIntegrity(SHOP, prisma)).toMatchObject({ valid: false });
  });
});

import {
  anchorDailyVault,
  buildTimeStampReq,
  merkleRoot,
  verifyDailyAnchor,
  type TsaTransport,
} from "../../app/vault/rfc3161.server";

const sha = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");

describe("merkle root", () => {
  it("is deterministic, order-sensitive, and matches a hand-computed tree", () => {
    const [a, b, c] = ["a", "b", "c"].map(sha) as [string, string, string];
    const h = (x: string, y: string): string => sha(Buffer.concat([Buffer.from(x, "hex"), Buffer.from(y, "hex")]));
    expect(merkleRoot([a])).toBe(a);
    expect(merkleRoot([a, b])).toBe(h(a, b));
    expect(merkleRoot([a, b, c])).toBe(h(h(a, b), c));
    expect(merkleRoot([a, b, c])).toBe(merkleRoot([a, b, c]));
    expect(merkleRoot([b, a])).not.toBe(merkleRoot([a, b]));
    expect(merkleRoot([])).toBe(sha(""));
  });
});

describe("TimeStampReq DER", () => {
  it("encodes version, SHA-256 imprint, nonce and certReq", () => {
    const digest = Buffer.alloc(32, 7);
    const der = buildTimeStampReq(digest, 5n).toString("hex");
    expect(der).toBe(
      "303c" + "020101" + "3031" + "300d06096086480165030402010500" + "0420" + "07".repeat(32) + "020105" + "0101ff",
    );
  });
});

describe("daily anchor (sqlite, mocked TSA)", () => {
  let prisma: PrismaClient;
  const shop = "anchor.myshopify.com";
  const day = "2026-11-02";
  const seen: { url: string; body: Buffer }[] = [];
  // PKIStatusInfo{status 0} only: 30 03 02 01 00, wrapped in outer SEQUENCE
  const okResp = Buffer.from("3005" + "3003020100", "hex");
  const transport: TsaTransport = async (url, body) => {
    seen.push({ url, body });
    return okResp;
  };

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "omnibus-anchor-"));
    const url = `file:${join(dir, "t.db")}`;
    execSync("npx prisma migrate deploy", { env: { ...process.env, DATABASE_URL: url }, stdio: "pipe" });
    prisma = new PrismaClient({ datasources: { db: { url } } });
    await appendPriceEvent(shop, input(0, { observedAt: new Date("2026-11-01T23:59:59Z") }), prisma);
    await appendPriceEvent(shop, input(1, { observedAt: new Date("2026-11-02T00:00:00Z") }), prisma);
    await appendPriceEvent(shop, input(2, { observedAt: new Date("2026-11-02T12:00:00Z") }), prisma);
    await appendPriceEvent(shop, input(3, { observedAt: new Date("2026-11-03T00:00:00Z") }), prisma);
  });
  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it("anchors only that UTC day's rowHashes, sends the root to the TSA, stores the token", async () => {
    const rows = await prisma.priceEvent.findMany({ where: { shop, seq: { in: [2, 3] } }, orderBy: { seq: "asc" } });
    const expectedRoot = merkleRoot(rows.map((r) => r.rowHash));
    const a = await anchorDailyVault(shop, day, prisma, { transport, tsaUrl: "https://tsa.test/tsr" });
    expect(a.merkleRoot).toBe(expectedRoot);
    expect(a.eventCount).toBe(2);
    expect(a.tsaTokenBase64).toBe(okResp.toString("base64"));
    expect(a.tsaUrl).toBe("https://tsa.test/tsr");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("https://tsa.test/tsr");
    expect(seen[0]?.body.includes(Buffer.from(expectedRoot, "hex"))).toBe(true);
    expect(await verifyDailyAnchor(shop, day, prisma)).toEqual({ valid: true, eventCount: 2 });
  });

  it("is idempotent per (shop, day): no second TSA call", async () => {
    const again = await anchorDailyVault(shop, day, prisma, { transport, tsaUrl: "https://tsa.test/tsr" });
    expect(again.eventCount).toBe(2);
    expect(seen).toHaveLength(1);
  });

  it("rejects a non-granted TSA response", async () => {
    const bad: TsaTransport = async () => Buffer.from("3005" + "3003020102", "hex");
    await expect(
      anchorDailyVault(shop, "2026-11-03", prisma, { transport: bad, tsaUrl: "https://tsa.test/tsr" }),
    ).rejects.toThrow(/TSA/);
    expect(await prisma.dailyAnchor.count({ where: { shop, anchorDate: "2026-11-03" } })).toBe(0);
  });

  it("detects Merkle mismatch when a row of the anchored day is tampered", async () => {
    await prisma.priceEvent.update({ where: { shop_seq: { shop, seq: 3 } }, data: { rowHash: "f".repeat(64) } });
    expect(await verifyDailyAnchor(shop, day, prisma)).toMatchObject({ valid: false });
  });

  it("detects tail truncation of the anchored day via eventCount", async () => {
    await prisma.priceEvent.delete({ where: { shop_seq: { shop, seq: 3 } } });
    expect(await verifyDailyAnchor(shop, day, prisma)).toMatchObject({ valid: false });
  });
});
