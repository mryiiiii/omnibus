import { createHash } from "node:crypto";
import type { MarketConfig, PrismaClient, PriceEvent } from "@prisma/client";
import { evaluatePriceTimeline } from "./core/engine";
import type { EngineOptions, ExemptionReason } from "./core/engine";
import { getProfile } from "./core/profiles";
import type {
  Channel,
  EvaluationResult,
  MarketLegalProfile,
  PriceObservation,
  ProductStatus,
} from "./core/types";

export interface VariantMetaInput {
  productId?: string | null;
  /** Earliest publish date ever seen; an older stored value is never replaced by a newer one. */
  publishedAt?: Date | null;
  requiresShipping?: boolean;
  tags?: string[];
  collectionIds?: string[];
}

/** Shop-level market overrides -> engine profile. */
export function profileFromConfig(marketCode: string, cfg: MarketConfig | null | undefined): MarketLegalProfile {
  if (!cfg) return getProfile(marketCode);
  return getProfile(marketCode, {
    includeServices: cfg.includeServices,
    allowProgressiveFreeze: cfg.allowProgressiveFreeze,
    maxContinuousWaveDays: cfg.maxContinuousWaveDays,
    enableSoldesEligibilityCheck: cfg.enableSoldesEligibilityCheck,
    fxRoundingToleranceCents: cfg.fxRoundingToleranceCents,
    fxMode: cfg.fxMode === "DYNAMIC_FX" ? "DYNAMIC_FX" : "FIXED",
  });
}

export const toObservation = (e: PriceEvent, requiresShipping = true): PriceObservation => ({
  priceCents: e.priceCents,
  compareAtPriceCents: e.compareAtPriceCents,
  observedAt: e.observedAt.toISOString(),
  productStatus: e.productStatus as ProductStatus,
  publishedOnOnlineStore: e.publishedOnOnlineStore,
  availableForSale: e.availableForSale,
  channel: e.channel as Channel,
  source: e.source as PriceObservation["source"],
  requiresShipping,
  marketCode: e.marketCode,
  currency: e.currency,
});

const parseList = (raw: string): string[] => {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};

export async function upsertVariantMeta(
  prisma: PrismaClient,
  shop: string,
  variantId: string,
  input: VariantMetaInput,
): Promise<void> {
  const where = { shop_variantId: { shop, variantId } };
  const existing = await prisma.variantMeta.findUnique({ where });
  const stored = existing?.productFirstPublishedAt ?? null;
  const published =
    input.publishedAt && (!stored || input.publishedAt.getTime() < stored.getTime())
      ? input.publishedAt
      : stored;
  const data = {
    productId: input.productId ?? existing?.productId ?? null,
    productFirstPublishedAt: published,
    requiresShipping: input.requiresShipping ?? existing?.requiresShipping ?? true,
    tags: JSON.stringify(input.tags ?? (existing ? parseList(existing.tags) : [])),
    collectionIds: JSON.stringify(input.collectionIds ?? (existing ? parseList(existing.collectionIds) : [])),
  };
  await prisma.variantMeta.upsert({ where, create: { shop, variantId, ...data }, update: data });
}

const SCOPE_PRIORITY = ["VARIANT", "PRODUCT", "TAG", "COLLECTION"] as const;

export interface EvalContext {
  profile: MarketLegalProfile;
  options: EngineOptions;
  requiresShipping: boolean;
}

/** Profile + exemption (most specific rule wins) + publish date + shipping flag for one variant/market. */
export async function loadEvalContext(
  prisma: PrismaClient,
  shop: string,
  variantId: string,
  marketCode: string,
): Promise<EvalContext> {
  const [cfg, meta, rules] = await Promise.all([
    prisma.marketConfig.findUnique({ where: { shop_marketCode: { shop, marketCode } } }),
    prisma.variantMeta.findUnique({ where: { shop_variantId: { shop, variantId } } }),
    prisma.exemptionRule.findMany({ where: { shop } }),
  ]);
  const tags = new Set(meta ? parseList(meta.tags) : []);
  const collections = new Set(meta ? parseList(meta.collectionIds) : []);
  const matches = (r: { scopeType: string; scopeId: string }): boolean =>
    (r.scopeType === "VARIANT" && r.scopeId === variantId) ||
    (r.scopeType === "PRODUCT" && meta?.productId != null && r.scopeId === meta.productId) ||
    (r.scopeType === "TAG" && tags.has(r.scopeId)) ||
    (r.scopeType === "COLLECTION" && collections.has(r.scopeId));
  const rule = rules
    .filter(matches)
    .sort((a, b) => SCOPE_PRIORITY.indexOf(a.scopeType as never) - SCOPE_PRIORITY.indexOf(b.scopeType as never))[0];

  const options: EngineOptions = {
    productFirstPublishedAt: meta?.productFirstPublishedAt?.toISOString() ?? null,
    ...(rule
      ? {
          exemption: {
            reasonType: rule.exemption as ExemptionReason,
            rrpDisplayConfirmed: rule.rrpDisplayConfirmed,
          },
        }
      : {}),
  };
  return { profile: profileFromConfig(marketCode, cfg), options, requiresShipping: meta?.requiresShipping ?? true };
}

/** Evaluates a variant's most recent observation against everything that came before it. */
export async function evaluateLatest(
  prisma: PrismaClient,
  shop: string,
  variantId: string,
  marketCode: string,
  channel: string,
): Promise<EvaluationResult | null> {
  const events = await prisma.priceEvent.findMany({
    where: { shop, variantId, marketCode, channel },
    orderBy: [{ observedAt: "asc" }, { seq: "asc" }],
  });
  const last = events[events.length - 1];
  if (!last) return null;
  const ctx = await loadEvalContext(prisma, shop, variantId, marketCode);
  return evaluatePriceTimeline(
    events.slice(0, -1).map((e) => toObservation(e, ctx.requiresShipping)),
    toObservation(last, ctx.requiresShipping),
    ctx.profile,
    ctx.options,
  );
}

/** Evaluate and persist VariantMarketState; stateHash covers the evaluated outcome (drives metafield sync). */
export async function refreshVariantState(
  prisma: PrismaClient,
  shop: string,
  variantId: string,
  marketCode: string,
  channel: string,
): Promise<EvaluationResult | null> {
  const r = await evaluateLatest(prisma, shop, variantId, marketCode, channel);
  if (!r) return null;
  const data = {
    status: r.status,
    severity: r.severity,
    reasonCodes: JSON.stringify(r.reasonCodes),
    legalReferencePriceCents: r.legalReferencePriceCents,
    maxLegalDiscountPct: r.maxLegalDiscountPct,
    daysObserved: r.daysOfHistoryObserved,
    stateHash: createHash("sha256")
      .update(
        JSON.stringify([
          r.status,
          r.severity,
          r.reasonCodes,
          r.legalReferencePriceCents,
          r.maxLegalDiscountPct,
          r.effectivePriceCents,
          r.compareAtPriceCents,
        ]),
      )
      .digest("hex"),
  };
  await prisma.variantMarketState.upsert({
    where: { shop_variantId_marketCode_channel: { shop, variantId, marketCode, channel } },
    create: { shop, variantId, marketCode, channel, ...data },
    update: data,
  });
  return r;
}
