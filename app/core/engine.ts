import { isWithinFxTolerance } from "./profiles";
import { formatCents } from "./types";
import type {
  EvaluationResult,
  MarketLegalProfile,
  PriceObservation,
  ReasonCode,
  Severity,
  VariantStatus,
} from "./types";

export type ExemptionReason = "EXEMPT_PERISHABLE" | "EXEMPT_RRP" | "EXEMPT_OUT_OF_SCOPE";

export interface EngineOptions {
  /** First time the product was published; used for launch / warm-up / Soldes checks. */
  productFirstPublishedAt?: string | null;
  isFrenchSoldes?: boolean;
  soldesStartDate?: string;
  exemption?: { reasonType: ExemptionReason; rrpDisplayConfirmed?: boolean };
}

const DAY_MS = 86_400_000;
const WINDOW_DAYS = 30;

const WARNING_CODES: ReadonlySet<ReasonCode> = new Set<ReasonCode>([
  "EXCESSIVE_PROMO_DURATION",
  "EXCESSIVE_PROMO_RATIO_90D",
  "UNTRACKED_PUBLIC_DISCOUNT_ACTIVE",
  "LAUNCH_OFFER_HIGH_RISK",
  "SUSPICIOUS_BRIEF_PRICE_SPIKE",
  "SOLDES_FR_UNDER_30D",
  "RRP_DISPLAY_UNCONFIRMED",
]);

interface Point {
  priceCents: number;
  compareAtPriceCents: number | null;
  ms: number;
  source: PriceObservation["source"];
}

interface Floor {
  cents: number;
  ms: number;
  source: PriceObservation["source"];
}

const toPoint = (o: PriceObservation): Point => ({
  priceCents: o.priceCents,
  compareAtPriceCents: o.compareAtPriceCents,
  ms: Date.parse(o.observedAt),
  source: o.source,
});

const isPracticed = (o: PriceObservation): boolean =>
  o.productStatus === "ACTIVE" &&
  o.publishedOnOnlineStore &&
  o.availableForSale &&
  o.channel === "ONLINE_STORE";

const isPromo = (p: Point): boolean =>
  p.compareAtPriceCents !== null && p.compareAtPriceCents > p.priceCents;

/** Lowest practiced price over [at-30d, at), including the price carried into the window. */
function windowFloor(events: readonly Point[], at: number): Floor | null {
  const start = at - WINDOW_DAYS * DAY_MS;
  let carry: Point | undefined;
  const inWindow: Point[] = [];
  for (const e of events) {
    if (e.ms >= at) break;
    if (e.ms < start) carry = e;
    else inWindow.push(e);
  }
  let best: Floor | null = null;
  for (const e of carry ? [carry, ...inWindow] : inWindow) {
    if (best === null || e.priceCents < best.cents) {
      best = { cents: e.priceCents, ms: e.ms, source: e.source };
    }
  }
  return best;
}

/** Share of the last 90 days (in ms) spent on an announced promo. */
function promoMsLast90d(points: readonly Point[], t: number): number {
  const start = t - 90 * DAY_MS;
  let total = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const cur = points[i];
    const next = points[i + 1];
    if (!cur || !next || !isPromo(cur)) continue;
    const from = Math.max(cur.ms, start);
    const to = Math.min(next.ms, t);
    if (to > from) total += to - from;
  }
  return total;
}

/** Earliest date a compareAt target becomes legal, assuming the discounted price ends. */
function nextSafeDate(events: readonly Point[], target: number): string | null {
  let last = -1;
  events.forEach((e, i) => {
    if (e.priceCents < target) last = i;
  });
  const next = events[last + 1];
  if (last < 0 || !next) return null;
  return new Date(next.ms + WINDOW_DAYS * DAY_MS).toISOString();
}

/**
 * Pure, deterministic Omnibus evaluation. No I/O, integer cents only.
 * `history` may contain any market/channel/ghost rows; they are filtered here.
 */
export function evaluatePriceTimeline(
  history: readonly PriceObservation[],
  candidate: PriceObservation,
  profile: MarketLegalProfile,
  options: EngineOptions = {},
): EvaluationResult {
  const t = Date.parse(candidate.observedAt);
  const windowStart = t - WINDOW_DAYS * DAY_MS;
  const codes = new Set<ReasonCode>();

  const prior = history
    .filter(
      (o) =>
        (o.marketCode === undefined ||
          candidate.marketCode === undefined ||
          o.marketCode === candidate.marketCode) &&
        Date.parse(o.observedAt) < t,
    )
    .sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt));

  if (prior.some((o) => !isPracticed(o) && Date.parse(o.observedAt) >= windowStart)) {
    codes.add("GHOST_PRICE_IGNORED");
  }

  const events = prior.filter(isPracticed).map(toPoint);
  const cand = toPoint(candidate);
  const pts = [...events, cand];
  const n = pts.length - 1;
  const price = (i: number): number => pts[i]?.priceCents ?? 0;

  // --- effective price (public discounts only; BXGY / segments excluded upstream) ---
  const discountPct = candidate.activePublicDiscountPct ?? 0;
  const effective =
    discountPct > 0
      ? Math.round((candidate.priceCents * (100 - discountPct)) / 100)
      : candidate.priceCents;
  const announcing =
    candidate.compareAtPriceCents !== null && candidate.compareAtPriceCents > candidate.priceCents;
  const compareAt = candidate.compareAtPriceCents;

  // --- wave detection: chain of non-increasing prices ending at the candidate ---
  let w = n;
  while (w > 0 && price(w) <= price(w - 1)) w--;
  let m = -1;
  for (let i = w + 1; i <= n; i++) {
    if (price(i) < price(w)) {
      m = i;
      break;
    }
  }
  const waveStart = m >= 0 && m < n ? pts[m]?.ms ?? null : null;
  const inWave = waveStart !== null;
  const deeper = inWave && price(n) < price(m);
  let frozen: Floor | null = null;
  if (inWave && waveStart !== null) {
    const base = windowFloor(events, waveStart);
    const withinBound = t - waveStart <= profile.maxContinuousWaveDays * DAY_MS;
    if (base && (!deeper || (profile.allowProgressiveFreeze && withinBound))) frozen = base;
  }

  const floor = windowFloor(events, t);
  const reference = frozen ? frozen.cents : floor ? floor.cents : null;
  const triggeringMs = frozen ? frozen.ms : floor ? floor.ms : null;
  if (frozen && deeper) codes.add("PROGRESSIVE_FREEZE_ACTIVE");
  if (!frozen && floor?.source === "order_bootstrap") codes.add("ORDER_BOOTSTRAP_FLOOR_USED");

  const maxLegal =
    reference !== null && reference > 0
      ? Math.floor((100 * Math.max(0, reference - effective)) / reference)
      : null;
  const displayed =
    announcing && compareAt !== null
      ? Math.floor((100 * Math.max(0, compareAt - effective)) / compareAt)
      : null;
  const daysObserved = events[0]
    ? Math.min(WINDOW_DAYS, Math.floor((t - events[0].ms) / DAY_MS))
    : 0;

  const firstPub = options.productFirstPublishedAt
    ? Date.parse(options.productFirstPublishedAt)
    : null;
  const productIsOld = firstPub === null || firstPub <= windowStart;

  // --- scope & exemptions ---
  let exemption: ExemptionReason | null = options.exemption?.reasonType ?? null;
  if (
    exemption === null &&
    !profile.includeServices &&
    !candidate.requiresShipping &&
    profile.marketCode !== "FR"
  ) {
    exemption = "EXEMPT_OUT_OF_SCOPE";
  }

  const tolerance = profile.fxMode === "DYNAMIC_FX" ? profile.fxRoundingToleranceCents : 0;
  let nextSafe: string | null = null;
  let launchRisk = false;
  let deviation = false;

  if (exemption !== null) {
    codes.add(exemption);
    if (exemption === "EXEMPT_RRP" && !options.exemption?.rrpDisplayConfirmed) {
      codes.add("RRP_DISPLAY_UNCONFIRMED");
    }
  } else {
    // --- Aldi Süd checks ---
    if (announcing && compareAt !== null) {
      if (reference === null) {
        if (events.length === 0 && firstPub !== null && firstPub > windowStart) {
          launchRisk = true;
          codes.add("LAUNCH_OFFER_HIGH_RISK");
        }
      } else {
        const gap = compareAt - reference;
        if (gap > tolerance) {
          deviation = true;
          codes.add("COMPARE_AT_EXCEEDS_30D_LOW");
          nextSafe = nextSafeDate(events, compareAt);
        } else if (gap > 0) {
          codes.add("FX_DRIFT_WITHIN_TOLERANCE");
        }
        if (effective >= reference) {
          deviation = true;
          codes.add("NO_REAL_REDUCTION");
        }
        if (displayed !== null && maxLegal !== null && displayed > maxLegal) {
          deviation = true;
          codes.add("DISCOUNT_PCT_EXCEEDS_LEGAL_MAX");
        }
      }
    }

    // --- progressive wave broken (markdown followed by a rise inside the window) ---
    if (profile.allowProgressiveFreeze && announcing && !frozen) {
      for (let i = 2; i <= n; i++) {
        if (
          price(i) > price(i - 1) &&
          price(i - 1) < price(i - 2) &&
          (pts[i]?.ms ?? 0) >= windowStart
        ) {
          codes.add("PROGRESSIVE_WAVE_BROKEN");
          break;
        }
      }
    }

    // --- silent drop / FX drift ---
    const prev = events[events.length - 1];
    if (!announcing && prev && candidate.priceCents !== prev.priceCents) {
      if (isWithinFxTolerance(profile, prev.priceCents, candidate.priceCents)) {
        codes.add("FX_DRIFT_WITHIN_TOLERANCE");
      } else if (candidate.priceCents < prev.priceCents) {
        codes.add("SILENT_PRICE_DROP");
      }
    }

    // --- anti-abuse (Art. L. 121-2) ---
    if (waveStart !== null && t - waveStart > 30 * DAY_MS) codes.add("EXCESSIVE_PROMO_DURATION");
    if (promoMsLast90d(pts, t) * 2 > 90 * DAY_MS) codes.add("EXCESSIVE_PROMO_RATIO_90D");
    const last = events[events.length - 1];
    const beforeLast = events[events.length - 2];
    if (
      last &&
      beforeLast &&
      last.priceCents > beforeLast.priceCents &&
      candidate.priceCents < last.priceCents &&
      t - last.ms < DAY_MS
    ) {
      codes.add("SUSPICIOUS_BRIEF_PRICE_SPIKE");
    }
    if (discountPct > 0) codes.add("UNTRACKED_PUBLIC_DISCOUNT_ACTIVE");

    // --- French Soldes eligibility (Art. L. 310-3) ---
    if (
      options.isFrenchSoldes &&
      profile.enableSoldesEligibilityCheck &&
      options.soldesStartDate &&
      firstPub !== null &&
      Date.parse(options.soldesStartDate) - firstPub < WINDOW_DAYS * DAY_MS
    ) {
      codes.add("SOLDES_FR_UNDER_30D");
    }
  }

  // --- status & severity ---
  const warming =
    exemption === null && !deviation && !launchRisk && announcing && daysObserved < WINDOW_DAYS && productIsOld;
  if (warming) codes.add("WARMING_UP");

  let status: VariantStatus;
  if (exemption !== null) status = "EXEMPT";
  else if (deviation || launchRisk) status = "DEVIATION";
  else if (warming) status = "WARMING_UP";
  else if (announcing || inWave) status = "PROMO_WAVE";
  else status = "NORMAL";

  let severity: Severity = status === "DEVIATION" ? "DEVIATION" : "INFO";
  if (severity === "INFO" && [...codes].some((c) => WARNING_CODES.has(c))) severity = "WARNING";

  const currency = candidate.currency ?? "EUR";
  let recommendation = "No action required.";
  if (status === "DEVIATION" && reference !== null) {
    recommendation =
      `Align compareAtPrice to ${formatCents(reference)} ${currency} (max -${maxLegal ?? 0}%)` +
      (nextSafe ? ` or wait until ${nextSafe.slice(0, 10)}.` : ".");
  } else if (launchRisk) {
    recommendation = "Remove the struck-through price until a 30-day practiced price exists.";
  } else if (status === "WARMING_UP") {
    recommendation = "Less than 30 days of price history observed; reference may be incomplete.";
  } else if (severity === "WARNING") {
    recommendation = "Review the flagged warnings before running this promotion.";
  }

  return {
    status,
    severity,
    legalReferencePriceCents: reference,
    windowLowest30dCents: floor ? floor.cents : null,
    frozenReferencePriceCents: frozen ? frozen.cents : null,
    effectivePriceCents: effective,
    compareAtPriceCents: compareAt,
    priceGapCents: compareAt !== null && reference !== null ? Math.max(0, compareAt - reference) : 0,
    displayedDiscountPct: displayed,
    maxLegalDiscountPct: maxLegal,
    triggeringEventAt: triggeringMs !== null ? new Date(triggeringMs).toISOString() : null,
    nextSafeDateForTargetCompareAt: nextSafe,
    daysOfHistoryObserved: daysObserved,
    reasonCodes: [...codes],
    recommendation,
  };
}
