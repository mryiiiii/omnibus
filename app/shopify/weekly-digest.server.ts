import type { PrismaClient } from "@prisma/client";
import { findCleanSkusReadyNow } from "../core/collision";
import type { CatalogHistories } from "../core/collision";
import type { Channel, PriceObservation, ProductStatus } from "../core/types";
import { FLOW_TRIGGER_RECEIVE } from "./metafields-sync.server";
import type { AdminGraphql } from "./metafields-sync.server";

export const FLOW_WEEKLY_DIGEST_HANDLE = "omnibus_weekly_digest";
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export interface DigestItem {
  variantId: string;
  marketCode: string;
  severity: string;
  reasonCodes: string[];
}

export interface WeeklyDigest {
  shop: string;
  periodStart: string;
  periodEnd: string;
  newDeviations: DigestItem[];
  skusExitingCooldown: string[];
  activePublicDiscounts: DigestItem[];
  syncHealth: {
    lastWebhookAt: string | null;
    lastCronAt: string | null;
    lastMetafieldSyncAt: string | null;
    consecutiveFailures: number;
    lastError: string | null;
  };
}

const parseReasons = (raw: string): string[] => {
  const v: unknown = JSON.parse(raw);
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
};
const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);

/** Read-only: aggregates the last 7 days. Never mutates Shopify or the vault. */
export async function buildWeeklyDigest(args: { shop: string; prisma: PrismaClient; now?: Date }): Promise<WeeklyDigest> {
  const { shop, prisma } = args;
  const now = args.now ?? new Date();
  const start = new Date(now.getTime() - WEEK_MS);

  const states = await prisma.variantMarketState.findMany({
    where: { shop, channel: "ONLINE_STORE" },
    orderBy: [{ variantId: "asc" }, { marketCode: "asc" }],
  });
  const toItem = (s: (typeof states)[number]): DigestItem => ({
    variantId: s.variantId,
    marketCode: s.marketCode,
    severity: s.severity,
    reasonCodes: parseReasons(s.reasonCodes),
  });
  const newDeviations = states.filter((s) => s.severity === "DEVIATION" && s.updatedAt >= start).map(toItem);
  const activePublicDiscounts = states
    .filter((s) => parseReasons(s.reasonCodes).includes("UNTRACKED_PUBLIC_DISCOUNT_ACTIVE"))
    .map(toItem);

  // Cooldown exit = clean (no drop in 30d) now, but not clean one week ago.
  const events = await prisma.priceEvent.findMany({
    where: { shop, channel: "ONLINE_STORE", observedAt: { lte: now } },
    orderBy: { seq: "asc" },
  });
  const histories: Record<string, PriceObservation[]> = {};
  for (const e of events) {
    (histories[e.variantId] ??= []).push({
      priceCents: e.priceCents,
      compareAtPriceCents: e.compareAtPriceCents,
      observedAt: e.observedAt.toISOString(),
      productStatus: e.productStatus as ProductStatus,
      publishedOnOnlineStore: e.publishedOnOnlineStore,
      availableForSale: e.availableForSale,
      channel: e.channel as Channel,
      source: e.source as PriceObservation["source"],
      requiresShipping: true,
      marketCode: e.marketCode,
      currency: e.currency,
    });
  }
  const catalog: CatalogHistories = histories;
  const cleanNow = findCleanSkusReadyNow(catalog, now.toISOString());
  const cleanBefore = new Set(findCleanSkusReadyNow(catalog, start.toISOString()));
  const skusExitingCooldown = cleanNow.filter((v) => !cleanBefore.has(v));

  const h = await prisma.syncHealth.findUnique({ where: { shop } });
  return {
    shop,
    periodStart: start.toISOString(),
    periodEnd: now.toISOString(),
    newDeviations,
    skusExitingCooldown,
    activePublicDiscounts,
    syncHealth: {
      lastWebhookAt: iso(h?.lastWebhookAt),
      lastCronAt: iso(h?.lastCronAt),
      lastMetafieldSyncAt: iso(h?.lastMetafieldSyncAt),
      consecutiveFailures: h?.consecutiveFailures ?? 0,
      lastError: h?.lastError ?? null,
    },
  };
}

/** Flat, PII-free payload for the Flow trigger. */
export function buildDigestPayload(d: WeeklyDigest): Record<string, string | number | null> {
  return {
    shop: d.shop,
    period_start: d.periodStart,
    period_end: d.periodEnd,
    new_deviations_count: d.newDeviations.length,
    new_deviations: d.newDeviations.map((i) => `${i.variantId}:${i.marketCode}:${i.reasonCodes.join("|")}`).join(","),
    skus_exiting_cooldown_count: d.skusExitingCooldown.length,
    skus_exiting_cooldown: d.skusExitingCooldown.join(","),
    active_public_discounts_count: d.activePublicDiscounts.length,
    sync_consecutive_failures: d.syncHealth.consecutiveFailures,
    sync_last_error: d.syncHealth.lastError,
    sync_last_metafield_sync_at: d.syncHealth.lastMetafieldSyncAt,
  };
}

interface FlowResponse {
  data?: { flowTriggerReceive?: { userErrors: { message: string }[] } };
}

export async function sendWeeklyDigest(args: { admin: AdminGraphql; digest: WeeklyDigest }): Promise<void> {
  const res = (await args.admin(FLOW_TRIGGER_RECEIVE, {
    handle: FLOW_WEEKLY_DIGEST_HANDLE,
    payload: buildDigestPayload(args.digest),
  })) as FlowResponse;
  const errs = res.data?.flowTriggerReceive?.userErrors ?? [];
  if (errs.length > 0) throw new Error(`flowTriggerReceive failed: ${errs.map((e) => e.message).join("; ")}`);
}
