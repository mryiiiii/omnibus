/** Pure domain types. All money is integer minor units (cents). */

export type Severity = "INFO" | "WARNING" | "DEVIATION";

export type VariantStatus = "NORMAL" | "PROMO_WAVE" | "DEVIATION" | "EXEMPT" | "WARMING_UP";

export type ReasonCode =
  // INFO
  | "WARMING_UP"
  | "SILENT_PRICE_DROP"
  | "EXEMPT_PERISHABLE"
  | "EXEMPT_RRP"
  | "EXEMPT_OUT_OF_SCOPE"
  | "GHOST_PRICE_IGNORED"
  | "FX_DRIFT_WITHIN_TOLERANCE"
  | "PROGRESSIVE_FREEZE_ACTIVE"
  | "ORDER_BOOTSTRAP_FLOOR_USED"
  // INFO signal: the wave freeze was lost; a deviation, if any, comes from the Aldi checks below
  | "PROGRESSIVE_WAVE_BROKEN"
  // WARNING
  | "EXCESSIVE_PROMO_DURATION"
  | "EXCESSIVE_PROMO_RATIO_90D"
  | "UNTRACKED_PUBLIC_DISCOUNT_ACTIVE"
  | "LAUNCH_OFFER_HIGH_RISK"
  | "SUSPICIOUS_BRIEF_PRICE_SPIKE"
  | "SOLDES_FR_UNDER_30D"
  | "RRP_DISPLAY_UNCONFIRMED"
  // DEVIATION
  | "COMPARE_AT_EXCEEDS_30D_LOW"
  | "NO_REAL_REDUCTION"
  | "DISCOUNT_PCT_EXCEEDS_LEGAL_MAX";

export type Channel = "ONLINE_STORE" | "POS";

export type ProductStatus = "ACTIVE" | "DRAFT" | "ARCHIVED";

export type ObservationSource =
  | "cron"
  | "webhook"
  | "initial_sync"
  | "catalog_sync"
  | "order_bootstrap"
  | "csv_import"
  | "simulation";

export type FxMode = "FIXED" | "DYNAMIC_FX";

export type MarketCode = "FR" | "DE" | "NL" | "BE" | "ES" | "IT" | "PL" | "SE" | "EU_DEFAULT";

export interface MarketLegalProfile {
  marketCode: MarketCode;
  includeServices: boolean;
  allowProgressiveFreeze: boolean;
  /** Max continuous progressive-markdown wave length in days (campaign bound). */
  maxContinuousWaveDays: number;
  enableSoldesEligibilityCheck: boolean;
  fxMode: FxMode;
  /** Price drift (cents) ignored on DYNAMIC_FX markets; 0 on FIXED. */
  fxRoundingToleranceCents: number;
}

/** One practiced (or candidate) price observation. Integer cents only. */
export interface PriceObservation {
  priceCents: number;
  compareAtPriceCents: number | null;
  observedAt: string; // ISO-8601 UTC
  productStatus: ProductStatus;
  publishedOnOnlineStore: boolean;
  availableForSale: boolean;
  channel: Channel;
  source: ObservationSource;
  requiresShipping: boolean;
  /** Net public discount (%) active on top of the price, if known. */
  activePublicDiscountPct?: number;
  hasActiveBxgyOnly?: boolean;
  marketCode?: string;
  currency?: string;
}

export interface EvaluationResult {
  status: VariantStatus;
  severity: Severity;
  legalReferencePriceCents: number | null;
  windowLowest30dCents: number | null;
  frozenReferencePriceCents: number | null;
  effectivePriceCents: number;
  compareAtPriceCents: number | null;
  priceGapCents: number;
  displayedDiscountPct: number | null;
  maxLegalDiscountPct: number | null;
  triggeringEventAt: string | null;
  nextSafeDateForTargetCompareAt: string | null;
  daysOfHistoryObserved: number;
  reasonCodes: ReasonCode[];
  recommendation: string;
}

const DECIMAL_RE = /^\d+(\.\d{1,2})?$/;

/** Parse a non-negative decimal string (max 2 decimals) to integer cents, no floats. */
export function toCents(amount: string): number {
  const s = amount.trim();
  if (!DECIMAL_RE.test(s)) {
    throw new Error(`Invalid money amount: "${amount}"`);
  }
  const [whole = "0", frac = ""] = s.split(".");
  return Number(whole) * 100 + Number(frac.padEnd(2, "0"));
}

/** Format integer cents as a decimal string, e.g. 1999 -> "19.99". */
export function formatCents(cents: number): string {
  if (!Number.isSafeInteger(cents) || cents < 0) {
    throw new Error(`Invalid cents value: ${cents}`);
  }
  const whole = Math.trunc(cents / 100);
  const frac = String(cents % 100).padStart(2, "0");
  return `${whole}.${frac}`;
}
