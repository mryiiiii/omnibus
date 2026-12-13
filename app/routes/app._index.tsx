import { Form, Link, useActionData, useLoaderData, useLocation, useNavigation } from "react-router";
import { useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { authenticateAdmin } from "../auth.server";
import { PageShell, Card, Banner } from "../components/polaris";
import { prisma } from "../db.server";
import {
  acknowledgeAlert,
  loadDashboard,
  requestResync,
  runBootstrap,
  syncMarketCatalog,
} from "../dashboard.server";
import type { Severity } from "../core/types";

const SEVERITIES = ["DEVIATION", "WARNING", "INFO"] as const;

export async function loader({ request }: LoaderFunctionArgs) {
  const url = new URL(request.url);
  const sev = url.searchParams.get("severity");
  const severity = SEVERITIES.find((s) => s === sev) as Severity | undefined;
  const { shop } = await authenticateAdmin(request);
  const data = await loadDashboard(prisma, shop, new Date(), {
    severity,
    hideAcknowledged: url.searchParams.get("hideAck") === "1",
  });
  return { ...data, shop, filters: { severity: severity ?? "", hideAck: url.searchParams.get("hideAck") === "1" } };
}

export async function action({ request }: ActionFunctionArgs) {
  const { shop, admin, userId } = await authenticateAdmin(request);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");
  if (intent === "bootstrap") {
    return { intent, ...(await runBootstrap({ prisma, shop, admin })) };
  }
  if (intent === "resync") {
    return { intent, ...(await requestResync({
      prisma,
      shop,
      now: new Date(),
      sync: (a) => syncMarketCatalog({ ...a, admin, prisma }),
    })) };
  }
  if (intent === "acknowledge") {
    // One acknowledgement per reason code so a multi-reason row becomes fully acknowledged.
    const codes = form.getAll("reasonCode").map(String).filter(Boolean);
    let res: Awaited<ReturnType<typeof acknowledgeAlert>> = { ok: false, error: "Aucun motif d'alerte" };
    for (const reasonCode of codes) {
      res = await acknowledgeAlert(prisma, shop, {
        variantId: String(form.get("variantId") ?? ""),
        marketCode: String(form.get("marketCode") ?? ""),
        reasonCode,
        note: String(form.get("note") ?? ""),
        ...(userId ? { acknowledgedBy: userId } : {}),
      });
      if (!res.ok) break;
    }
    return { intent, ...res };
  }
  return { intent, ok: false as const, error: "Action inconnue" };
}

const eur = (c: number) => `${(c / 100).toFixed(2)} €`;
const STEP_LABEL = {
  bootstrap: "1. Importer l'historique (bootstrap 30 jours)",
  markets: "2. Configurer les marchés",
  sync: "3. Première synchronisation du catalogue",
} as const;

export default function Dashboard() {
  const d = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const nav = useNavigation();
  const { search } = useLocation();
  const busy = nav.state !== "idle";
  const [ack, setAck] = useState<{ variantId: string; marketCode: string; reasonCodes: string[] } | null>(null);

  return (
    <PageShell>
      <h1>Omnibus Vault</h1>
      {result && !result.ok && <Banner><p role="alert">{result.error}</p></Banner>}

      <Card aria-label="Onboarding">
        <h2>Mise en route</h2>
        <ol>
          {d.onboarding.map((s) => (
            <li key={s.key}>{s.done ? "✅" : "⬜"} {STEP_LABEL[s.key]}</li>
          ))}
        </ol>
        <Form method="post">
          <input type="hidden" name="intent" value="bootstrap" />
          <button type="submit" disabled={busy}>Lancer le bootstrap 30 jours</button>
        </Form>
        <p><Link to={{ pathname: "/app/markets", search }}>Configurer les marchés</Link></p>
        {result?.intent === "bootstrap" && result.ok && "orders" in result && (
          <Banner tone="success">{result.orders} commande(s) analysée(s), {result.written} prix importé(s).</Banner>
        )}
      </Card>

      <Card aria-label="Santé du catalogue">
        <h2>Collection Health Monitor</h2>
        <dl>
          <dt>Dernier webhook</dt><dd>{d.health.lastWebhookAt ?? "—"}</dd>
          <dt>Dernière synchro Markets</dt><dd>{d.health.lastMarketsSyncAt ?? "—"}</dd>
          <dt>Dernière ancre RFC 3161</dt><dd>{d.health.lastAnchorDate ?? "—"}</dd>
          {d.health.lastError && (<><dt>Dernière erreur</dt><dd>{d.health.lastError}</dd></>)}
        </dl>
        <Form method="post">
          <input type="hidden" name="intent" value="resync" />
          <button type="submit" disabled={busy}>Resynchroniser le catalogue</button>
        </Form>
        {result?.intent === "resync" && result.ok && "written" in result && <p>{result.written} événement(s) enregistré(s).</p>}
      </Card>

      <Card aria-label="Indicateurs">
        <ul>
          <li>Écarts : {d.kpis.deviations}</li>
          <li>Avertissements : {d.kpis.warnings}</li>
          <li>Infos : {d.kpis.info}</li>
          <li>Variantes suivies : {d.kpis.tracked}</li>
        </ul>
      </Card>

      <Card aria-label="Écarts et avertissements">
        <h2>Écarts &amp; avertissements</h2>
        <Form method="get">
          <input type="hidden" name="shop" value={d.shop} />
          <select name="severity" defaultValue={d.filters.severity}>
            <option value="">Toutes</option>
            {SEVERITIES.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
          <label><input type="checkbox" name="hideAck" value="1" defaultChecked={d.filters.hideAck} /> Masquer les acquittés</label>
          <button type="submit">Filtrer</button>
        </Form>
        <table>
          <thead>
            <tr><th>Variante</th><th>Marché</th><th>Gravité</th><th>Motifs</th><th>Écart</th><th>Prochaine date sûre</th><th /></tr>
          </thead>
          <tbody>
            {d.rows.map((r) => (
              <tr key={`${r.variantId}|${r.marketCode}|${r.channel}`}>
                <td>{r.variantId}</td>
                <td>{r.marketCode}</td>
                <td>{r.severity}</td>
                <td>{r.reasonCodes.join(", ")}</td>
                <td>{r.priceGapCents > 0 ? eur(r.priceGapCents) : "—"}</td>
                <td>{r.nextSafeDate ?? "—"}</td>
                <td>
                  {r.acknowledged ? "Acquitté" : (
                    <button type="button" onClick={() => setAck({ variantId: r.variantId, marketCode: r.marketCode, reasonCodes: r.reasonCodes })}>
                      Acquitter avec motif
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      {ack && (
        <dialog open aria-label="Acquitter avec motif">
          <Form method="post" onSubmit={() => setAck(null)}>
            <input type="hidden" name="intent" value="acknowledge" />
            <input type="hidden" name="variantId" value={ack.variantId} />
            <input type="hidden" name="marketCode" value={ack.marketCode} />
            {ack.reasonCodes.map((c) => <input key={c} type="hidden" name="reasonCode" value={c} />)}
            <label>Motif (obligatoire) <textarea name="note" required /></label>
            <button type="submit">Enregistrer</button>
            <button type="button" onClick={() => setAck(null)}>Annuler</button>
          </Form>
        </dialog>
      )}
    </PageShell>
  );
}
