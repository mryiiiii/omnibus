import { createHmac } from "node:crypto";
import { execSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { authenticateAdmin, isAuthBypassed, verifyCronAuth } from "../../app/auth.server";
import { runDailyCron } from "../../app/cron.server";
import { refreshVariantState } from "../../app/state.server";
import { syncMarketCatalog } from "../../app/shopify/catalog-sync.server";
import { handleWebhookRequest, verifyShopifyHmac } from "../../app/shopify/webhooks.server";
import { appendPriceEvent } from "../../app/vault/hash-chain.server";
import { anchorDailyVault, verifyDailyAnchor } from "../../app/vault/rfc3161.server";

let prisma: PrismaClient;
beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), "state-sec-"));
  const url = `file:${join(dir, "test.db")}`;
  execSync("npx prisma migrate deploy", { env: { ...process.env, DATABASE_URL: url }, stdio: "pipe" });
  prisma = new PrismaClient({ datasources: { db: { url } } });
});
afterAll(async () => {
  await prisma.$disconnect();
});

const SHOP = "state.myshopify.com";
const V = "gid://shopify/ProductVariant/1";
const NOW = new Date("2026-06-30T12:00:00Z");
const daysAgo = (d: number): Date => new Date(NOW.getTime() - d * 86_400_000);

const catalog = (price: string, compareAt: string | null) => async () => ({
  data: {
    products: {
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        {
          id: "gid://shopify/Product/1",
          status: "ACTIVE",
          publishedAt: "2026-01-01T00:00:00Z",
          tags: ["perishable"],
          collections: { nodes: [{ id: "gid://shopify/Collection/9" }] },
          variants: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                id: V,
                availableForSale: true,
                inventoryItem: { requiresShipping: true },
                contextualPricing: {
                  price: { amount: price, currencyCode: "EUR" },
                  compareAtPrice: compareAt ? { amount: compareAt, currencyCode: "EUR" } : null,
                },
              },
            ],
          },
        },
      ],
    },
  },
});

describe("evaluated state is persisted", () => {
  afterEach(async () => {
    await prisma.exemptionRule.deleteMany();
    await prisma.variantMarketState.deleteMany();
    await prisma.variantMeta.deleteMany();
    await prisma.priceEvent.deleteMany();
  });

  const run = async (): Promise<void> => {
    await syncMarketCatalog({ shop: SHOP, countryCode: "FR", marketCode: "FR", admin: catalog("50.00", null), prisma, now: daysAgo(10) });
    await syncMarketCatalog({ shop: SHOP, countryCode: "FR", marketCode: "FR", admin: catalog("100.00", "150.00"), prisma, now: NOW });
  };
  const key = { shop_variantId_marketCode_channel: { shop: SHOP, variantId: V, marketCode: "FR", channel: "ONLINE_STORE" } };

  it("catalog sync stores severity, reason codes, reference price and product meta", async () => {
    await run();
    const st = await prisma.variantMarketState.findUnique({ where: key });
    expect(st?.severity).toBe("DEVIATION");
    expect(JSON.parse(st?.reasonCodes ?? "[]")).toContain("COMPARE_AT_EXCEEDS_30D_LOW");
    expect(st?.legalReferencePriceCents).toBe(5000);
    const meta = await prisma.variantMeta.findUnique({ where: { shop_variantId: { shop: SHOP, variantId: V } } });
    expect(meta?.productFirstPublishedAt?.toISOString()).toBe("2026-01-01T00:00:00.000Z");
    expect(JSON.parse(meta?.tags ?? "[]")).toEqual(["perishable"]);
  });

  it("applies merchant exemptions (tag scope) when evaluating", async () => {
    await run();
    await prisma.exemptionRule.create({
      data: { shop: SHOP, scopeType: "TAG", scopeId: "perishable", exemption: "EXEMPT_PERISHABLE", note: "fresh" },
    });
    await refreshVariantState(prisma, SHOP, V, "FR", "ONLINE_STORE");
    const st = await prisma.variantMarketState.findUnique({ where: key });
    expect(st?.status).toBe("EXEMPT");
  });

  it("products/update webhook persists state too", async () => {
    const body = JSON.stringify({
      admin_graphql_api_id: "gid://shopify/Product/1",
      status: "active",
      published_at: "2026-01-01T00:00:00Z",
      tags: "a, b",
      variants: [{ admin_graphql_api_id: V, price: "20.00", compare_at_price: null, inventory_quantity: 3, requires_shipping: true }],
    });
    const res = await handleWebhookRequest({
      request: new Request("https://x/webhooks/products/update", {
        method: "POST",
        headers: { "x-shopify-shop-domain": SHOP, "x-shopify-hmac-sha256": createHmac("sha256", "s3cret").update(body).digest("base64") },
        body,
      }),
      topic: "products/update",
      prisma,
      secret: "s3cret",
    });
    expect(res.status).toBe(200);
    expect(await prisma.variantMarketState.findUnique({ where: key })).not.toBeNull();
    const meta = await prisma.variantMeta.findUnique({ where: { shop_variantId: { shop: SHOP, variantId: V } } });
    expect(JSON.parse(meta?.tags ?? "[]")).toEqual(["a", "b"]);
  });
});

describe("sessions are revoked", () => {
  const hit = (topic: "app/uninstalled" | "shop/redact") => {
    const body = "{}";
    return handleWebhookRequest({
      request: new Request("https://x/", {
        method: "POST",
        headers: { "x-shopify-shop-domain": "sess.myshopify.com", "x-shopify-hmac-sha256": createHmac("sha256", "k").update(body).digest("base64") },
        body,
      }),
      topic,
      prisma,
      secret: "k",
    });
  };
  const seed = () => prisma.session.create({ data: { id: `offline_sess.myshopify.com_${Math.random()}`, shop: "sess.myshopify.com", state: "s", accessToken: "tok" } });

  it("app/uninstalled deletes the shop's sessions but keeps the ledger", async () => {
    await seed();
    await appendPriceEvent("sess.myshopify.com", { variantId: "v", marketCode: "FR", channel: "ONLINE_STORE", priceCents: 1, compareAtPriceCents: null, currency: "EUR", productStatus: "ACTIVE", publishedOnOnlineStore: true, availableForSale: true, countsTowardLegalWindow: true, source: "cron", observedAt: NOW }, prisma);
    expect((await hit("app/uninstalled")).status).toBe(200);
    expect(await prisma.session.count({ where: { shop: "sess.myshopify.com" } })).toBe(0);
    expect(await prisma.priceEvent.count({ where: { shop: "sess.myshopify.com" } })).toBe(1);
  });
  it("shop/redact also purges sessions", async () => {
    await seed();
    await hit("shop/redact");
    expect(await prisma.session.count({ where: { shop: "sess.myshopify.com" } })).toBe(0);
    expect(await prisma.priceEvent.count({ where: { shop: "sess.myshopify.com" } })).toBe(0);
  });
});

describe("webhook secret fails closed", () => {
  it("an empty secret never validates, even for an HMAC computed with an empty key", () => {
    const forged = createHmac("sha256", "").update("{}").digest("base64");
    expect(verifyShopifyHmac("{}", forged, "")).toBe(false);
    const res = handleWebhookRequest({
      request: new Request("https://x/", { method: "POST", headers: { "x-shopify-shop-domain": SHOP, "x-shopify-hmac-sha256": forged }, body: "{}" }),
      topic: "shop/redact",
      prisma,
      secret: "",
    });
    return expect(res.then((r) => r.status)).resolves.toBe(401);
  });
});

describe("auth bypass is confined to test/smoke runs", () => {
  it("is on under NODE_ENV=test, and for the dev flag only without an app secret", () => {
    expect(isAuthBypassed({ NODE_ENV: "test" })).toBe(true);
    expect(isAuthBypassed({ NODE_ENV: "production", OMNIBUS_INSECURE_DEV_AUTH: "1" })).toBe(true);
    expect(isAuthBypassed({ NODE_ENV: "production", OMNIBUS_INSECURE_DEV_AUTH: "1", SHOPIFY_API_SECRET: "s" })).toBe(false);
    expect(isAuthBypassed({ NODE_ENV: "production" })).toBe(false);
  });
  it("bypass still requires a well-formed *.myshopify.com shop and cron needs its secret", async () => {
    const bad = await authenticateAdmin(new Request("https://x/app?shop=evil.com")).catch((e: unknown) => e as Response);
    expect((bad as Response).status).toBe(400);
    const ok = await authenticateAdmin(new Request("https://x/app?shop=shop-a.myshopify.com"));
    expect(ok.shop).toBe("shop-a.myshopify.com");
    expect(verifyCronAuth(new Request("https://x/", { headers: { authorization: "Bearer " } }))).toBe(false);
  });
});

describe("vault robustness", () => {
  const ev = (variantId: string, priceCents: number, observedAt: Date) => ({
    variantId, marketCode: "FR", channel: "ONLINE_STORE", priceCents, compareAtPriceCents: null, currency: "EUR",
    productStatus: "ACTIVE", publishedOnOnlineStore: true, availableForSale: true, countsTowardLegalWindow: true,
    source: "csv_import", observedAt,
  });
  const tsa = async (): Promise<Buffer> => Buffer.from("3005300302 0100".replace(" ", ""), "hex");

  it("concurrent appends all land with a contiguous chain", async () => {
    const shop = "race.myshopify.com";
    await Promise.all(Array.from({ length: 6 }, (_, i) => appendPriceEvent(shop, ev(`v${i}`, 100 + i, NOW), prisma)));
    expect((await prisma.priceEvent.findMany({ where: { shop }, orderBy: { seq: "asc" } })).map((r) => r.seq)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("a backdated row inserted after anchoring does not invalidate the anchored day", async () => {
    const shop = "anchor.myshopify.com";
    await appendPriceEvent(shop, ev("a", 100, new Date("2026-06-10T08:00:00Z")), prisma);
    await anchorDailyVault(shop, "2026-06-10", prisma, { transport: tsa, tsaUrl: "https://tsa.test" });
    await appendPriceEvent(shop, ev("b", 90, new Date("2026-06-10T09:00:00Z")), prisma);
    expect(await verifyDailyAnchor(shop, "2026-06-10", prisma)).toMatchObject({ valid: true, eventCount: 1 });
  });

  it("cron anchors the previous UTC day per shop", async () => {
    const shop = "cron.myshopify.com";
    await appendPriceEvent(shop, ev("a", 100, new Date("2026-06-29T08:00:00Z")), prisma);
    const r = await runDailyCron(prisma, NOW, { transport: tsa, tsaUrl: "https://tsa.test" });
    expect(r.anchored).toContain(shop);
    expect(await prisma.dailyAnchor.findUnique({ where: { shop_anchorDate: { shop, anchorDate: "2026-06-29" } } })).not.toBeNull();
  });
});
