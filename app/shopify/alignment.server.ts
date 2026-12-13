import type { PrismaClient } from "@prisma/client";
import { formatCents, toCents } from "../core/types";
import { runSimulation } from "../simulator.server";
import type { AdminGraphql } from "./catalog-sync.server";

export type AlignmentAction = "ALIGN" | "REMOVE";
export interface AlignmentSelection {
  variantId: string;
  marketCode: string;
  action: AlignmentAction;
}

const ROLLBACK_WINDOW_MS = 7 * 86_400_000;

export const FETCH_VARIANT_FOR_ALIGNMENT = `#graphql
query FetchVariantForAlignment($id: ID!) {
  productVariant(id: $id) { id price compareAtPrice product { id } }
}`;

// Contract §6: the ONLY place productVariantsBulkUpdate is allowed (explicit merchant opt-in).
export const ASSISTED_COMPARE_AT_ALIGN = `#graphql
mutation AssistedCompareAtAlign($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
  productVariantsBulkUpdate(productId: $productId, variants: $variants) {
    productVariants { id price compareAtPrice }
    userErrors { field message }
  }
}`;

interface BulkResponse {
  data?: { productVariantsBulkUpdate?: { userErrors?: Array<{ message: string }> } };
  errors?: unknown;
}

async function bulkUpdate(
  admin: AdminGraphql,
  productId: string,
  variants: Array<{ id: string; compareAtPrice: string | null }>,
): Promise<string | null> {
  const res = (await admin(ASSISTED_COMPARE_AT_ALIGN, { productId, variants })) as BulkResponse;
  if (res.errors) return "GraphQL error";
  const errs = res.data?.productVariantsBulkUpdate?.userErrors ?? [];
  return errs.length > 0 ? errs.map((e) => e.message).join("; ") : null;
}

const toInput = (id: string, cents: number | null) => ({ id, compareAtPrice: cents === null ? null : formatCents(cents) });

export interface ApplyResult {
  batchId: string;
  status: "APPLIED" | "FAILED";
  skipped: Array<{ variantId: string; reason: string }>;
}

/** Opt-in only. Persists the rollback snapshot BEFORE mutating Shopify. Never changes `price`. */
export async function applyAlignment(args: {
  shop: string;
  prisma: PrismaClient;
  admin: AdminGraphql;
  selections: readonly AlignmentSelection[];
  confirmed: boolean;
  now?: Date;
}): Promise<ApplyResult> {
  const { shop, prisma, admin } = args;
  if (args.confirmed !== true) throw new Error("Explicit merchant confirmation is required.");
  const now = args.now ?? new Date();
  const skipped: ApplyResult["skipped"] = [];
  const plan: Array<{
    variantId: string;
    productId: string;
    previousPriceCents: number;
    previousCompareAtPriceCents: number | null;
    newCompareAtPriceCents: number | null;
  }> = [];

  for (const sel of args.selections) {
    const res = (await admin(FETCH_VARIANT_FOR_ALIGNMENT, { id: sel.variantId })) as {
      data?: { productVariant?: { price: string; compareAtPrice: string | null; product: { id: string } } | null };
    };
    const live = res.data?.productVariant;
    if (!live) {
      skipped.push({ variantId: sel.variantId, reason: "Variant not found" });
      continue;
    }
    const priceCents = toCents(live.price);
    const compareAt = live.compareAtPrice === null ? null : toCents(live.compareAtPrice);
    if (compareAt === null) {
      skipped.push({ variantId: sel.variantId, reason: "No compareAtPrice to change" });
      continue;
    }
    let target: number | null = null;
    if (sel.action === "ALIGN") {
      const sim = await runSimulation({
        shop,
        prisma,
        now,
        rows: [{ variantId: sel.variantId, marketCode: sel.marketCode, priceCents, compareAtPriceCents: compareAt }],
      });
      target = sim.rows[0]?.adjustedCompareAtPriceCents ?? null;
    }
    if (target === compareAt) {
      skipped.push({ variantId: sel.variantId, reason: "Already compliant" });
      continue;
    }
    plan.push({
      variantId: sel.variantId,
      productId: live.product.id,
      previousPriceCents: priceCents,
      previousCompareAtPriceCents: compareAt,
      newCompareAtPriceCents: target,
    });
  }

  const batch = await prisma.alignmentBatch.create({
    data: {
      shop,
      status: "PENDING",
      createdAt: now,
      rollbackExpiresAt: new Date(now.getTime() + ROLLBACK_WINDOW_MS),
      items: { create: plan },
    },
    include: { items: true },
  });

  const byProduct = new Map<string, typeof batch.items>();
  for (const item of batch.items) byProduct.set(item.productId, [...(byProduct.get(item.productId) ?? []), item]);

  let failures = 0;
  for (const [productId, items] of byProduct) {
    let error: string | null;
    try {
      error = await bulkUpdate(admin, productId, items.map((i) => toInput(i.variantId, i.newCompareAtPriceCents)));
    } catch (e) {
      error = e instanceof Error ? e.message : "Unknown error";
    }
    if (error) failures += items.length;
    await prisma.alignmentBatchItem.updateMany({
      where: { id: { in: items.map((i) => i.id) } },
      data: { status: error ? "FAILED" : "APPLIED" },
    });
  }

  const status = plan.length > 0 && failures === 0 ? "APPLIED" : "FAILED";
  await prisma.alignmentBatch.update({ where: { id: batch.id }, data: { status, appliedAt: status === "APPLIED" ? now : null } });
  return { batchId: batch.id, status, skipped };
}

/** 1-click rollback: restores the exact snapshotted compareAtPrice, valid for 7 days. */
export async function rollbackAlignment(args: {
  shop: string;
  prisma: PrismaClient;
  admin: AdminGraphql;
  batchId: string;
  now?: Date;
}): Promise<{ restored: number }> {
  const { shop, prisma, admin, batchId } = args;
  const now = args.now ?? new Date();
  const batch = await prisma.alignmentBatch.findFirst({ where: { id: batchId, shop }, include: { items: true } });
  if (!batch) throw new Error("Alignment batch not found");
  if (batch.status === "ROLLED_BACK") throw new Error("Batch already rolled back");
  if (now.getTime() > batch.rollbackExpiresAt.getTime()) {
    await prisma.alignmentBatch.update({ where: { id: batch.id }, data: { status: "EXPIRED" } });
    throw new Error("Rollback window expired");
  }
  const items = batch.items.filter((i) => i.status === "APPLIED");
  const byProduct = new Map<string, typeof items>();
  for (const item of items) byProduct.set(item.productId, [...(byProduct.get(item.productId) ?? []), item]);
  for (const [productId, group] of byProduct) {
    const error = await bulkUpdate(admin, productId, group.map((i) => toInput(i.variantId, i.previousCompareAtPriceCents)));
    if (error) throw new Error(`Rollback failed: ${error}`);
    await prisma.alignmentBatchItem.updateMany({ where: { id: { in: group.map((i) => i.id) } }, data: { status: "ROLLED_BACK" } });
  }
  await prisma.alignmentBatch.update({ where: { id: batch.id }, data: { status: "ROLLED_BACK", rolledBackAt: now } });
  return { restored: items.length };
}

export async function listAlignmentBatches(shop: string, prisma: PrismaClient) {
  return prisma.alignmentBatch.findMany({ where: { shop }, orderBy: { createdAt: "desc" }, take: 20, include: { items: true } });
}
