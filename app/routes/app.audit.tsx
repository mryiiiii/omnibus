import { Form, useActionData, useLoaderData } from "react-router";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { authenticateAdmin } from "../auth.server";
import { PageShell } from "../components/polaris";
import { prisma } from "../db.server";
import { buildAuditExport, verifyVaultAction } from "../audit.server";

const day = (v: string | null, fallback: Date, end: boolean): Date =>
  v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T${end ? "23:59:59.999" : "00:00:00"}Z`) : fallback;

export async function loader({ request }: LoaderFunctionArgs) {
  const { shop } = await authenticateAdmin(request);
  const url = new URL(request.url);
  const dl = url.searchParams.get("download");
  if (dl === "csv" || dl === "dossier") {
    const now = new Date();
    const variantId = url.searchParams.get("variantId");
    const marketCode = url.searchParams.get("marketCode");
    const r = await buildAuditExport(prisma, {
      shop,
      ...(variantId ? { variantId } : {}),
      ...(marketCode ? { marketCode } : {}),
      from: day(url.searchParams.get("from"), new Date(now.getTime() - 30 * 86_400_000), false),
      to: day(url.searchParams.get("to"), now, true),
    });
    throw new Response(dl === "csv" ? r.csv : r.html, {
      headers:
        dl === "csv"
          ? { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="omnibus-audit.csv"' }
          : { "Content-Type": "text/html; charset=utf-8" },
    });
  }
  const exports = await prisma.auditExport.findMany({ where: { shop }, orderBy: { createdAt: "desc" }, take: 10 });
  return {
    shop,
    exports: exports.map((e) => ({ id: e.id, createdAt: e.createdAt.toISOString(), rowCount: e.rowCount, fileSha256: e.fileSha256 })),
  };
}

export async function action({ request }: ActionFunctionArgs) {
  const { shop } = await authenticateAdmin(request);
  return { integrity: await verifyVaultAction(prisma, shop) };
}

export default function Audit() {
  const { shop, exports } = useLoaderData<typeof loader>();
  const data = useActionData<typeof action>();
  return (
    <PageShell>
      <h1>Export d'audit DGCCRF</h1>
      <form method="get">
        <input type="hidden" name="shop" value={shop} />
        <label>SKU / variante <input name="variantId" /></label>
        <label>Marché <input name="marketCode" /></label>
        <label>Du <input type="date" name="from" /></label>
        <label>Au <input type="date" name="to" /></label>
        <button type="submit" name="download" value="csv">Télécharger le CSV</button>
        <button type="submit" name="download" value="dossier">Dossier imprimable</button>
      </form>
      <Form method="post">
        <button type="submit">Vérifier l'intégrité du coffre-fort</button>
      </Form>
      {data?.integrity ? (
        <p role="status">
          {data.integrity.valid
            ? `Coffre-fort intègre (${data.integrity.checked} événements vérifiés).`
            : `Altération détectée à la séquence ${data.integrity.brokenAtSeq} : ${data.integrity.reason}`}
        </p>
      ) : null}
      <h2>Exports récents</h2>
      <ul>
        {exports.map((e) => (
          <li key={e.id}>{e.createdAt} — {e.rowCount} lignes — <code>{e.fileSha256}</code></li>
        ))}
      </ul>
    </PageShell>
  );
}
