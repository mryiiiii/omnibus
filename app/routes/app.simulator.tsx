import { Form, useActionData } from "react-router";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { authenticateAdmin } from "../auth.server";
import { PageShell, Card, Banner } from "../components/polaris";
import { prisma } from "../db.server";
import { exportAdjustedCsv, parseSimulationCsv, resolveScopeVariants, runSimulation } from "../simulator.server";
import type { SimRowInput } from "../simulator.server";

export async function loader({ request }: LoaderFunctionArgs) {
  const { shop } = await authenticateAdmin(request);
  return { shop };
}

export async function action({ request }: ActionFunctionArgs) {
  const { shop, admin } = await authenticateAdmin(request);
  const form = await request.formData();
  const mode = String(form.get("mode") ?? "scope");
  const market = String(form.get("marketCode") ?? "FR").trim() || "FR";
  const soldes = String(form.get("soldesStartDate") ?? "").trim();
  const soldesStartDate = soldes ? new Date(soldes).toISOString() : undefined;
  let rows: SimRowInput[] = [];
  let discountPct: number | undefined;
  let csvErrors: Array<{ line: number; message: string }> = [];

  if (mode === "csv") {
    const parsed = parseSimulationCsv(String(form.get("csv") ?? ""));
    rows = parsed.rows;
    csvErrors = parsed.errors;
  } else {
    const pct = Number(form.get("discountPct"));
    if (!Number.isInteger(pct) || pct < 1 || pct > 99) return { error: "Remise entière entre 1 et 99 requise." };
    discountPct = pct;
    const scopeType = form.get("scopeType") === "TAG" ? "TAG" : "COLLECTION";
    const ids = await resolveScopeVariants(admin, scopeType, String(form.get("scopeId") ?? "").trim());
    rows = ids.map((variantId) => ({ variantId, marketCode: market }));
  }
  const result = await runSimulation({
    shop,
    prisma,
    rows,
    ...(discountPct !== undefined ? { discountPct } : {}),
    ...(soldesStartDate ? { soldesStartDate } : {}),
  });
  return { result, csvErrors, adjustedCsv: exportAdjustedCsv(result) };
}

export default function Simulator() {
  const data = useActionData<typeof action>();
  const full = data && "result" in data && data.result ? data : null;
  return (
    <PageShell>
      <h1>Simulateur de promotion (what-if)</h1>
      <p>Simulation en mémoire : aucun prix n'est modifié et aucun événement n'est enregistré.</p>
      <Form method="post" aria-label="Simuler une promotion">
        <label>Mode
          <select name="mode" defaultValue="scope">
            <option value="scope">Collection / Tag</option>
            <option value="csv">CSV</option>
          </select>
        </label>
        <label>Type <select name="scopeType"><option value="COLLECTION">COLLECTION</option><option value="TAG">TAG</option></select></label>
        <label>Identifiant <input name="scopeId" /></label>
        <label>Remise (%) <input name="discountPct" type="number" min="1" max="99" step="1" /></label>
        <label>Marché <input name="marketCode" defaultValue="FR" /></label>
        <label>Début des Soldes (FR, optionnel) <input name="soldesStartDate" type="date" /></label>
        <label>CSV (variant_id,market_code,price,compare_at_price) <textarea name="csv" /></label>
        <button type="submit">Simuler</button>
      </Form>
      {data && "error" in data && <Banner><p role="alert">{data.error}</p></Banner>}
      {full && (
        <Card>
          <h2>Résultat</h2>
          <p>OK : {full.result.summary.ok} · Avertissements : {full.result.summary.warning} · Écarts : {full.result.summary.deviation}</p>
          {full.csvErrors.map((e) => <Banner key={e.line}><p role="alert">Ligne {e.line} : {e.message}</p></Banner>)}
          <table>
            <thead><tr><th>Variante</th><th>Marché</th><th>Verdict</th><th>Prix</th><th>Barré</th><th>Réf. 30j</th><th>Écart</th><th>Prochaine date sûre</th><th>Codes</th></tr></thead>
            <tbody>
              {full.result.rows.map((r) => (
                <tr key={`${r.variantId}|${r.marketCode}`}>
                  <td>{r.variantId}</td><td>{r.marketCode}</td><td>{r.verdict}</td>
                  <td>{r.priceCents}</td><td>{r.compareAtPriceCents ?? "—"}</td>
                  <td>{r.legalReferencePriceCents ?? "—"}</td><td>{r.priceGapCents}</td>
                  <td>{r.nextSafeDate ?? "—"}</td><td>{r.reasonCodes.join(", ")}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <a href={`data:text/csv;charset=utf-8,${encodeURIComponent(full.adjustedCsv)}`} download="omnibus-adjusted.csv">
            Export Adjusted CSV
          </a>
        </Card>
      )}
    </PageShell>
  );
}
