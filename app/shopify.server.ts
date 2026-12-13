import "@shopify/shopify-app-react-router/adapters/node";
import { ApiVersion, AppDistribution, shopifyApp } from "@shopify/shopify-app-react-router/server";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import { prisma } from "./db.server";

const DEFAULT_SCOPES = "write_products,read_orders,read_discounts,read_markets";

function create() {
  return shopifyApp({
    apiKey: process.env.SHOPIFY_API_KEY ?? "",
    apiSecretKey: process.env.SHOPIFY_API_SECRET ?? "",
    apiVersion: ApiVersion.October26, // GraphQL Admin API 2026-10 only (CLAUDE.md §2)
    scopes: (process.env.SCOPES ?? DEFAULT_SCOPES).split(","),
    appUrl: process.env.SHOPIFY_APP_URL ?? "",
    authPathPrefix: "/auth",
    sessionStorage: new PrismaSessionStorage(prisma),
    distribution: AppDistribution.AppStore,
  });
}

export type ShopifyServer = ReturnType<typeof create>;

let instance: ShopifyServer | undefined;

/**
 * Lazy singleton: `shopifyApp()` validates key/secret/url when constructed, so it must never run at
 * import time (tests and smoke runs have no credentials and use the auth bypass instead).
 */
export const getShopify = (): ShopifyServer => (instance ??= create());
