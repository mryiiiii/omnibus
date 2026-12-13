import type { PrismaClient } from "@prisma/client";
import { toCents } from "../core/types";
import { appendPriceEvent } from "../vault/hash-chain.server";

export interface CsvImportArgs {
  shop: string;
  csv: string;
  prisma: PrismaClient;
  channel?: string;
}
export interface CsvImportResult {
  imported: number;
  skipped: number;
  errors: { line: number; message: string }[];
}

const REQUIRED = ["variant_id", "market_code", "price", "currency", "observed_at"] as const;

/** Minimal RFC 4180 line splitter (quoted fields, doubled quotes). */
function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line.charAt(i);
    if (quoted) {
      if (ch === '"' && line.charAt(i + 1) === '"') {
        cur += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out.map((f) => f.trim());
}

interface Row {
  line: number;
  variantId: string;
  marketCode: string;
  priceCents: number;
  compareAtPriceCents: number | null;
  currency: string;
  observedAt: Date;
}

/** Optional ERP history import. Columns: variant_id, market_code, price, [compare_at_price], currency, observed_at. */
export async function importPriceHistoryCsv(args: CsvImportArgs): Promise<CsvImportResult> {
  const { shop, prisma } = args;
  const channel = args.channel ?? "ONLINE_STORE";
  const lines = args.csv.split(/\r?\n/);
  const header = splitCsvLine(lines[0] ?? "").map((h) => h.toLowerCase());
  const missing = REQUIRED.filter((h) => !header.includes(h));
  if (missing.length) throw new Error(`CSV header missing required column(s): ${missing.join(", ")}`);
  const col = (cells: string[], name: string): string => cells[header.indexOf(name)] ?? "";

  const result: CsvImportResult = { imported: 0, skipped: 0, errors: [] };
  const rows: Row[] = [];
  lines.slice(1).forEach((raw, idx) => {
    if (!raw.trim()) return;
    const line = idx + 2;
    const cells = splitCsvLine(raw);
    try {
      const observedAt = new Date(col(cells, "observed_at"));
      if (Number.isNaN(observedAt.getTime())) throw new Error("Invalid observed_at");
      const variantId = col(cells, "variant_id");
      if (!variantId) throw new Error("Missing variant_id");
      const compareAt = col(cells, "compare_at_price");
      rows.push({
        line,
        variantId,
        marketCode: col(cells, "market_code") || "FR",
        priceCents: toCents(col(cells, "price")),
        compareAtPriceCents: compareAt ? toCents(compareAt) : null,
        currency: col(cells, "currency") || "EUR",
        observedAt,
      });
    } catch (err) {
      result.errors.push({ line, message: err instanceof Error ? err.message : String(err) });
    }
  });

  rows.sort((a, b) => a.observedAt.getTime() - b.observedAt.getTime() || a.line - b.line);
  for (const r of rows) {
    const dup = await prisma.priceEvent.findFirst({
      where: {
        shop, variantId: r.variantId, marketCode: r.marketCode, channel,
        source: "csv_import", observedAt: r.observedAt, priceCents: r.priceCents,
      },
    });
    if (dup) {
      result.skipped += 1;
      continue;
    }
    await appendPriceEvent(
      shop,
      {
        variantId: r.variantId,
        marketCode: r.marketCode,
        channel,
        priceCents: r.priceCents,
        compareAtPriceCents: r.compareAtPriceCents,
        currency: r.currency,
        productStatus: "ACTIVE",
        publishedOnOnlineStore: true,
        availableForSale: true,
        countsTowardLegalWindow: true,
        source: "csv_import",
        observedAt: r.observedAt,
      },
      prisma,
    );
    result.imported += 1;
  }
  return result;
}
