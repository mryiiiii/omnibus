import { toCents } from "../core/types";
import type { AdminGraphql } from "./catalog-sync.server";

export type { AdminGraphql };

export const ACTIVE_DISCOUNTS_SCAN = `#graphql
query ActiveDiscountsScan($cursor: String) {
  discountNodes(first: 50, after: $cursor, query: "status:active") {
    pageInfo { hasNextPage endCursor }
    nodes {
      id
      discount {
        __typename
        ... on DiscountCodeBasic {
          title startsAt endsAt
          customerSelection {
            __typename
            ... on DiscountCustomerAll { allCustomers }
          }
          customerGets {
            value {
              __typename
              ... on DiscountPercentage { percentage }
              ... on DiscountAmount { amount { amount currencyCode } }
            }
          }
        }
        ... on DiscountAutomaticBasic {
          title startsAt endsAt
          customerGets {
            value {
              __typename
              ... on DiscountPercentage { percentage }
              ... on DiscountAmount { amount { amount currencyCode } }
            }
          }
        }
        ... on DiscountCodeBxgy { title }
        ... on DiscountAutomaticBxgy { title }
      }
    }
  }
}`;

export interface PublicDiscount {
  id: string;
  kind: "CODE" | "AUTOMATIC";
  title: string;
  startsAt: string | null;
  endsAt: string | null;
  /** Percentage in basis points (20% = 2000), or null for fixed amounts. */
  percentageBp: number | null;
  amountCents: number | null;
  currency: string | null;
}

export type ExclusionReason = "NON_PUBLIC_SEGMENT" | "BXGY" | "UNSUPPORTED_VALUE" | "UNKNOWN_TYPE";

export interface ExcludedDiscount {
  id: string;
  reason: ExclusionReason;
}

export interface DiscountScanResult {
  discounts: PublicDiscount[];
  excluded: ExcludedDiscount[];
}

interface DiscountValue {
  __typename: string;
  percentage?: number;
  amount?: { amount: string; currencyCode: string };
}
interface DiscountPayload {
  __typename: string;
  title?: string;
  startsAt?: string | null;
  endsAt?: string | null;
  customerSelection?: { __typename: string };
  customerGets?: { value: DiscountValue };
}
interface ScanResponse {
  data?: {
    discountNodes: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
      nodes: { id: string; discount: DiscountPayload | null }[];
    };
  };
  errors?: { message: string }[];
}

/** Scan active discounts; only public code (ALL customers) and automatic basic discounts are kept. */
export async function scanActiveDiscounts(args: { admin: AdminGraphql }): Promise<DiscountScanResult> {
  const discounts: PublicDiscount[] = [];
  const excluded: ExcludedDiscount[] = [];
  let cursor: string | null = null;
  for (;;) {
    const body = (await args.admin(ACTIVE_DISCOUNTS_SCAN, { cursor })) as ScanResponse;
    if (body.errors?.length || !body.data) {
      throw new Error(`Discount scan failed: ${body.errors?.map((e) => e.message).join("; ") ?? "no data"}`);
    }
    for (const node of body.data.discountNodes.nodes) {
      const d = node.discount;
      const type = d?.__typename;
      if (!d || !type) {
        excluded.push({ id: node.id, reason: "UNKNOWN_TYPE" });
      } else if (type === "DiscountCodeBxgy" || type === "DiscountAutomaticBxgy") {
        excluded.push({ id: node.id, reason: "BXGY" });
      } else if (type !== "DiscountCodeBasic" && type !== "DiscountAutomaticBasic") {
        excluded.push({ id: node.id, reason: "UNKNOWN_TYPE" });
      } else if (type === "DiscountCodeBasic" && d.customerSelection?.__typename !== "DiscountCustomerAll") {
        excluded.push({ id: node.id, reason: "NON_PUBLIC_SEGMENT" });
      } else {
        const v = d.customerGets?.value;
        const isPct = v?.__typename === "DiscountPercentage" && typeof v.percentage === "number";
        const isAmt = v?.__typename === "DiscountAmount" && v.amount !== undefined;
        if (!v || (!isPct && !isAmt)) {
          excluded.push({ id: node.id, reason: "UNSUPPORTED_VALUE" });
          continue;
        }
        discounts.push({
          id: node.id,
          kind: type === "DiscountCodeBasic" ? "CODE" : "AUTOMATIC",
          title: d.title ?? "",
          startsAt: d.startsAt ?? null,
          endsAt: d.endsAt ?? null,
          percentageBp: isPct ? Math.round((v.percentage ?? 0) * 10000) : null,
          amountCents: isAmt && v.amount ? toCents(v.amount.amount) : null,
          currency: isAmt && v.amount ? v.amount.currencyCode : null,
        });
      }
    }
    const { hasNextPage, endCursor } = body.data.discountNodes.pageInfo;
    if (!hasNextPage || !endCursor) break;
    cursor = endCursor;
  }
  return { discounts, excluded };
}
