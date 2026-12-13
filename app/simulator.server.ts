import type { PrismaClient } from "@prisma/client";
import { evaluatePriceTimeline } from "./core/engine";
import { formatCents, toCents } from "./core/types";
import type { PriceObservation, ReasonCode } from "./core/types";
import { loadEvalContext, toObservation } from "./state.server";
import type { AdminGraphql } from "./shopify/catalog-sync.server";

export interface SimRowInput {
  variantId: string;
  marketCode: string;
  priceCents?: number;
  compareAtPriceCents?: number | null;
}

export interface SimRowResult {
  variantId: string;
  marketCode: string;
  priceCents: number;
  compareAtPriceCents: number | null;
  verdict: "OK" | "WARNING" | "DEVIATION";
  status: string;
  reasonCodes: ReasonCode[];
  legalReferencePriceCents: number | null;
  maxLegalDiscountPct: number | null;
  priceGapCents: number;
  nextSafeDate: string | null;
  /** Compare-at that would be compliant (null = remove it). */
  adjustedCompareAtPriceCents: number | null;
}

export interface SimulationResult {
  summary: { ok: number; warning: number; deviation: number };
  rows: SimRowResult[];
  skipped: Array<{ variantId: string; marketCode: string; reason: string }>;
}

const MONEY_RE = /^\d+(\.\d{1,2})?$/;

/** CSV columns: variant_id,market_code,price,[compare_at_price]. Decimal strings -> cents at the boundary. */
export function parseSimulationCsv(csv: string): {
  rows: Array<Required<SimRowInput>>;
  errors: Array<{ line: number; message: string }>;
} {
  const rows: Array<Required<SimRowInput>> = [];
  const errors: Array<{ line: number; message: string }> = [];
  csv.split(/\r?\n/).forEach((raw, i) => {
    const line = i + 1;
    if (i === 0 || raw.trim() === "") return;
    const [variantId = "", marketCode = "", price = "", compareAt = ""] = raw.split(",").map((c) => c.trim());
    if (!variantId || !marketCode || !MONEY_RE.test(price) || (compareAt !== "" && !MONEY_RE.test(compareAt))) {
      errors.push({ line, message: "Ligne invalide" });
      return;
    }
    rows.push({
      variantId,
      marketCode,
      priceCents: toCents(price),
      compareAtPriceCents: compareAt === "" ? null : toCents(compareAt),
    });
  });
  return { rows, errors };
}

type VariantNodes = { variants?: { nodes?: Array<{ id: string }> } };

/** Resolve a Collection or Tag to variant ids (read-only GraphQL Admin query). */
export async function resolveScopeVariants(
  admin: AdminGraphql,
  scopeType: "COLLECTION" | "TAG",
  scopeId: string,
): Promise<string[]> {
  const ids: string[] = [];
  if (scopeType === "COLLECTION") {
    const q = `query($id: ID!) { collection(id: $id) { products(first: 250) { nodes { variants(first: 50) { nodes { id } } } } } }`;
    const json = (await admin(q, { id: scopeId })) as { data?: { collection?: { products?: { nodes?: VariantNodes[] } } } };
    for (const p of json.data?.collection?.products?.nodes ?? []) for (const v of p.variants?.nodes ?? []) ids.push(v.id);
  } else {
    const q = `query($query: String!) { products(first: 250, query: $query) { nodes { variants(first: 50) { nodes { id } } } } }`;
    const json = (await admin(q, { query: `tag:${JSON.stringify(scopeId)}` })) as {
      data?: { products?: { nodes?: VariantNodes[] } };
    };
    for (const p of json.data?.products?.nodes ?? []) for (const v of p.variants?.nodes ?? []) ids.push(v.id);
  }
  return [...new Set(ids)];
}

export interface RunSimulationArgs {
  shop: string;
  prisma: PrismaClient;
  rows: SimRowInput[];
  now?: Date;
  /** Apply this % off the current price (compare-at = current price) for rows without explicit prices. */
  discountPct?: number;
  /** ISO date; enables the FR Soldes eligibility check, candidate observed at this date. */
  soldesStartDate?: string;
}

/** What-if run: reads the ledger, evaluates in memory (dry run). NEVER writes a PriceEvent. */
export async function runSimulation(args: RunSimulationArgs): Promise<SimulationResult> {
  const { shop, prisma, soldesStartDate } = args;
  const at = soldesStartDate ? new Date(soldesStartDate) : (args.now ?? new Date());
  const result: SimulationResult = { summary: { ok: 0, warning: 0, deviation: 0 }, rows: [], skipped: [] };

  for (const input of args.rows) {
    const events = await prisma.priceEvent.findMany({
      where: { shop, variantId: input.variantId, marketCode: input.marketCode, channel: "ONLINE_STORE", observedAt: { lt: at } },
      orderBy: { seq: "asc" },
    });
    const history = events.map((e) => toObservation(e));
    const current = history[history.length - 1];

    let priceCents = input.priceCents;
    let compareAt = input.compareAtPriceCents ?? null;
    if (priceCents === undefined) {
      if (!current || args.discountPct === undefined) {
        result.skipped.push({ variantId: input.variantId, marketCode: input.marketCode, reason: "Aucun prix actuel ou remise" });
        continue;
      }
      priceCents = Math.round((current.priceCents * (100 - args.discountPct)) / 100);
      compareAt = current.priceCents;
    }

    const ctx = await loadEvalContext(prisma, shop, input.variantId, input.marketCode);
    const { profile } = ctx;
    const candidate: PriceObservation = {
      priceCents,
      compareAtPriceCents: compareAt,
      observedAt: at.toISOString(),
      productStatus: "ACTIVE",
      publishedOnOnlineStore: true,
      availableForSale: true,
      channel: "ONLINE_STORE",
      source: "simulation",
      requiresShipping: ctx.requiresShipping,
      marketCode: input.marketCode,
    };
    const r = evaluatePriceTimeline(history, candidate, profile, {
      ...ctx.options,
      ...(soldesStartDate ? { isFrenchSoldes: true, soldesStartDate } : {}),
    });

    const verdict = r.severity === "DEVIATION" ? "DEVIATION" : r.severity === "WARNING" ? "WARNING" : "OK";
    result.summary[verdict === "OK" ? "ok" : verdict === "WARNING" ? "warning" : "deviation"]++;

    let adjusted = compareAt;
    if (verdict === "DEVIATION" && compareAt !== null) {
      const ref = r.legalReferencePriceCents;
      adjusted = ref !== null && ref > priceCents && ref < compareAt ? ref : ref !== null && ref > priceCents ? compareAt : null;
    }
    result.rows.push({
      variantId: input.variantId,
      marketCode: input.marketCode,
      priceCents,
      compareAtPriceCents: compareAt,
      verdict,
      status: r.status,
      reasonCodes: r.reasonCodes,
      legalReferencePriceCents: r.legalReferencePriceCents,
      maxLegalDiscountPct: r.maxLegalDiscountPct,
      priceGapCents: r.priceGapCents,
      nextSafeDate: r.nextSafeDateForTargetCompareAt,
      adjustedCompareAtPriceCents: adjusted,
    });
  }
  return result;
}

/** CSV of the simulated rows with compare-at aligned to the legal 30d low (or removed). */
export function exportAdjustedCsv(result: SimulationResult): string {
  const lines = ["variant_id,market_code,price,compare_at_price,status,adjustment"];
  for (const r of result.rows) {
    const changed = r.adjustedCompareAtPriceCents !== r.compareAtPriceCents;
    const adjustment = !changed
      ? "NONE"
      : r.adjustedCompareAtPriceCents === null
        ? "COMPARE_AT_REMOVED"
        : "COMPARE_AT_ALIGNED_TO_30D_LOW";
    lines.push(
      [
        r.variantId,
        r.marketCode,
        formatCents(r.priceCents),
        r.adjustedCompareAtPriceCents === null ? "" : formatCents(r.adjustedCompareAtPriceCents),
        r.verdict,
        adjustment,
      ].join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}
