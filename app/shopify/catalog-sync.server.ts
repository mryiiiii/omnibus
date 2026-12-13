import type { PrismaClient } from "@prisma/client";
import { toCents } from "../core/types";
import { refreshVariantState, upsertVariantMeta } from "../state.server";
import { appendPriceEvent } from "../vault/hash-chain.server";

/** Minimal GraphQL Admin API (2026-10) client: resolves to the parsed JSON body. */
export type AdminGraphql = (query: string, variables: Record<string, unknown>) => Promise<unknown>;

const VARIANT_FIELDS = `
          id
          sku
          availableForSale
          inventoryItem { requiresShipping }
          contextualPricing(context: { country: $country }) {
            price { amount currencyCode }
            compareAtPrice { amount currencyCode }
          }`;

// Small pages keep the query cost under Shopify's 1000-point limit.
export const FETCH_MARKET_CATALOG_PRICES = `#graphql
query FetchMarketCatalogPrices($cursor: String, $country: CountryCode!) {
  products(first: 5, after: $cursor) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id
      status
      publishedAt
      tags
      collections(first: 25) { nodes { id } }
      variants(first: 100) {
        pageInfo { hasNextPage endCursor }
        nodes {${VARIANT_FIELDS}
        }
      }
    }
  }
}`;

export const FETCH_PRODUCT_VARIANTS_PAGE = `#graphql
query FetchProductVariantsPage($id: ID!, $cursor: String, $country: CountryCode!) {
  product(id: $id) {
    variants(first: 100, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes {${VARIANT_FIELDS}
      }
    }
  }
}`;

interface Money {
  amount: string;
  currencyCode: string;
}
interface VariantNode {
  id: string;
  availableForSale: boolean;
  inventoryItem?: { requiresShipping: boolean } | null;
  contextualPricing: { price: Money; compareAtPrice: Money | null } | null;
}
interface VariantConnection {
  pageInfo?: { hasNextPage: boolean; endCursor: string | null };
  nodes: VariantNode[];
}
interface ProductNode {
  id?: string;
  status: string;
  publishedAt: string | null;
  tags?: string[];
  collections?: { nodes: { id: string }[] };
  variants: VariantConnection;
}
interface CatalogResponse {
  data?: { products: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: ProductNode[] } };
  errors?: { message: string; extensions?: { code?: string } }[];
}
interface VariantPageResponse {
  data?: { product: { variants: VariantConnection } | null };
  errors?: { message: string; extensions?: { code?: string } }[];
}

export interface SyncMarketCatalogArgs {
  shop: string;
  countryCode: string;
  marketCode: string;
  admin: AdminGraphql;
  prisma: PrismaClient;
  now?: Date;
  channel?: string;
}
export interface SyncResult {
  observed: number;
  written: number;
  skipped: number;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Retries a GraphQL call when Shopify answers THROTTLED (cost bucket exhausted). */
async function callWithThrottleRetry<T extends { errors?: { extensions?: { code?: string } }[] }>(
  call: () => Promise<unknown>,
  attempts = 4,
): Promise<T> {
  for (let i = 1; ; i += 1) {
    const body = (await call()) as T;
    const throttled = body.errors?.some((e) => e.extensions?.code === "THROTTLED") ?? false;
    if (!throttled || i >= attempts) return body;
    await sleep(500 * 2 ** i);
  }
}

export async function syncMarketCatalog(args: SyncMarketCatalogArgs): Promise<SyncResult> {
  const { shop, countryCode, marketCode, admin, prisma } = args;
  const channel = args.channel ?? "ONLINE_STORE";
  const now = args.now ?? new Date();
  const result: SyncResult = { observed: 0, written: 0, skipped: 0 };

  try {
    let cursor: string | null = null;
    for (;;) {
      const body = await callWithThrottleRetry<CatalogResponse>(() =>
        admin(FETCH_MARKET_CATALOG_PRICES, { cursor, country: countryCode }),
      );
      if (body.errors?.length) throw new Error(body.errors.map((e) => e.message).join("; "));
      if (!body.data) throw new Error("Empty GraphQL response");
      const { pageInfo, nodes } = body.data.products;

      for (const product of nodes) {
        const publishedOnOnlineStore = product.publishedAt !== null;
        const publishedAt = product.publishedAt ? new Date(product.publishedAt) : null;
        const tags = product.tags;
        const collectionIds = product.collections?.nodes.map((c) => c.id);

        const variants: VariantNode[] = [...product.variants.nodes];
        let page = product.variants.pageInfo;
        while (page?.hasNextPage && product.id) {
          const more = await callWithThrottleRetry<VariantPageResponse>(() =>
            admin(FETCH_PRODUCT_VARIANTS_PAGE, { id: product.id, cursor: page?.endCursor ?? null, country: countryCode }),
          );
          if (more.errors?.length) throw new Error(more.errors.map((e) => e.message).join("; "));
          const conn = more.data?.product?.variants;
          if (!conn) break;
          variants.push(...conn.nodes);
          page = conn.pageInfo;
        }

        for (const v of variants) {
          result.observed += 1;
          await upsertVariantMeta(prisma, shop, v.id, {
            productId: product.id ?? null,
            publishedAt,
            ...(v.inventoryItem ? { requiresShipping: v.inventoryItem.requiresShipping } : {}),
            ...(tags ? { tags } : {}),
            ...(collectionIds ? { collectionIds } : {}),
          });
          const cp = v.contextualPricing;
          if (!cp) {
            result.skipped += 1;
            continue;
          }
          const obs = {
            variantId: v.id,
            marketCode,
            channel,
            priceCents: toCents(cp.price.amount),
            compareAtPriceCents: cp.compareAtPrice ? toCents(cp.compareAtPrice.amount) : null,
            currency: cp.price.currencyCode,
            productStatus: product.status,
            publishedOnOnlineStore,
            availableForSale: v.availableForSale,
          };

          const last = await prisma.priceEvent.findFirst({
            where: { shop, variantId: v.id, marketCode, channel },
            orderBy: { seq: "desc" },
          });
          const unchanged =
            last !== null &&
            last.priceCents === obs.priceCents &&
            last.compareAtPriceCents === obs.compareAtPriceCents &&
            last.currency === obs.currency &&
            last.productStatus === obs.productStatus &&
            last.publishedOnOnlineStore === obs.publishedOnOnlineStore &&
            last.availableForSale === obs.availableForSale;
          if (unchanged) {
            result.skipped += 1;
            const hasState = await prisma.variantMarketState.findUnique({
              where: { shop_variantId_marketCode_channel: { shop, variantId: v.id, marketCode, channel } },
              select: { id: true },
            });
            if (!hasState) await refreshVariantState(prisma, shop, v.id, marketCode, channel);
            continue;
          }

          await appendPriceEvent(
            shop,
            {
              ...obs,
              countsTowardLegalWindow:
                obs.productStatus === "ACTIVE" && obs.publishedOnOnlineStore && obs.availableForSale,
              source: "catalog_sync",
              observedAt: now,
            },
            prisma,
          );
          await refreshVariantState(prisma, shop, v.id, marketCode, channel);
          result.written += 1;
        }
      }

      if (!pageInfo.hasNextPage) break;
      cursor = pageInfo.endCursor;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await prisma.syncHealth.upsert({
      where: { shop },
      create: { shop, lastError: message, consecutiveFailures: 1 },
      update: { lastError: message, consecutiveFailures: { increment: 1 } },
    });
    throw err;
  }

  await prisma.syncHealth.upsert({
    where: { shop },
    create: { shop, lastCronAt: now },
    update: { lastCronAt: now, lastError: null, consecutiveFailures: 0 },
  });
  return result;
}
