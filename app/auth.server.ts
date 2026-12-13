import { timingSafeEqual } from "node:crypto";
import { getShopify } from "./shopify.server";
import type { AdminGraphql } from "./shopify/catalog-sync.server";

const SHOP_RE = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;
const API_VERSION = "2026-10";

/** Admin GraphQL client bound to a verified shop host and a given access token. */
export function makeAdmin(shop: string, accessToken: string): AdminGraphql {
  if (!SHOP_RE.test(shop)) throw new Error(`Refusing to call non-Shopify host: ${shop}`);
  return async (query, variables) => {
    const res = await fetch(`https://${shop}/admin/api/${API_VERSION}/graphql.json`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-shopify-access-token": accessToken },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) throw new Error(`Shopify GraphQL ${res.status}`);
    return res.json();
  };
}

export interface AdminContext {
  shop: string;
  userId: string | null;
  /** GraphQL Admin API client resolving to the parsed JSON body. */
  admin: AdminGraphql;
}

/**
 * Test/smoke auth bypass: always on under Vitest (`NODE_ENV=test`); under `OMNIBUS_INSECURE_DEV_AUTH=1`
 * only while no app secret is configured, so a deployed app can never run unauthenticated.
 */
export function isAuthBypassed(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.NODE_ENV === "test") return true;
  return env.OMNIBUS_INSECURE_DEV_AUTH === "1" && !env.SHOPIFY_API_SECRET;
}

/** Authenticates an embedded-admin request through the official Shopify library (token exchange). */
export async function authenticateAdmin(request: Request): Promise<AdminContext> {
  if (isAuthBypassed()) {
    const shop = new URL(request.url).searchParams.get("shop") ?? "";
    if (!SHOP_RE.test(shop)) throw new Response("Missing or invalid shop", { status: 400 });
    return { shop, userId: null, admin: makeAdmin(shop, process.env.SHOPIFY_ADMIN_ACCESS_TOKEN ?? "") };
  }
  const { admin, session } = await getShopify().authenticate.admin(request);
  const userId = session.onlineAccessInfo?.associated_user.id;
  return {
    shop: session.shop,
    userId: userId === undefined ? null : String(userId),
    admin: async (query, variables) => (await admin.graphql(query, { variables })).json(),
  };
}

/** Bearer check for the cron endpoint (constant time, fails closed when CRON_SECRET is unset). */
export function verifyCronAuth(request: Request): boolean {
  const secret = process.env.CRON_SECRET ?? "";
  if (!secret) return false;
  const given = Buffer.from(request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "");
  const want = Buffer.from(secret);
  return given.length === want.length && timingSafeEqual(given, want);
}
