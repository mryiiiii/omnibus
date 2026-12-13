import type { PrismaClient } from "@prisma/client";

import { EXEMPTIONS, SCOPE_TYPES } from "./exemption-options";

export interface ExemptionInput {
  scopeType: string;
  scopeIds: string[];
  exemption: string;
  note: string;
  rrpDisplayConfirmed?: boolean;
}

export type CreateResult = { ok: true; created: number } | { ok: false; error: string };

const isIn = <T extends string>(list: readonly T[], v: string): v is T => (list as readonly string[]).includes(v);

/** Bulk upsert of exemption rules. Config only: never touches prices or the PriceEvent ledger. */
export async function createExemptionRules(
  prisma: PrismaClient,
  shop: string,
  input: ExemptionInput,
): Promise<CreateResult> {
  if (!isIn(SCOPE_TYPES, input.scopeType)) return { ok: false, error: `Portée inconnue : ${input.scopeType}` };
  if (!isIn(EXEMPTIONS, input.exemption)) return { ok: false, error: `Exemption inconnue : ${input.exemption}` };
  const scopeIds = [...new Set(input.scopeIds.map((s) => s.trim()).filter(Boolean))];
  if (scopeIds.length === 0) return { ok: false, error: "Indiquez au moins une collection, un tag ou une variante." };
  const note = input.note.trim();
  if (!note) {
    return {
      ok: false,
      error: input.exemption === "EXEMPT_RRP" ? "La source du prix conseillé (PVC) est obligatoire." : "Un motif est obligatoire.",
    };
  }
  const confirmed = input.exemption === "EXEMPT_RRP" && input.rrpDisplayConfirmed === true;
  if (input.exemption === "EXEMPT_RRP" && !confirmed) {
    return { ok: false, error: "Confirmez que le PVC est affiché sans ambiguïté en boutique." };
  }
  const { scopeType, exemption } = input;
  await prisma.$transaction(
    scopeIds.map((scopeId) =>
      prisma.exemptionRule.upsert({
        where: { shop_scopeType_scopeId: { shop, scopeType, scopeId } },
        create: { shop, scopeType, scopeId, exemption, rrpDisplayConfirmed: confirmed, note },
        update: { exemption, rrpDisplayConfirmed: confirmed, note },
      }),
    ),
  );
  return { ok: true, created: scopeIds.length };
}

export async function deleteExemptionRule(prisma: PrismaClient, shop: string, id: string): Promise<{ ok: true }> {
  await prisma.exemptionRule.deleteMany({ where: { id, shop } });
  return { ok: true };
}

export async function loadExceptions(prisma: PrismaClient, shop: string) {
  const [rules, acknowledgements] = await Promise.all([
    prisma.exemptionRule.findMany({ where: { shop }, orderBy: { createdAt: "desc" } }),
    prisma.alertAcknowledgement.findMany({ where: { shop }, orderBy: { acknowledgedAt: "desc" } }),
  ]);
  return {
    rules: rules.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })),
    acknowledgements: acknowledgements.map((a) => ({ ...a, acknowledgedAt: a.acknowledgedAt.toISOString() })),
  };
}
