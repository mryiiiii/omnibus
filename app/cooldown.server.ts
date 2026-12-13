import type { PrismaClient } from "@prisma/client";
import { detectCampaignCollisions, findCleanSkusReadyNow } from "./core/collision";
import type { CampaignCollision, CampaignPlan, CatalogHistories } from "./core/collision";
import { getProfile } from "./core/profiles";
import type { Channel, PriceObservation, ProductStatus } from "./core/types";

export type { CampaignCollision, CampaignPlan };

export function validateCampaigns(input: readonly CampaignPlan[]): { campaigns: CampaignPlan[]; error?: undefined } | { error: string; campaigns?: undefined } {
  if (input.length < 2) return { error: "Au moins 2 campagnes sont requises." };
  for (const c of input) {
    if (!c.id || !c.name) return { error: "Chaque campagne doit avoir un nom." };
    if (!Number.isInteger(c.discountPct) || c.discountPct < 1 || c.discountPct > 99) {
      return { error: `Remise invalide pour ${c.name} (entier 1-99).` };
    }
    const s = Date.parse(c.startsAt);
    const e = Date.parse(c.endsAt);
    if (Number.isNaN(s) || Number.isNaN(e) || e <= s) return { error: `Dates invalides pour ${c.name}.` };
  }
  return { campaigns: [...input] };
}

export interface CooldownResult {
  campaigns: CampaignPlan[];
  collisions: CampaignCollision[];
  cleanSkus: string[];
}

/** Read-only: builds per-variant histories for one market and calls the pure collision engine. */
export async function loadCooldown(args: {
  shop: string;
  prisma: PrismaClient;
  campaigns: readonly CampaignPlan[];
  marketCode: string;
  now?: Date;
}): Promise<CooldownResult> {
  const { shop, prisma, marketCode } = args;
  const now = args.now ?? new Date();
  const campaigns = [...args.campaigns].sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));

  const events = await prisma.priceEvent.findMany({
    where: { shop, marketCode, channel: "ONLINE_STORE" },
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
  const cfg = await prisma.marketConfig.findFirst({ where: { shop, marketCode } });
  const profile = getProfile(
    marketCode,
    cfg
      ? {
          includeServices: cfg.includeServices,
          allowProgressiveFreeze: cfg.allowProgressiveFreeze,
          maxContinuousWaveDays: cfg.maxContinuousWaveDays,
          enableSoldesEligibilityCheck: cfg.enableSoldesEligibilityCheck,
          fxRoundingToleranceCents: cfg.fxRoundingToleranceCents,
          fxMode: cfg.fxMode === "DYNAMIC_FX" ? "DYNAMIC_FX" : "FIXED",
        }
      : {},
  );
  return {
    campaigns,
    collisions: detectCampaignCollisions(catalog, campaigns, profile),
    cleanSkus: findCleanSkusReadyNow(catalog, now.toISOString()),
  };
}
