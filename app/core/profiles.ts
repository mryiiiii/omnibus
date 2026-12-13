import type { MarketCode, MarketLegalProfile } from "./types";

const eu = (
  marketCode: MarketCode,
  overrides: Partial<MarketLegalProfile> = {},
): MarketLegalProfile => ({
  marketCode,
  includeServices: false,
  allowProgressiveFreeze: false,
  maxContinuousWaveDays: 0,
  enableSoldesEligibilityCheck: false,
  fxMode: "FIXED",
  fxRoundingToleranceCents: 0,
  ...overrides,
});

export const COUNTRY_PROFILES: Readonly<Record<MarketCode, MarketLegalProfile>> = {
  FR: eu("FR", {
    includeServices: true,
    allowProgressiveFreeze: true,
    maxContinuousWaveDays: 35,
    enableSoldesEligibilityCheck: true,
  }),
  DE: eu("DE"),
  NL: eu("NL"),
  BE: eu("BE"),
  ES: eu("ES"),
  IT: eu("IT"),
  PL: eu("PL", { fxMode: "DYNAMIC_FX", fxRoundingToleranceCents: 100 }),
  SE: eu("SE", { fxMode: "DYNAMIC_FX", fxRoundingToleranceCents: 100 }),
  EU_DEFAULT: eu("EU_DEFAULT"),
};

/** Resolve a market profile (unknown codes -> EU_DEFAULT), with optional overrides. */
export function getProfile(
  marketCode: string,
  overrides: Partial<MarketLegalProfile> = {},
): MarketLegalProfile {
  const base = Object.hasOwn(COUNTRY_PROFILES, marketCode)
    ? COUNTRY_PROFILES[marketCode as MarketCode]
    : COUNTRY_PROFILES.EU_DEFAULT;
  return { ...base, ...overrides };
}

/** True when drift is ignorable: only on DYNAMIC_FX markets, within tolerance. */
export function isWithinFxTolerance(
  profile: MarketLegalProfile,
  previousCents: number,
  currentCents: number,
): boolean {
  const drift = Math.abs(currentCents - previousCents);
  if (drift === 0) return true;
  return profile.fxMode === "DYNAMIC_FX" && drift <= profile.fxRoundingToleranceCents;
}
