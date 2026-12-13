import { execSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import {
  createExemptionRules,
  deleteExemptionRule,
  loadExceptions,
} from "../../app/exceptions.server";

let prisma: PrismaClient;
beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), "exc-"));
  const url = `file:${join(dir, "test.db")}`;
  execSync("npx prisma migrate deploy", { env: { ...process.env, DATABASE_URL: url }, stdio: "pipe" });
  prisma = new PrismaClient({ datasources: { db: { url } } });
});
afterAll(async () => {
  await prisma.$disconnect();
});

const SHOP = "exc.myshopify.com";

describe("createExemptionRules", () => {
  it("bulk-creates one rule per scope id with the mandatory reason", async () => {
    const r = await createExemptionRules(prisma, SHOP, {
      scopeType: "COLLECTION",
      scopeIds: ["gid://c/1", " gid://c/2 ", "gid://c/1", ""],
      exemption: "EXEMPT_PERISHABLE",
      note: "Produits frais",
    });
    expect(r).toEqual({ ok: true, created: 2 });
    const rows = await prisma.exemptionRule.findMany({ where: { shop: SHOP } });
    expect(rows.map((x) => x.scopeId).sort()).toEqual(["gid://c/1", "gid://c/2"]);
    expect(rows[0]).toMatchObject({ exemption: "EXEMPT_PERISHABLE", rrpDisplayConfirmed: false, note: "Produits frais" });
  });

  it("rejects a missing reason", async () => {
    const r = await createExemptionRules(prisma, SHOP, {
      scopeType: "TAG", scopeIds: ["soldes"], exemption: "EXEMPT_OUT_OF_SCOPE", note: "  ",
    });
    expect(r).toMatchObject({ ok: false });
    expect(await prisma.exemptionRule.count({ where: { shop: SHOP, scopeId: "soldes" } })).toBe(0);
  });

  it("rejects empty scope, unknown scope type and unknown exemption", async () => {
    const base = { scopeType: "TAG", scopeIds: ["x"], exemption: "EXEMPT_OUT_OF_SCOPE", note: "n" };
    expect(await createExemptionRules(prisma, SHOP, { ...base, scopeIds: [" "] })).toMatchObject({ ok: false });
    expect(await createExemptionRules(prisma, SHOP, { ...base, scopeType: "SHOP" })).toMatchObject({ ok: false });
    expect(await createExemptionRules(prisma, SHOP, { ...base, exemption: "EXEMPT_ALL" })).toMatchObject({ ok: false });
  });

  it("EXEMPT_RRP requires storefront confirmation and a source note", async () => {
    const noConfirm = await createExemptionRules(prisma, SHOP, {
      scopeType: "VARIANT", scopeIds: ["v1"], exemption: "EXEMPT_RRP", note: "Catalogue fournisseur",
    });
    expect(noConfirm).toMatchObject({ ok: false });
    const ok = await createExemptionRules(prisma, SHOP, {
      scopeType: "VARIANT", scopeIds: ["v1"], exemption: "EXEMPT_RRP", note: "Catalogue fournisseur", rrpDisplayConfirmed: true,
    });
    expect(ok).toEqual({ ok: true, created: 1 });
    const row = await prisma.exemptionRule.findFirstOrThrow({ where: { shop: SHOP, scopeId: "v1" } });
    expect(row.rrpDisplayConfirmed).toBe(true);
  });

  it("is an upsert on (shop, scopeType, scopeId): re-submitting updates, not duplicates", async () => {
    await createExemptionRules(prisma, SHOP, { scopeType: "TAG", scopeIds: ["dup"], exemption: "EXEMPT_PERISHABLE", note: "a" });
    await createExemptionRules(prisma, SHOP, { scopeType: "TAG", scopeIds: ["dup"], exemption: "EXEMPT_OUT_OF_SCOPE", note: "b" });
    const rows = await prisma.exemptionRule.findMany({ where: { shop: SHOP, scopeId: "dup" } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ exemption: "EXEMPT_OUT_OF_SCOPE", note: "b" });
  });

  it("never touches PriceEvent", async () => {
    expect(await prisma.priceEvent.count({ where: { shop: SHOP } })).toBe(0);
  });
});

describe("loadExceptions / deleteExemptionRule", () => {
  it("lists shop rules and acknowledgement history newest first, scoped to the shop", async () => {
    await prisma.alertAcknowledgement.createMany({
      data: [
        { shop: SHOP, variantId: "v1", marketCode: "FR", reasonCode: "A", note: "old", acknowledgedAt: new Date("2026-01-01") },
        { shop: SHOP, variantId: "v2", marketCode: "FR", reasonCode: "B", note: "new", acknowledgedBy: "alice", acknowledgedAt: new Date("2026-02-01") },
        { shop: "other.myshopify.com", variantId: "v9", marketCode: "FR", reasonCode: "C", note: "x" },
      ],
    });
    const { rules, acknowledgements } = await loadExceptions(prisma, SHOP);
    expect(rules.length).toBeGreaterThanOrEqual(4);
    expect(acknowledgements.map((a) => a.note)).toEqual(["new", "old"]);
    expect(acknowledgements[0]).toMatchObject({ variantId: "v2", acknowledgedBy: "alice" });
  });

  it("deletes only the shop's own rule; ack history stays untouched", async () => {
    const first = (await loadExceptions(prisma, SHOP)).rules[0]!;
    const other = await prisma.exemptionRule.create({
      data: { shop: "other.myshopify.com", scopeType: "TAG", scopeId: "t", exemption: "EXEMPT_PERISHABLE", note: "n" },
    });
    await deleteExemptionRule(prisma, SHOP, other.id);
    expect(await prisma.exemptionRule.count({ where: { id: other.id } })).toBe(1);
    await deleteExemptionRule(prisma, SHOP, first.id);
    expect(await prisma.exemptionRule.count({ where: { id: first.id } })).toBe(0);
    expect(await prisma.alertAcknowledgement.count({ where: { shop: SHOP } })).toBe(2);
  });
});
