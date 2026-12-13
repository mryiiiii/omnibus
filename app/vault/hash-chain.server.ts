import { createHash } from "node:crypto";
import type { PriceEvent, PrismaClient } from "@prisma/client";

export const GENESIS_HASH = "GENESIS";

export interface PriceEventInput {
  variantId: string;
  marketCode: string;
  channel: string;
  priceCents: number;
  compareAtPriceCents: number | null;
  currency: string;
  productStatus: string;
  publishedOnOnlineStore: boolean;
  availableForSale: boolean;
  countsTowardLegalWindow: boolean;
  source: string;
  observedAt: Date;
}

export type CanonicalFields = PriceEventInput & { seq: number; shop: string };

export type VaultIntegrityResult =
  | { valid: true; checked: number }
  | { valid: false; checked: number; brokenAtSeq: number; reason: string };

const flag = (b: boolean): string => (b ? "1" : "0");

export function canonicalPayload(e: CanonicalFields): string {
  return [
    e.seq,
    e.shop,
    e.variantId,
    e.marketCode,
    e.channel,
    e.priceCents,
    e.compareAtPriceCents ?? "null",
    e.currency,
    e.productStatus,
    flag(e.publishedOnOnlineStore),
    flag(e.availableForSale),
    flag(e.countsTowardLegalWindow),
    e.source,
    e.observedAt.toISOString(),
  ].join("|");
}

export function computeRowHash(prevHash: string, canonical: string): string {
  return createHash("sha256").update(`${prevHash}|${canonical}`).digest("hex");
}

const MAX_APPEND_ATTEMPTS = 8;

/** Only insert path for PriceEvent: append-only, chained per shop. Retries when a concurrent writer took the seq. */
export async function appendPriceEvent(
  shop: string,
  input: PriceEventInput,
  prisma: PrismaClient,
): Promise<PriceEvent> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await prisma.$transaction(async (tx) => {
        const last = await tx.priceEvent.findFirst({ where: { shop }, orderBy: { seq: "desc" } });
        const seq = (last?.seq ?? 0) + 1;
        const prevHash = last?.rowHash ?? GENESIS_HASH;
        const rowHash = computeRowHash(prevHash, canonicalPayload({ ...input, seq, shop }));
        return tx.priceEvent.create({ data: { ...input, shop, seq, prevHash, rowHash } });
      });
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code !== "P2002" || attempt >= MAX_APPEND_ATTEMPTS) throw err;
    }
  }
}

const VERIFY_PAGE = 1000;

export async function verifyVaultIntegrity(shop: string, prisma: PrismaClient): Promise<VaultIntegrityResult> {
  let prev = GENESIS_HASH;
  let expectedSeq = 1;
  let checked = 0;
  let after = 0;
  for (;;) {
    const rows = await prisma.priceEvent.findMany({
      where: { shop, seq: { gt: after } },
      orderBy: { seq: "asc" },
      take: VERIFY_PAGE,
    });
    if (rows.length === 0) break;
    for (const row of rows) {
      const fail = (reason: string): VaultIntegrityResult => ({
        valid: false,
        checked,
        brokenAtSeq: row.seq,
        reason,
      });
      if (row.seq !== expectedSeq) return fail(`sequence gap: expected ${expectedSeq}`);
      if (row.prevHash !== prev) return fail("prevHash does not match previous rowHash");
      if (row.rowHash !== computeRowHash(prev, canonicalPayload(row))) return fail("rowHash mismatch (row tampered)");
      prev = row.rowHash;
      expectedSeq++;
      checked++;
    }
    after = rows[rows.length - 1]?.seq ?? after;
  }
  return { valid: true, checked };
}
