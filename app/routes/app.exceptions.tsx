import { Form, useActionData, useLoaderData } from "react-router";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { authenticateAdmin } from "../auth.server";
import { PageShell, Card, Banner } from "../components/polaris";
import { prisma } from "../db.server";
import { EXEMPTIONS, SCOPE_TYPES } from "../exemption-options";
import { createExemptionRules, deleteExemptionRule, loadExceptions } from "../exceptions.server";

export async function loader({ request }: LoaderFunctionArgs) {
  const { shop } = await authenticateAdmin(request);
  return loadExceptions(prisma, shop);
}

export async function action({ request }: ActionFunctionArgs) {
  const { shop } = await authenticateAdmin(request);
  const form = await request.formData();
  if (form.get("intent") === "delete") {
    await deleteExemptionRule(prisma, shop, String(form.get("id") ?? ""));
    return { ok: true as const, created: 0 };
  }
  return createExemptionRules(prisma, shop, {
    scopeType: String(form.get("scopeType") ?? ""),
    scopeIds: String(form.get("scopeIds") ?? "").split(/[\n,]+/),
    exemption: String(form.get("exemption") ?? ""),
    note: String(form.get("note") ?? ""),
    rrpDisplayConfirmed: form.get("rrpDisplayConfirmed") === "on",
  });
}

export default function Exceptions() {
  const { rules, acknowledgements } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  return (
    <PageShell>
      <h1>Exceptions &amp; historique des acquittements</h1>
      <p>Mode ombre : les exemptions n'altèrent jamais vos prix ; les événements restent enregistrés.</p>
      <Card>
        <h2>Créer des exemptions</h2>
        <Form method="post" aria-label="Créer des exemptions">
          <label>
            Portée
            <select name="scopeType" defaultValue="COLLECTION">
              {SCOPE_TYPES.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          </label>
          <label>
            Identifiants (un par ligne ou séparés par des virgules)
            <textarea name="scopeIds" required />
          </label>
          <label>
            Exemption
            <select name="exemption" defaultValue="EXEMPT_PERISHABLE">
              {EXEMPTIONS.map((e) => <option key={e} value={e}>{e}</option>)}
            </select>
          </label>
          <label>
            <input type="checkbox" name="rrpDisplayConfirmed" />
            (EXEMPT_RRP) PVC affiché sans ambiguïté en boutique
          </label>
          <label>
            Motif / source (obligatoire)
            <textarea name="note" required />
          </label>
          <button type="submit" name="intent" value="create">Créer</button>
          {result && "error" in result && <Banner><p role="alert">{result.error}</p></Banner>}
          {result && "created" in result && result.created > 0 && <p role="status">{result.created} règle(s) enregistrée(s).</p>}
        </Form>
      </Card>
      <Card>
        <h2>Règles actives</h2>
        <table>
          <thead><tr><th>Portée</th><th>Identifiant</th><th>Exemption</th><th>PVC confirmé</th><th>Motif</th><th /></tr></thead>
          <tbody>
            {rules.map((r) => (
              <tr key={r.id}>
                <td>{r.scopeType}</td><td>{r.scopeId}</td><td>{r.exemption}</td>
                <td>{r.exemption === "EXEMPT_RRP" ? (r.rrpDisplayConfirmed ? "Oui" : "Non") : "—"}</td>
                <td>{r.note}</td>
                <td>
                  <Form method="post">
                    <input type="hidden" name="id" value={r.id} />
                    <button type="submit" name="intent" value="delete">Supprimer</button>
                  </Form>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      <Card>
        <h2>Historique des acquittements (lecture seule)</h2>
        <table>
          <thead><tr><th>Date</th><th>Variante</th><th>Marché</th><th>Alerte</th><th>Par</th><th>Motif</th></tr></thead>
          <tbody>
            {acknowledgements.map((a) => (
              <tr key={a.id}>
                <td>{a.acknowledgedAt}</td><td>{a.variantId}</td><td>{a.marketCode}</td>
                <td>{a.reasonCode}</td><td>{a.acknowledgedBy ?? "—"}</td><td>{a.note}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </PageShell>
  );
}
