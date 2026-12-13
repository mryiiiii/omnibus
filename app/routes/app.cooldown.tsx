import { Form, useActionData, useLoaderData, useSearchParams } from "react-router";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { authenticateAdmin } from "../auth.server";
import { PageShell, Card, Banner } from "../components/polaris";
import { prisma } from "../db.server";
import { loadCooldown, validateCampaigns } from "../cooldown.server";
import type { CampaignPlan } from "../cooldown.server";

const SLOTS = [1, 2, 3] as const;

export async function loader({ request }: LoaderFunctionArgs) {
  const { shop } = await authenticateAdmin(request);
  const market = new URL(request.url).searchParams.get("marketCode") ?? "FR";
  const { cleanSkus } = await loadCooldown({ shop, prisma, campaigns: [], marketCode: market });
  return { shop, marketCode: market, cleanSkus };
}

export async function action({ request }: ActionFunctionArgs) {
  const { shop } = await authenticateAdmin(request);
  const form = await request.formData();
  const marketCode = String(form.get("marketCode") ?? "FR").trim() || "FR";
  const plans: CampaignPlan[] = [];
  for (const i of SLOTS) {
    const name = String(form.get(`name${i}`) ?? "").trim();
    const start = String(form.get(`start${i}`) ?? "");
    const end = String(form.get(`end${i}`) ?? "");
    if (!name && !start && !end) continue;
    const s = new Date(start);
    const e = new Date(end);
    plans.push({
      id: `C${i}`,
      name,
      startsAt: Number.isNaN(s.getTime()) ? "" : s.toISOString(),
      endsAt: Number.isNaN(e.getTime()) ? "" : e.toISOString(),
      discountPct: Number(form.get(`pct${i}`)),
    });
  }
  const v = validateCampaigns(plans);
  if ("error" in v) return { error: v.error };
  return { result: await loadCooldown({ shop, prisma, campaigns: v.campaigns, marketCode }) };
}

export default function Cooldown() {
  const loaded = useLoaderData<typeof loader>();
  const data = useActionData<typeof action>();
  const [params, setParams] = useSearchParams();
  const tab = params.get("tab") === "clean" ? "clean" : "collisions";
  const result = data && "result" in data ? data.result : null;
  const names = new Map((result?.campaigns ?? []).map((c) => [c.id, c.name]));
  return (
    <PageShell>
      <h1>Calendrier de collisions et de refroidissement</h1>
      <p>Projection en lecture seule : aucun prix n'est modifié.</p>
      <nav role="tablist">
        <button role="tab" aria-selected={tab === "collisions"} onClick={() => setParams({ tab: "collisions" })}>Collisions de campagnes</button>
        <button role="tab" aria-selected={tab === "clean"} onClick={() => setParams({ tab: "clean" })}>Clean SKUs Ready Now</button>
      </nav>
      {tab === "collisions" ? (
        <Card>
          <Form method="post" aria-label="Définir les campagnes">
            <label>Marché <input name="marketCode" defaultValue={loaded.marketCode} /></label>
            {SLOTS.map((i) => (
              <fieldset key={i}>
                <legend>Campagne {i}{i > 2 ? " (optionnelle)" : ""}</legend>
                <label>Nom <input name={`name${i}`} /></label>
                <label>Début <input name={`start${i}`} type="date" /></label>
                <label>Fin <input name={`end${i}`} type="date" /></label>
                <label>Remise (%) <input name={`pct${i}`} type="number" min="1" max="99" step="1" /></label>
              </fieldset>
            ))}
            <button type="submit">Analyser les collisions</button>
          </Form>
          {data && "error" in data && <Banner><p role="alert">{data.error}</p></Banner>}
          {result && (
            <table>
              <thead><tr><th>Variante</th><th>Campagne</th><th>Causée par</th><th>Réf. sans</th><th>Réf. avec</th><th>Dégradation</th><th>Max légal</th><th>Verdict</th></tr></thead>
              <tbody>
                {result.collisions.length === 0 && <tr><td colSpan={8}>Aucune collision détectée.</td></tr>}
                {result.collisions.map((c) => (
                  <tr key={`${c.variantId}|${c.laterCampaignId}`}>
                    <td>{c.variantId}</td>
                    <td>{names.get(c.laterCampaignId) ?? c.laterCampaignId}</td>
                    <td>{c.causedByCampaignIds.map((id) => names.get(id) ?? id).join(", ")}</td>
                    <td>{c.referenceWithoutEarlierCents}</td><td>{c.referenceWithEarlierCents}</td>
                    <td>{c.degradationCents}</td>
                    <td>{c.maxLegalDiscountPctWith ?? "—"}%</td>
                    <td>{c.exceedsLegalMax ? "Dépasse le maximum légal" : "OK"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      ) : (
        <Card>
          <h2>Clean SKUs Ready Now</h2>
          <p>Aucune baisse de prix pratiquée sur les 30 derniers jours ({loaded.cleanSkus.length}).</p>
          <ul>{loaded.cleanSkus.map((id) => <li key={id}>{id}</li>)}</ul>
        </Card>
      )}
    </PageShell>
  );
}
