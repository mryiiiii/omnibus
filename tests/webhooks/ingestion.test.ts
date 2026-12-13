import { createHmac } from "node:crypto";
import { execSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import {
  handleWebhookRequest,
  verifyShopifyHmac,
  type WebhookTopic,
} from "../../app/shopify/webhooks.server";
import { verifyVaultIntegrity } from "../../app/vault/hash-chain.server";

let prisma: PrismaClient;
beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), "ingestion-"));
  const url = `file:${join(dir, "test.db")}`;
  execSync("npx prisma migrate deploy", { env: { ...process.env, DATABASE_URL: url }, stdio: "pipe" });
  prisma = new PrismaClient({ datasources: { db: { url } } });
});
afterAll(async () => {
  await prisma.$disconnect();
});

const SECRET = "test-secret";
const SHOP = "demo.myshopify.com";
const NOW = new Date("2026-12-01T10:00:00Z");

function req(topic: WebhookTopic, body: unknown, opts: { secret?: string; shop?: string } = {}): Request {
  const raw = JSON.stringify(body);
  const hmac = createHmac("sha256", opts.secret ?? SECRET).update(raw).digest("base64");
  return new Request("https://app.example/webhooks", {
    method: "POST",
    headers: {
      "x-shopify-hmac-sha256": hmac,
      "x-shopify-shop-domain": opts.shop ?? SHOP,
      "x-shopify-topic": topic,
    },
    body: raw,
  });
}
const call = (topic: WebhookTopic, body: unknown, opts?: { secret?: string; shop?: string }) =>
  handleWebhookRequest({ request: req(topic, body, opts), topic, prisma, secret: SECRET, now: NOW });

const product = (price: string, compareAt: string | null = null, status = "active") => ({
  id: 1,
  status,
  published_at: "2026-01-01T00:00:00Z",
  variants: [
    { admin_graphql_api_id: "gid://shopify/ProductVariant/11", price, compare_at_price: compareAt, inventory_quantity: 5, inventory_policy: "deny" },
  ],
});

describe("verifyShopifyHmac", () => {
  it("accepts valid and rejects tampered signatures", () => {
    const sig = createHmac("sha256", SECRET).update("abc").digest("base64");
    expect(verifyShopifyHmac("abc", sig, SECRET)).toBe(true);
    expect(verifyShopifyHmac("abd", sig, SECRET)).toBe(false);
    expect(verifyShopifyHmac("abc", null, SECRET)).toBe(false);
    expect(verifyShopifyHmac("abc", "short", SECRET)).toBe(false);
  });
});

describe("products/update", () => {
  it("rejects a bad HMAC with 401 and writes nothing", async () => {
    const res = await call("products/update", product("19.90"), { secret: "wrong" });
    expect(res.status).toBe(401);
    expect(await prisma.priceEvent.count({ where: { shop: SHOP } })).toBe(0);
  });

  it("records a PriceEvent, updates lastWebhookAt, returns 200", async () => {
    const res = await call("products/update", product("19.90", "29.90"));
    expect(res.status).toBe(200);
    const events = await prisma.priceEvent.findMany({ where: { shop: SHOP } });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      variantId: "gid://shopify/ProductVariant/11",
      priceCents: 1990,
      compareAtPriceCents: 2990,
      marketCode: "FR",
      channel: "ONLINE_STORE",
      source: "webhook",
      countsTowardLegalWindow: true,
    });
    const health = await prisma.syncHealth.findUnique({ where: { shop: SHOP } });
    expect(health?.lastWebhookAt?.toISOString()).toBe(NOW.toISOString());
  });

  it("is idempotent on replay, and appends on a real change", async () => {
    await call("products/update", product("19.90", "29.90"));
    await call("products/update", product("19.90", "29.90"));
    expect(await prisma.priceEvent.count({ where: { shop: SHOP } })).toBe(1);
    await call("products/update", product("14.90", "29.90"));
    expect(await prisma.priceEvent.count({ where: { shop: SHOP } })).toBe(2);
    expect((await verifyVaultIntegrity(SHOP, prisma)).valid).toBe(true);
  });

  it("logs ghost prices (draft) without counting toward the legal window", async () => {
    await call("products/update", product("14.90", "29.90", "draft"));
    const last = await prisma.priceEvent.findFirst({ where: { shop: SHOP }, orderBy: { seq: "desc" } });
    expect(last?.productStatus).toBe("DRAFT");
    expect(last?.countsTowardLegalWindow).toBe(false);
  });

  it("returns 200 on malformed payload and records lastError", async () => {
    const res = await call("products/update", { nope: true });
    expect(res.status).toBe(200);
    const health = await prisma.syncHealth.findUnique({ where: { shop: SHOP } });
    expect(health?.lastError).toBeTruthy();
  });

  it("never calls Shopify (no price mutation): handler has no admin dependency", async () => {
    const src = await import("node:fs").then((fs) => fs.readFileSync("app/shopify/webhooks.server.ts", "utf8"));
    expect(src).not.toMatch(/productVariantsBulkUpdate|productUpdate|\/admin\/api\//);
  });
});

describe("GDPR webhooks", () => {
  it("customers/data_request and customers/redact return 200 and store nothing (zero PII)", async () => {
    const before = await prisma.priceEvent.count({ where: { shop: SHOP } });
    expect((await call("customers/data_request", { customer: { id: 1 } })).status).toBe(200);
    expect((await call("customers/redact", { customer: { id: 1 } })).status).toBe(200);
    expect(await prisma.priceEvent.count({ where: { shop: SHOP } })).toBe(before);
  });

  it("rejects unsigned GDPR calls with 401", async () => {
    expect((await call("shop/redact", {}, { secret: "wrong" })).status).toBe(401);
    expect(await prisma.priceEvent.count({ where: { shop: SHOP } })).toBeGreaterThan(0);
  });

  it("shop/redact purges every row for the shop and spares other shops", async () => {
    const other = "other.myshopify.com";
    await call("products/update", product("9.90"), { shop: other });
    await prisma.shopSettings.upsert({ where: { shop: SHOP }, create: { shop: SHOP }, update: {} });
    await prisma.dailyAnchor.create({ data: { shop: SHOP, anchorDate: "2026-11-30", merkleRoot: "x", eventCount: 1 } });
    await prisma.alignmentBatch.create({
      data: { shop: SHOP, rollbackExpiresAt: NOW, items: { create: [{ variantId: "v", productId: "p", previousPriceCents: 1 }] } },
    });
    const res = await call("shop/redact", { shop_domain: SHOP });
    expect(res.status).toBe(200);
    expect(await prisma.priceEvent.count({ where: { shop: SHOP } })).toBe(0);
    expect(await prisma.syncHealth.count({ where: { shop: SHOP } })).toBe(0);
    expect(await prisma.shopSettings.count({ where: { shop: SHOP } })).toBe(0);
    expect(await prisma.dailyAnchor.count({ where: { shop: SHOP } })).toBe(0);
    expect(await prisma.alignmentBatch.count({ where: { shop: SHOP } })).toBe(0);
    expect(await prisma.alignmentBatchItem.count()).toBe(0);
    expect(await prisma.priceEvent.count({ where: { shop: other } })).toBe(1);
  });
});
