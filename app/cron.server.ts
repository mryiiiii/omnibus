import type { PrismaClient } from "@prisma/client";
import { anchorDailyVault } from "./vault/rfc3161.server";
import type { AnchorOptions } from "./vault/rfc3161.server";

export interface CronResult {
  shops: number;
  anchored: string[];
  errors: Array<{ shop: string; error: string }>;
}

/** Daily job: RFC 3161-anchors the previous (complete) UTC day for every shop holding ledger rows. No Shopify calls. */
export async function runDailyCron(
  prisma: PrismaClient,
  now: Date = new Date(),
  anchorOptions: AnchorOptions = {},
): Promise<CronResult> {
  const day = new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10);
  const shops = (await prisma.priceEvent.findMany({ distinct: ["shop"], select: { shop: true } })).map((r) => r.shop);
  const result: CronResult = { shops: shops.length, anchored: [], errors: [] };
  if (process.env.RFC3161_ENABLED !== "true" && !anchorOptions.transport) return result;
  for (const shop of shops) {
    try {
      await anchorDailyVault(shop, day, prisma, anchorOptions);
      result.anchored.push(shop);
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      result.errors.push({ shop, error });
      await prisma.syncHealth.upsert({
        where: { shop },
        create: { shop, lastError: `anchor ${day}: ${error}`, consecutiveFailures: 1 },
        update: { lastError: `anchor ${day}: ${error}`, consecutiveFailures: { increment: 1 } },
      });
    }
  }
  return result;
}
