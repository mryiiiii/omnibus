import { createHash } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { toCents } from "../core/types";
import { refreshVariantState } from "../state.server";
import { appendPriceEvent } from "../vault/hash-chain.server";
import type { AdminGraphql } from "./catalog-sync.server";

export type { AdminGraphql };

/** CONTRACTS.md §3 — zero customer PII: never query customer, email, phone or street lines. */
const LINE_FIELDS = `
            quantity
            variant { id }
            originalUnitPriceSet { presentmentMoney { amount currencyCode } }
            discountedUnitPriceAfterAllDiscountsSet { presentmentMoney { amount currencyCode } }`;

// Small pages keep the query cost under Shopify's 1000-point limit.
export const ORDERS_BOOTSTRAP_30D = `#graphql
query OrdersBootstrap30d($queryFilter: String!, $cursor: String) {
  orders(first: 25, after: $cursor, query: $queryFilter) {
    pageInfo { hasNextPage endCursor }
    edges {
      node {
        id
        createdAt
        cancelledAt
        currencyCode
        presentmentCurrencyCode
        discountCodes
        shippingAddress { countryCodeV2 }
        lineItems(first: 100) {
          pageInfo { hasNextPage endCursor }
          nodes {${LINE_FIELDS}
          }
        }
      }
    }
  }
}`;

export const ORDER_LINE_ITEMS_PAGE = `#graphql
query OrderLineItemsPage($id: ID!, $cursor: String) {
  order(id: $id) {
    lineItems(first: 100, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes {${LINE_FIELDS}
      }
    }
  }
}`;

interface Money {
  amount: string;
  currencyCode: string;
}
interface LineNode {
  variant: { id: string } | null;
  discountedUnitPriceAfterAllDiscountsSet: { presentmentMoney: Money };
}
interface LineConnection {
  pageInfo?: { hasNextPage: boolean; endCursor: string | null };
  nodes: LineNode[];
}
interface OrderNode {
  id: string;
  createdAt: string;
  cancelledAt: string | null;
  shippingAddress: { countryCodeV2: string } | null;
  lineItems: LineConnection;
}
interface OrdersResponse {
  data?: { orders: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; edges: { node: OrderNode }[] } };
  errors?: { message: string }[];
}

const KNOWN_MARKETS = new Set(["FR", "DE", "NL", "BE", "ES", "IT", "PL", "SE"]);
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

export interface BootstrapOrdersArgs {
  shop: string;
  admin: AdminGraphql;
  prisma: PrismaClient;
  now?: Date;
  channel?: string;
  defaultMarketCode?: string;
}
export interface BootstrapResult {
  orders: number;
  written: number;
  skipped: number;
  /** sha256(orderId) of every order processed (the only order identifier retained, never persisted raw). */
  orderHashes: string[];
}

export async function bootstrapOrders(args: BootstrapOrdersArgs): Promise<BootstrapResult> {
  const { shop, admin, prisma } = args;
  const now = args.now ?? new Date();
  const channel = args.channel ?? "ONLINE_STORE";
  const fallbackMarket = args.defaultMarketCode ?? "FR";
  const since = new Date(now.getTime() - 30 * 86_400_000).toISOString().slice(0, 10);
  const queryFilter = `created_at:>=${since} -status:cancelled`;
  const result: BootstrapResult = { orders: 0, written: 0, skipped: 0, orderHashes: [] };
  const touched = new Map<string, { variantId: string; marketCode: string }>();

  let cursor: string | null = null;
  for (;;) {
    const body = (await admin(ORDERS_BOOTSTRAP_30D, { queryFilter, cursor })) as OrdersResponse;
    if (body.errors?.length) throw new Error(body.errors.map((e) => e.message).join("; "));
    if (!body.data) throw new Error("Empty GraphQL response");
    const { pageInfo, edges } = body.data.orders;

    for (const { node } of edges) {
      if (node.cancelledAt) continue;
      result.orders += 1;
      result.orderHashes.push(sha256(node.id));
      const country = node.shippingAddress?.countryCodeV2;
      const marketCode = country ? (KNOWN_MARKETS.has(country) ? country : "EU_DEFAULT") : fallbackMarket;
      const observedAt = new Date(node.createdAt);

      const lines: LineNode[] = [...node.lineItems.nodes];
      let page = node.lineItems.pageInfo;
      while (page?.hasNextPage) {
        const more = (await admin(ORDER_LINE_ITEMS_PAGE, { id: node.id, cursor: page.endCursor })) as {
          data?: { order: { lineItems: LineConnection } | null };
          errors?: { message: string }[];
        };
        if (more.errors?.length) throw new Error(more.errors.map((e) => e.message).join("; "));
        const conn = more.data?.order?.lineItems;
        if (!conn) break;
        lines.push(...conn.nodes);
        page = conn.pageInfo;
      }

      for (const line of lines) {
        if (!line.variant) continue;
        const net = line.discountedUnitPriceAfterAllDiscountsSet.presentmentMoney;
        const priceCents = toCents(net.amount);
        const variantId = line.variant.id;
        const dup = await prisma.priceEvent.findFirst({
          where: { shop, variantId, marketCode, channel, source: "order_bootstrap", observedAt, priceCents },
        });
        if (dup) {
          result.skipped += 1;
          continue;
        }
        await appendPriceEvent(
          shop,
          {
            variantId,
            marketCode,
            channel,
            priceCents,
            compareAtPriceCents: null,
            currency: net.currencyCode,
            // A completed sale proves the price was practiced and purchasable.
            productStatus: "ACTIVE",
            publishedOnOnlineStore: true,
            availableForSale: true,
            countsTowardLegalWindow: true,
            source: "order_bootstrap",
            observedAt,
          },
          prisma,
        );
        result.written += 1;
        touched.set(`${variantId}|${marketCode}`, { variantId, marketCode });
      }
    }

    if (!pageInfo.hasNextPage) break;
    cursor = pageInfo.endCursor;
  }

  // Day-1 value: evaluate what was just imported so the dashboard and metafields reflect it immediately.
  for (const t of touched.values()) await refreshVariantState(prisma, shop, t.variantId, t.marketCode, channel);

  await prisma.shopSettings.upsert({
    where: { shop },
    create: { shop, bootstrapCompletedAt: now },
    update: { bootstrapCompletedAt: now },
  });
  return result;
}
