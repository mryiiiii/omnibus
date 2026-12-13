import type { PrismaClient } from "@prisma/client";
import type { Severity } from "./core/types";
import type { AdminGraphql } from "./shopify/catalog-sync.server";
import { evaluateLatest } from "./state.server";
import { bootstrapOrders } from "./shopify/order-bootstrap.server";
import {
  syncMarketCatalog,
  type SyncMarketCatalogArgs,
  type SyncResult,
} from "./shopify/catalog-sync.server";

export interface OnboardingStep {
  key: "bootstrap" | "markets" | "sync";
  done: boolean;
}
export interface DashboardRow {
  variantId: string;
  marketCode: string;
  channel: string;
  severity: Severity;
  status: string;
  reasonCodes: string[];
  legalReferencePriceCents: number | null;
  maxLegalDiscountPct: number | null;
  priceGapCents: number;
  nextSafeDate: string | null;
  acknowledged: boolean;
}
export interface DashboardData {
  onboarding: OnboardingStep[];
  health: {
    lastWebhookAt: string | null;
    lastMarketsSyncAt: string | null;
    lastAnchorDate: string | null;
    lastError: string | null;
  };
  kpis: { deviations: number; warnings: number; info: number; tracked: number };
  rows: DashboardRow[];
}
export interface DashboardFilter {
  severity?: Severity;
  hideAcknowledged?: boolean;
}

const COUNTRY_CODE_RE = /^[A-Z]{2}$/;
const RANK: Record<string, number> = { DEVIATION: 0, WARNING: 1, INFO: 2 };
const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);

export async function loadDashboard(
  prisma: PrismaClient,
  shop: string,
  _now: Date,
  filter: DashboardFilter = {},
): Promise<DashboardData> {
  const [settings, markets, health, anchor, states, acks] = await Promise.all([
    prisma.shopSettings.findUnique({ where: { shop } }),
    prisma.marketConfig.findMany({ where: { shop } }),
    prisma.syncHealth.findUnique({ where: { shop } }),
    prisma.dailyAnchor.findFirst({ where: { shop }, orderBy: { anchorDate: "desc" } }),
    prisma.variantMarketState.findMany({ where: { shop } }),
    prisma.alertAcknowledgement.findMany({ where: { shop } }),
  ]);

  const kpis = { deviations: 0, warnings: 0, info: 0, tracked: states.length };
  for (const s of states) {
    if (s.severity === "DEVIATION") kpis.deviations++;
    else if (s.severity === "WARNING") kpis.warnings++;
    else kpis.info++;
  }

  const ackKeys = new Set(acks.map((a) => `${a.variantId}|${a.marketCode}|${a.reasonCode}`));
  const rows: DashboardRow[] = [];

  for (const s of states) {
    if (filter.severity && s.severity !== filter.severity) continue;
    const reasonCodes = JSON.parse(s.reasonCodes) as string[];
    const acknowledged =
      reasonCodes.length > 0 &&
      reasonCodes.every((r) => ackKeys.has(`${s.variantId}|${s.marketCode}|${r}`));
    if (filter.hideAcknowledged && acknowledged) continue;

    const r = await evaluateLatest(prisma, shop, s.variantId, s.marketCode, s.channel);
    const priceGapCents = r?.priceGapCents ?? 0;
    const nextSafeDate = r?.nextSafeDateForTargetCompareAt ?? null;

    rows.push({
      variantId: s.variantId,
      marketCode: s.marketCode,
      channel: s.channel,
      severity: s.severity as Severity,
      status: s.status,
      reasonCodes,
      legalReferencePriceCents: s.legalReferencePriceCents,
      maxLegalDiscountPct: s.maxLegalDiscountPct,
      priceGapCents,
      nextSafeDate,
      acknowledged,
    });
  }
  rows.sort(
    (a, b) => (RANK[a.severity] ?? 3) - (RANK[b.severity] ?? 3) || b.priceGapCents - a.priceGapCents,
  );

  return {
    onboarding: [
      { key: "bootstrap", done: settings?.bootstrapCompletedAt != null },
      { key: "markets", done: markets.length > 0 },
      { key: "sync", done: health?.lastWebhookAt != null || health?.lastCronAt != null },
    ],
    health: {
      lastWebhookAt: iso(health?.lastWebhookAt),
      lastMarketsSyncAt: iso(health?.lastCronAt),
      lastAnchorDate: anchor?.anchorDate ?? null,
      lastError: health?.lastError ?? null,
    },
    kpis,
    rows,
  };
}

export interface AckInput {
  variantId: string;
  marketCode: string;
  reasonCode: string;
  note: string;
  acknowledgedBy?: string;
}

export async function acknowledgeAlert(
  prisma: PrismaClient,
  shop: string,
  input: AckInput,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const note = input.note.trim();
  if (!note) return { ok: false, error: "Un motif est obligatoire." };
  const key = { shop, variantId: input.variantId, marketCode: input.marketCode, reasonCode: input.reasonCode };
  await prisma.alertAcknowledgement.upsert({
    where: { shop_variantId_marketCode_reasonCode: key },
    create: { ...key, note, acknowledgedBy: input.acknowledgedBy ?? null },
    update: { note, acknowledgedBy: input.acknowledgedBy ?? null, acknowledgedAt: new Date() },
  });
  return { ok: true };
}

export type ResyncResult =
  | { ok: true; observed: number; written: number; skipped: number }
  | { ok: false; error: string };

export type BootstrapActionResult =
  | { ok: true; orders: number; written: number; skipped: number }
  | { ok: false; error: string };

/** Onboarding step 1: zero-PII 30-day orders bootstrap. Read-only on Shopify; failures are recorded, never thrown. */
export async function runBootstrap(args: {
  prisma: PrismaClient;
  shop: string;
  admin: AdminGraphql;
  now?: Date;
}): Promise<BootstrapActionResult> {
  const { prisma, shop, admin } = args;
  try {
    const r = await bootstrapOrders({ shop, admin, prisma, ...(args.now ? { now: args.now } : {}) });
    return { ok: true, orders: r.orders, written: r.written, skipped: r.skipped };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    await prisma.syncHealth.upsert({
      where: { shop },
      create: { shop, lastError: error, consecutiveFailures: 1 },
      update: { lastError: error, consecutiveFailures: { increment: 1 } },
    });
    return { ok: false, error };
  }
}

/** Read-only catalogue resync (shadow mode): only appends PriceEvents, never mutates Shopify. */
export async function requestResync(args: {
  prisma: PrismaClient;
  shop: string;
  now: Date;
  sync: (a: Omit<SyncMarketCatalogArgs, "admin" | "prisma">) => Promise<SyncResult>;
}): Promise<ResyncResult> {
  const { prisma, shop, now, sync } = args;
  const markets = await prisma.marketConfig.findMany({ where: { shop } });
  const total = { observed: 0, written: 0, skipped: 0 };
  try {
    for (const m of markets) {
      // EU_DEFAULT is a legal fallback profile, not a Shopify country: nothing to query.
      if (!COUNTRY_CODE_RE.test(m.marketCode)) continue;
      const r = await sync({ shop, countryCode: m.marketCode, marketCode: m.marketCode, now });
      total.observed += r.observed;
      total.written += r.written;
      total.skipped += r.skipped;
    }
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    await prisma.syncHealth.upsert({
      where: { shop },
      create: { shop, lastError: error, consecutiveFailures: 1 },
      update: { lastError: error, consecutiveFailures: { increment: 1 } },
    });
    return { ok: false, error };
  }
  await prisma.syncHealth.upsert({
    where: { shop },
    create: { shop, lastCronAt: now },
    update: { lastCronAt: now, lastError: null, consecutiveFailures: 0 },
  });
  return { ok: true, ...total };
}

export { syncMarketCatalog };
