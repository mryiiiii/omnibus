import { createHash } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { verifyVaultIntegrity } from "./vault/hash-chain.server";
import type { VaultIntegrityResult } from "./vault/hash-chain.server";

export interface AuditFilter {
  shop: string;
  variantId?: string;
  marketCode?: string;
  from: Date;
  to: Date;
}

export interface AuditExportResult {
  csv: string;
  html: string;
  csvSha256: string;
  rowCount: number;
  orderProofCount: number;
}

const HEADER = [
  "seq", "observedAt", "variantId", "marketCode", "channel", "priceCents", "compareAtPriceCents",
  "currency", "countsTowardLegalWindow", "source", "prevHash", "rowHash", "merkleRoot",
];

const csvCell = (v: string | number | boolean | null): string => {
  const s = v === null ? "" : String(v);
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
const esc = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const eur = (cents: number | null): string => (cents === null ? "—" : (cents / 100).toFixed(2));

export async function buildAuditExport(prisma: PrismaClient, f: AuditFilter): Promise<AuditExportResult> {
  const scope = {
    shop: f.shop,
    ...(f.variantId ? { variantId: f.variantId } : {}),
    ...(f.marketCode ? { marketCode: f.marketCode } : {}),
  };
  const events = await prisma.priceEvent.findMany({
    where: { ...scope, observedAt: { gte: f.from, lte: f.to } },
    orderBy: { seq: "asc" },
  });
  const anchors = await prisma.dailyAnchor.findMany({
    where: { shop: f.shop, anchorDate: { gte: f.from.toISOString().slice(0, 10), lte: f.to.toISOString().slice(0, 10) } },
    orderBy: { anchorDate: "asc" },
  });
  const rootByDay = new Map(anchors.map((a) => [a.anchorDate, a.merkleRoot]));

  const lines = [HEADER.join(",")];
  for (const e of events) {
    lines.push(
      [
        e.seq, e.observedAt.toISOString(), e.variantId, e.marketCode, e.channel, e.priceCents,
        e.compareAtPriceCents, e.currency, e.countsTowardLegalWindow, e.source, e.prevHash, e.rowHash,
        rootByDay.get(e.observedAt.toISOString().slice(0, 10)) ?? null,
      ].map(csvCell).join(","),
    );
  }
  const csv = `${lines.join("\n")}\n`;
  const csvSha256 = createHash("sha256").update(csv).digest("hex");

  const states = await prisma.variantMarketState.findMany({ where: scope });
  const discounts = states.filter((s) => (JSON.parse(s.reasonCodes) as string[]).includes("UNTRACKED_PUBLIC_DISCOUNT_ACTIVE"));
  const acks = await prisma.alertAcknowledgement.findMany({
    where: { ...scope, acknowledgedAt: { gte: f.from, lte: f.to } },
    orderBy: { acknowledgedAt: "asc" },
  });
  const orderProofCount = events.filter((e) => e.source === "order_bootstrap").length;

  const html = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>Dossier DGCCRF — ${esc(f.shop)}</title>
<style>body{font-family:sans-serif;margin:2rem}table{border-collapse:collapse;width:100%}td,th{border:1px solid #999;padding:4px;font-size:12px}code{word-break:break-all;font-size:11px}@media print{tr{page-break-inside:avoid}}</style></head><body>
<h1>Dossier de contrôle — Art. L. 112-1-1 Code de la consommation</h1>
<p>Boutique : ${esc(f.shop)} · Période : ${f.from.toISOString().slice(0, 10)} → ${f.to.toISOString().slice(0, 10)}${f.variantId ? ` · Variante : ${esc(f.variantId)}` : ""}${f.marketCode ? ` · Marché : ${esc(f.marketCode)}` : ""}</p>
<p>Empreinte SHA-256 du CSV : <code>${csvSha256}</code></p>
<h2>Courbe chronologique des prix</h2>
<table><tr><th>#</th><th>Date (UTC)</th><th>Variante</th><th>Marché</th><th>Prix</th><th>Prix barré</th><th>Pris en compte</th><th>rowHash</th></tr>
${events.map((e) => `<tr><td>${e.seq}</td><td>${e.observedAt.toISOString()}</td><td>${esc(e.variantId)}</td><td>${esc(e.marketCode)}</td><td>${eur(e.priceCents)} ${esc(e.currency)}</td><td>${eur(e.compareAtPriceCents)}</td><td>${e.countsTowardLegalWindow ? "oui" : "non"}</td><td><code>${e.rowHash}</code></td></tr>`).join("\n")}
</table>
<h2>Remises publiques actives</h2>
<ul>${discounts.length ? discounts.map((d) => `<li>${esc(d.variantId)} (${esc(d.marketCode)}) — UNTRACKED_PUBLIC_DISCOUNT_ACTIVE</li>`).join("") : "<li>Aucune</li>"}</ul>
<h2>Preuves de commandes</h2>
<p>Preuves de commandes anonymisées : ${orderProofCount}</p>
<h2>Acquittements</h2>
<ul>${acks.length ? acks.map((a) => `<li>${a.acknowledgedAt.toISOString()} — ${esc(a.reasonCode)} — ${esc(a.acknowledgedBy ?? "")} — ${esc(a.note ?? "")}</li>`).join("") : "<li>Aucun</li>"}</ul>
<h2>Ancrages RFC 3161 (TSA)</h2>
<table><tr><th>Jour</th><th>Racine de Merkle</th><th>Événements</th><th>TSA</th><th>Jeton (DER base64)</th></tr>
${anchors.map((a) => `<tr><td>${a.anchorDate}</td><td><code>${a.merkleRoot}</code></td><td>${a.eventCount}</td><td>${esc(a.tsaUrl ?? "")}</td><td><code>${esc(a.tsaTokenBase64 ?? "")}</code></td></tr>`).join("\n")}
</table></body></html>`;

  await prisma.auditExport.create({
    data: { shop: f.shop, rangeStart: f.from, rangeEnd: f.to, format: "CSV", rowCount: events.length, fileSha256: csvSha256 },
  });
  return { csv, html, csvSha256, rowCount: events.length, orderProofCount };
}

export async function verifyVaultAction(prisma: PrismaClient, shop: string): Promise<VaultIntegrityResult> {
  return verifyVaultIntegrity(shop, prisma);
}
