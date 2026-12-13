import { createHmac, timingSafeEqual } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { toCents } from "../core/types";
import { refreshVariantState, upsertVariantMeta } from "../state.server";
import { appendPriceEvent } from "../vault/hash-chain.server";

export type WebhookTopic =
  | "products/update"
  | "customers/data_request"
  | "customers/redact"
  | "shop/redact"
  | "app/uninstalled"
  | "app/scopes_update";

/** Constant-time check of Shopify's `X-Shopify-Hmac-Sha256` (base64 HMAC-SHA256 of the raw body). */
export function verifyShopifyHmac(rawBody: string, header: string | null, secret: string): boolean {
  // Fail closed: an unset secret must never validate (an empty HMAC key is forgeable by anyone).
  if (!header || !secret) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  const given = Buffer.from(header, "base64");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

interface WebhookVariant {
  admin_graphql_api_id: string;
  requires_shipping?: boolean;
  price: string;
  compare_at_price?: string | null;
  inventory_quantity?: number;
  inventory_policy?: string;
}
interface WebhookProduct {
  admin_graphql_api_id?: string;
  tags?: string;
  status: string;
  published_at: string | null;
  variants: WebhookVariant[];
}

function parseProduct(payload: unknown): WebhookProduct {
  const p = payload as Partial<WebhookProduct> | null;
  if (!p || typeof p.status !== "string" || !Array.isArray(p.variants)) {
    throw new Error("Malformed products/update payload");
  }
  return p as WebhookProduct;
}

/**
 * Shadow-mode ingestion: only reads the payload and appends to the local ledger.
 * Idempotent by content: an observation identical to the last one is not re-appended.
 */
async function ingestProductUpdate(shop: string, payload: unknown, prisma: PrismaClient, now: Date): Promise<void> {
  const product = parseProduct(payload);
  const settings = await prisma.shopSettings.findUnique({ where: { shop } });
  const marketCode = settings?.defaultMarketCode ?? "FR";
  const channel = "ONLINE_STORE";
  const productStatus = product.status.toUpperCase();
  const publishedOnOnlineStore = product.published_at !== null && product.published_at !== undefined;

  const currencyRow = await prisma.marketConfig.findUnique({ where: { shop_marketCode: { shop, marketCode } } });
  const tags = typeof product.tags === "string" ? product.tags.split(",").map((t) => t.trim()).filter(Boolean) : undefined;

  for (const v of product.variants) {
    await upsertVariantMeta(prisma, shop, v.admin_graphql_api_id, {
      productId: product.admin_graphql_api_id ?? null,
      publishedAt: product.published_at ? new Date(product.published_at) : null,
      ...(v.requires_shipping !== undefined ? { requiresShipping: v.requires_shipping } : {}),
      ...(tags ? { tags } : {}),
    });
    const obs = {
      variantId: v.admin_graphql_api_id,
      marketCode,
      channel,
      priceCents: toCents(v.price),
      compareAtPriceCents: v.compare_at_price ? toCents(v.compare_at_price) : null,
      currency: currencyRow?.currency ?? "EUR",
      productStatus,
      publishedOnOnlineStore,
      availableForSale: v.inventory_policy === "continue" || (v.inventory_quantity ?? 1) > 0,
    };
    const last = await prisma.priceEvent.findFirst({
      where: { shop, variantId: obs.variantId, marketCode, channel },
      orderBy: { seq: "desc" },
    });
    if (
      last &&
      last.priceCents === obs.priceCents &&
      last.compareAtPriceCents === obs.compareAtPriceCents &&
      last.productStatus === obs.productStatus &&
      last.publishedOnOnlineStore === obs.publishedOnOnlineStore &&
      last.availableForSale === obs.availableForSale
    ) {
      continue;
    }
    await appendPriceEvent(
      shop,
      {
        ...obs,
        countsTowardLegalWindow: obs.productStatus === "ACTIVE" && obs.publishedOnOnlineStore && obs.availableForSale,
        source: "webhook",
        observedAt: now,
      },
      prisma,
    );
    await refreshVariantState(prisma, shop, obs.variantId, marketCode, channel);
  }
}

/** shop/redact: erase every row held for the shop (all tables are keyed by `shop`). */
export async function purgeShop(shop: string, prisma: PrismaClient): Promise<void> {
  await prisma.$transaction([
    prisma.alignmentBatch.deleteMany({ where: { shop } }), // items cascade
    prisma.priceEvent.deleteMany({ where: { shop } }),
    prisma.dailyAnchor.deleteMany({ where: { shop } }),
    prisma.variantMarketState.deleteMany({ where: { shop } }),
    prisma.variantMeta.deleteMany({ where: { shop } }),
    prisma.session.deleteMany({ where: { shop } }),
    prisma.exemptionRule.deleteMany({ where: { shop } }),
    prisma.alertAcknowledgement.deleteMany({ where: { shop } }),
    prisma.auditExport.deleteMany({ where: { shop } }),
    prisma.marketConfig.deleteMany({ where: { shop } }),
    prisma.syncHealth.deleteMany({ where: { shop } }),
    prisma.shopSettings.deleteMany({ where: { shop } }),
  ]);
}

export interface HandleWebhookArgs {
  request: Request;
  topic: WebhookTopic;
  prisma: PrismaClient;
  secret: string;
  now?: Date;
}

/** 401 on bad HMAC or missing secret; otherwise always 200 (processing errors are recorded in SyncHealth.lastError). */
export async function handleWebhookRequest(args: HandleWebhookArgs): Promise<Response> {
  const { request, topic, prisma, secret } = args;
  const now = args.now ?? new Date();
  const raw = await request.text();
  const shop = request.headers.get("x-shopify-shop-domain");
  if (!shop || !verifyShopifyHmac(raw, request.headers.get("x-shopify-hmac-sha256"), secret)) {
    return new Response("Unauthorized", { status: 401 });
  }

  try {
    switch (topic) {
      case "products/update":
        await ingestProductUpdate(shop, JSON.parse(raw), prisma, now);
        await prisma.syncHealth.upsert({
          where: { shop },
          create: { shop, lastWebhookAt: now },
          update: { lastWebhookAt: now, consecutiveFailures: 0, lastError: null },
        });
        break;
      case "shop/redact":
        await purgeShop(shop, prisma);
        break;
      case "app/uninstalled":
        // Revoke access immediately; ledger data is retained for the legal period (erased on shop/redact).
        await prisma.session.deleteMany({ where: { shop } });
        break;
      case "app/scopes_update":
        break;
      case "customers/data_request":
      case "customers/redact":
        // Zero customer PII is ever stored (CLAUDE.md §3F): nothing to export or erase.
        break;
    }
  } catch (err) {
    if (topic !== "shop/redact") {
      const message = err instanceof Error ? err.message : String(err);
      await prisma.syncHealth.upsert({
        where: { shop },
        create: { shop, lastError: message, consecutiveFailures: 1 },
        update: { lastError: message, consecutiveFailures: { increment: 1 } },
      });
    }
  }
  return new Response(null, { status: 200 });
}
