import { Form, useActionData, useLoaderData } from "react-router";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { authenticateAdmin } from "../auth.server";
import { PageShell, Banner } from "../components/polaris";
import { prisma } from "../db.server";
import { applyAlignment, listAlignmentBatches, rollbackAlignment } from "../shopify/alignment.server";
import type { AlignmentAction } from "../shopify/alignment.server";

export async function loader({ request }: LoaderFunctionArgs) {
  const { shop } = await authenticateAdmin(request);
  const batches = await listAlignmentBatches(shop, prisma);
  return {
    shop,
    batches: batches.map((b) => ({
      id: b.id,
      status: b.status,
      createdAt: b.createdAt.toISOString(),
      rollbackExpiresAt: b.rollbackExpiresAt.toISOString(),
      items: b.items.length,
      appliedItems: b.items.filter((i) => i.status === "APPLIED").length,
    })),
  };
}

export async function action({ request }: ActionFunctionArgs) {
  const { shop, admin } = await authenticateAdmin(request);
  const form = await request.formData();
  try {
    if (form.get("intent") === "rollback") {
      return { rolledBack: await rollbackAlignment({ shop, prisma, admin, batchId: String(form.get("batchId") ?? "") }) };
    }
    const marketCode = String(form.get("marketCode") ?? "FR").trim() || "FR";
    const mode: AlignmentAction = form.get("action") === "REMOVE" ? "REMOVE" : "ALIGN";
    const ids = String(form.get("variantIds") ?? "").split(/[\s,]+/).filter(Boolean);
    const applied = await applyAlignment({
      shop,
      prisma,
      admin,
      confirmed: form.get("confirm") === "yes",
      selections: ids.map((variantId) => ({ variantId, marketCode, action: mode })),
    });
    return { applied };
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Erreur" };
  }
}

export default function Alignment() {
  const { batches } = useLoaderData<typeof loader>();
  const data = useActionData<typeof action>();
  return (
    <PageShell>
      <h1>Alignement assisté (opt-in)</h1>
      <p>Rien n'est modifié sans votre confirmation. Un instantané est enregistré avant toute modification et peut être restauré pendant 7 jours.</p>
      <Form method="post">
        <label>Marché <input name="marketCode" defaultValue="FR" /></label>
        <label>Variantes (GIDs) <textarea name="variantIds" /></label>
        <label>Action
          <select name="action">
            <option value="ALIGN">Aligner le prix barré sur le plus bas des 30 jours</option>
            <option value="REMOVE">Supprimer le prix barré</option>
          </select>
        </label>
        <label><input type="checkbox" name="confirm" value="yes" /> Je confirme la modification du prix barré (le prix de vente reste inchangé)</label>
        <button type="submit">Appliquer</button>
      </Form>
      {data?.error && <Banner><p role="alert">{data.error}</p></Banner>}
      {data?.applied && <p>Lot {data.applied.batchId} : {data.applied.status}</p>}
      {data?.rolledBack && <p>{data.rolledBack.restored} variante(s) restaurée(s).</p>}
      <table>
        <thead><tr><th>Lot</th><th>Statut</th><th>Variantes</th><th>Restauration jusqu'au</th><th /></tr></thead>
        <tbody>
          {batches.map((b) => (
            <tr key={b.id}>
              <td>{b.id}</td><td>{b.status}</td><td>{b.items}</td><td>{b.rollbackExpiresAt}</td>
              <td>
                {(b.status === "APPLIED" || b.status === "FAILED") && b.appliedItems > 0 && (
                  <Form method="post">
                    <input type="hidden" name="intent" value="rollback" />
                    <input type="hidden" name="batchId" value={b.id} />
                    <button type="submit">Restaurer</button>
                  </Form>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </PageShell>
  );
}
