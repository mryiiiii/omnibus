import type { PrismaClient } from "@prisma/client";
import { COUNTRY_PROFILES } from "./core/profiles";
import type { FxMode, MarketCode } from "./core/types";

export const MARKET_CODES = Object.keys(COUNTRY_PROFILES) as MarketCode[];
const DEFAULT_CURRENCY: Partial<Record<MarketCode, string>> = { PL: "PLN", SE: "SEK" };

export interface MarketRow {
  marketCode: MarketCode;
  enabled: boolean;
  currency: string;
  fxMode: FxMode;
  fxRoundingToleranceCents: number;
  includeServices: boolean;
  includeServicesLocked: boolean;
  allowProgressiveFreeze: boolean;
  enableSoldesCheck: boolean;
  maxContinuousWaveDays: number;
}

export interface MarketInput {
  marketCode: string;
  currency: string;
  includeServices: boolean;
  allowProgressiveFreeze: boolean;
  enableSoldesCheck: boolean;
  fxRoundingToleranceCents: number;
}

export type SaveResult = { ok: true; warnings: string[] } | { ok: false; error: string };

const isMarketCode = (c: string): c is MarketCode => Object.hasOwn(COUNTRY_PROFILES, c);

/** Any non-EUR currency floats against the euro -> DYNAMIC_FX. */
export const detectFxMode = (currency: string): FxMode =>
  currency.toUpperCase() === "EUR" ? "FIXED" : "DYNAMIC_FX";

/** Enabled = a MarketConfig row exists; otherwise show the country profile defaults. */
export async function loadMarkets(prisma: PrismaClient, shop: string): Promise<{ markets: MarketRow[] }> {
  const rows = await prisma.marketConfig.findMany({ where: { shop } });
  const byCode = new Map(rows.map((r) => [r.marketCode, r]));
  const markets = MARKET_CODES.map((marketCode): MarketRow => {
    const p = COUNTRY_PROFILES[marketCode];
    const r = byCode.get(marketCode);
    const currency = r?.currency ?? DEFAULT_CURRENCY[marketCode] ?? "EUR";
    return {
      marketCode,
      enabled: r !== undefined,
      currency,
      fxMode: (r?.fxMode as FxMode | undefined) ?? p.fxMode,
      fxRoundingToleranceCents: r?.fxRoundingToleranceCents ?? p.fxRoundingToleranceCents,
      includeServices: r?.includeServices ?? p.includeServices,
      includeServicesLocked: marketCode === "FR",
      allowProgressiveFreeze: r?.allowProgressiveFreeze ?? p.allowProgressiveFreeze,
      enableSoldesCheck: r?.enableSoldesEligibilityCheck ?? p.enableSoldesEligibilityCheck,
      maxContinuousWaveDays: r?.maxContinuousWaveDays ?? p.maxContinuousWaveDays,
    };
  });
  return { markets };
}

export async function saveMarketConfig(
  prisma: PrismaClient,
  shop: string,
  input: MarketInput,
): Promise<SaveResult> {
  const code = input.marketCode;
  if (!isMarketCode(code)) return { ok: false, error: `Marché inconnu : ${code}` };
  const tol = input.fxRoundingToleranceCents;
  if (!Number.isInteger(tol) || tol < 0) {
    return { ok: false, error: "La tolérance FX doit être un entier ≥ 0 (centimes)." };
  }
  const warnings: string[] = [];
  const isFr = code === "FR";
  if (isFr && !input.includeServices) {
    return {
      ok: false,
      error: "France : les services et biens numériques sont inclus par la loi (Art. L. 112-1-1), cette option est verrouillée.",
    };
  }
  const profile = COUNTRY_PROFILES[code];
  const currency = input.currency.trim().toUpperCase() || "EUR";
  const fxMode = detectFxMode(currency);
  if (isFr && !input.enableSoldesCheck) {
    warnings.push("Vérification d'éligibilité aux Soldes désactivée : risque de soldes non conformes (Art. L. 310-3).");
  }
  if (isFr && !input.allowProgressiveFreeze) {
    warnings.push("Gel progressif désactivé : les vagues de démarque progressive seront traitées comme des ruptures.");
  }
  const data = {
    currency,
    includeServices: isFr ? true : input.includeServices,
    allowProgressiveFreeze: input.allowProgressiveFreeze,
    maxContinuousWaveDays: profile.maxContinuousWaveDays || 35,
    enableSoldesEligibilityCheck: isFr ? input.enableSoldesCheck : false,
    fxMode,
    fxRoundingToleranceCents: fxMode === "DYNAMIC_FX" ? tol : 0,
  };
  await prisma.marketConfig.upsert({
    where: { shop_marketCode: { shop, marketCode: code } },
    create: { shop, marketCode: code, ...data },
    update: data,
  });
  return { ok: true, warnings };
}

/** Removes config only; the append-only PriceEvent ledger is never touched. */
export async function disableMarket(
  prisma: PrismaClient,
  shop: string,
  marketCode: string,
): Promise<{ ok: true }> {
  await prisma.marketConfig.deleteMany({ where: { shop, marketCode } });
  return { ok: true };
}
