import type { PrismaClient, VariantMarketState } from "@prisma/client";
import type { AdminGraphql } from "./catalog-sync.server";

export type { AdminGraphql };

export const METAFIELDS_BATCH_SIZE = 25;
export const FLOW_DEVIATION_HANDLE = "omnibus_deviation_detected";

export const SYNC_OMNIBUS_METAFIELDS = `#graphql
mutation SyncOmnibusMetafields($metafields: [MetafieldsSetInput!]!) {
  metafieldsSet(metafields: $metafields) {
    metafields { id key namespace updatedAt }
    userErrors { field message code }
  }
}`;

export const FLOW_TRIGGER_RECEIVE = `#graphql
mutation flowTriggerReceive($handle: String!, $payload: JSON!) {
  flowTriggerReceive(handle: $handle, payload: $payload) {
    userErrors { field message }
  }
}`;

const SYMBOLS: Record<string, string> = { EUR: "€" };

function formatMoneyFr(cents: number, currency: string): string {
  const whole = Math.trunc(cents / 100);
  const frac = String(cents % 100).padStart(2, "0");
  const grouped = String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  return `${grouped},${frac} ${SYMBOLS[currency] ?? currency}`;
}

export interface FlowPayloadInput {
  variantId: string;
  marketCode: string;
  status: string;
  severity: string;
  reasonCodes: string[];
  maxLegalDiscountPct: number | null;
  legalReferencePriceCents: number | null;
}

/** Flat, PII-free payload for the Shopify Flow trigger. */
export function buildFlowTriggerPayload(i: FlowPayloadInput): Record<string, string | number | null> {
  return {
    variant_id: i.variantId,
    market_code: i.marketCode,
    status: i.status,
    severity: i.severity,
    reason_codes: i.reasonCodes.join(","),
    max_legal_discount_pct: i.maxLegalDiscountPct,
    legal_reference_price_cents: i.legalReferencePriceCents,
  };
}

export interface SyncMetafieldsArgs {
  shop: string;
  admin: AdminGraphql;
  prisma: PrismaClient;
  /** Opt-in switch: nothing is written to Shopify unless strictly true. */
  syncMetafields: boolean;
  now?: Date;
  channel?: string;
}

export interface SyncMetafieldsResult {
  written: number;
  batches: number;
  flowTriggers: number;
}

interface UserError {
  message: string;
}
interface MutationResponse {
  data?: {
    metafieldsSet?: { userErrors: UserError[] };
    flowTriggerReceive?: { userErrors: UserError[] };
  };
  errors?: { message: string }[];
}

function assertOk(body: MutationResponse, key: "metafieldsSet" | "flowTriggerReceive"): void {
  const errs = [...(body.errors ?? []), ...(body.data?.[key]?.userErrors ?? [])];
  if (errs.length > 0 || !body.data?.[key]) {
    throw new Error(`${key} failed: ${errs.map((e) => e.message).join("; ") || "no data"}`);
  }
}

function parseReasons(raw: string): string[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Differentially sync `$app:omnibus/compliance_state` to variants whose stateHash differs from
 * lastSyncedHash (max 25 per metafieldsSet). Never touches prices.
 */
export async function syncMetafields(args: SyncMetafieldsArgs): Promise<SyncMetafieldsResult> {
  const { shop, admin, prisma, now = new Date(), channel = "ONLINE_STORE" } = args;
  const result: SyncMetafieldsResult = { written: 0, batches: 0, flowTriggers: 0 };
  if (args.syncMetafields !== true) return result;

  const rows = await prisma.variantMarketState.findMany({
    where: { shop, channel },
    orderBy: [{ variantId: "asc" }, { marketCode: "asc" }],
  });
  const byVariant = new Map<string, VariantMarketState[]>();
  for (const r of rows) byVariant.set(r.variantId, [...(byVariant.get(r.variantId) ?? []), r]);
  const dirty = [...byVariant.entries()].filter(([, ms]) => ms.some((m) => m.stateHash !== m.lastSyncedHash));
  if (dirty.length === 0) return result;

  try {
    const metafields: { ownerId: string; namespace: string; key: string; type: string; value: string }[] = [];
    for (const [variantId, states] of dirty) {
      const markets: Record<string, unknown> = {};
      for (const s of states) {
        const last = await prisma.priceEvent.findFirst({
          where: { shop, variantId, marketCode: s.marketCode, channel },
          orderBy: { seq: "desc" },
          select: { currency: true },
        });
        const currency = last?.currency ?? "EUR";
        const low = s.legalReferencePriceCents;
        markets[s.marketCode] = {
          status: s.status,
          severity: s.severity,
          currency,
          lowestPrice30dCents: low,
          lowestPrice30dFormatted: low === null ? null : formatMoneyFr(low, currency),
          maxLegalDiscountPct: s.maxLegalDiscountPct,
          daysObserved: s.daysObserved,
          isCompliant: s.severity !== "DEVIATION",
          updatedAt: now.toISOString(),
        };
      }
      metafields.push({
        ownerId: variantId,
        namespace: "$app:omnibus",
        key: "compliance_state",
        type: "json",
        value: JSON.stringify({ version: 1, markets }),
      });
    }

    for (let i = 0; i < metafields.length; i += METAFIELDS_BATCH_SIZE) {
      const batch = metafields.slice(i, i + METAFIELDS_BATCH_SIZE);
      assertOk((await admin(SYNC_OMNIBUS_METAFIELDS, { metafields: batch })) as MutationResponse, "metafieldsSet");
      const ids = new Set(batch.map((m) => m.ownerId));
      for (const [variantId, states] of dirty) {
        if (!ids.has(variantId)) continue;
        for (const s of states) {
          await prisma.variantMarketState.update({
            where: { id: s.id },
            data: { lastSyncedHash: s.stateHash, lastSyncedAt: now },
          });
        }
      }
      result.written += batch.length;
      result.batches += 1;
    }

    for (const [, states] of dirty) {
      for (const s of states) {
        if (s.stateHash === s.lastSyncedHash || s.severity !== "DEVIATION") continue;
        const payload = buildFlowTriggerPayload({
          variantId: s.variantId,
          marketCode: s.marketCode,
          status: s.status,
          severity: s.severity,
          reasonCodes: parseReasons(s.reasonCodes),
          maxLegalDiscountPct: s.maxLegalDiscountPct,
          legalReferencePriceCents: s.legalReferencePriceCents,
        });
        assertOk(
          (await admin(FLOW_TRIGGER_RECEIVE, { handle: FLOW_DEVIATION_HANDLE, payload })) as MutationResponse,
          "flowTriggerReceive",
        );
        result.flowTriggers += 1;
      }
    }

    await prisma.syncHealth.upsert({
      where: { shop },
      create: { shop, lastMetafieldSyncAt: now },
      update: { lastMetafieldSyncAt: now, lastError: null, consecutiveFailures: 0 },
    });
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await prisma.syncHealth.upsert({
      where: { shop },
      create: { shop, lastError: message, consecutiveFailures: 1 },
      update: { lastError: message, consecutiveFailures: { increment: 1 } },
    });
    throw err;
  }
}
