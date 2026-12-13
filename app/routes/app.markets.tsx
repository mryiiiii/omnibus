import { Form, useActionData, useLoaderData } from "react-router";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { authenticateAdmin } from "../auth.server";
import { PageShell, Card, Banner } from "../components/polaris";
import { prisma } from "../db.server";
import { disableMarket, loadMarkets, saveMarketConfig } from "../markets.server";

export async function loader({ request }: LoaderFunctionArgs) {
  const { shop } = await authenticateAdmin(request);
  return loadMarkets(prisma, shop);
}

export async function action({ request }: ActionFunctionArgs) {
  const { shop } = await authenticateAdmin(request);
  const form = await request.formData();
  const marketCode = String(form.get("marketCode") ?? "");
  if (form.get("intent") === "disable") {
    return { marketCode, ...(await disableMarket(prisma, shop, marketCode)), warnings: [] as string[] };
  }
  const res = await saveMarketConfig(prisma, shop, {
    marketCode,
    currency: String(form.get("currency") ?? "EUR"),
    includeServices: form.get("includeServices") === "on",
    allowProgressiveFreeze: form.get("allowProgressiveFreeze") === "on",
    enableSoldesCheck: form.get("enableSoldesCheck") === "on",
    fxRoundingToleranceCents: Number(form.get("fxRoundingToleranceCents") ?? 0),
  });
  return { marketCode, warnings: [] as string[], ...res };
}

export default function Markets() {
  const { markets } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const eu = markets.filter((m) => m.currency === "EUR");
  const nonEur = markets.filter((m) => m.currency !== "EUR");
  const card = (m: (typeof markets)[number]) => (
    <Form method="post" key={m.marketCode} aria-label={`Marché ${m.marketCode}`}>
      <input type="hidden" name="marketCode" value={m.marketCode} />
      <h3>
        {m.marketCode} — {m.enabled ? "Activé" : "Désactivé"} · {m.fxMode}
      </h3>
      <label>
        Devise <input name="currency" defaultValue={m.currency} maxLength={3} />
      </label>
      <label>
        Tolérance FX (centimes)
        <input type="number" min={0} step={1} name="fxRoundingToleranceCents" defaultValue={m.fxRoundingToleranceCents} />
      </label>
      <label>
        <input type="checkbox" name="includeServices" defaultChecked={m.includeServices} disabled={m.includeServicesLocked} />
        Inclure services &amp; biens numériques
        {m.includeServicesLocked && <em> (verrouillé : obligatoire en France)</em>}
      </label>
      {m.includeServicesLocked && <input type="hidden" name="includeServices" value="on" />}
      <label>
        <input type="checkbox" name="allowProgressiveFreeze" defaultChecked={m.allowProgressiveFreeze} />
        Gel progressif (≤ {m.maxContinuousWaveDays || 35} j)
      </label>
      {m.marketCode === "FR" && (
        <label>
          <input type="checkbox" name="enableSoldesCheck" defaultChecked={m.enableSoldesCheck} />
          Vérification d'éligibilité Soldes
        </label>
      )}
      <button type="submit" name="intent" value="save">{m.enabled ? "Enregistrer" : "Activer"}</button>
      {m.enabled && <button type="submit" name="intent" value="disable">Désactiver</button>}
      {result?.marketCode === m.marketCode && "error" in result && <Banner><p role="alert">{result.error}</p></Banner>}
      {result?.marketCode === m.marketCode && result.warnings.map((w) => <p key={w} role="status">{w}</p>)}
    </Form>
  );
  return (
    <PageShell>
      <h1>Marchés &amp; arrondis FX</h1>
      <p>Mode ombre : la configuration n'altère jamais vos prix.</p>
      <Card><h2>Zone euro (FIXED)</h2>{eu.map(card)}</Card>
      <Card><h2>Hors zone euro (DYNAMIC_FX)</h2>{nonEur.map(card)}</Card>
    </PageShell>
  );
}
