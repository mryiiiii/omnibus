import { NavMenu } from "@shopify/app-bridge-react";
import { AppProvider } from "@shopify/shopify-app-react-router/react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { Link, Outlet, useLoaderData, useRouteError } from "react-router";
import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { authenticateAdmin, isAuthBypassed } from "../auth.server";

const NAV_LINKS = [
  { to: "/app", label: "Tableau de bord" },
  { to: "/app/markets", label: "Marchés" },
  { to: "/app/exceptions", label: "Exceptions" },
  { to: "/app/simulator", label: "Simulateur" },
  { to: "/app/cooldown", label: "Calendrier Cooldown" },
  { to: "/app/audit", label: "Audit DGCCRF" },
] as const;

export async function loader({ request }: LoaderFunctionArgs) {
  const { shop } = await authenticateAdmin(request);
  const bypass = isAuthBypassed();
  // Local/smoke runs are not embedded in the Shopify admin: no App Bridge/Polaris CDN scripts, plain nav.
  return { apiKey: process.env.SHOPIFY_API_KEY ?? "", bypass, shop };
}

export default function AppLayout() {
  const { apiKey, bypass, shop } = useLoaderData<typeof loader>();

  if (bypass) {
    const q = `?shop=${encodeURIComponent(shop)}`;
    return (
      <>
        <nav aria-label="Navigation">
          {NAV_LINKS.map((l) => (
            <Link key={l.to} to={`${l.to}${q}`} style={{ marginRight: 12 }}>{l.label}</Link>
          ))}
        </nav>
        <Outlet />
      </>
    );
  }

  return (
    <AppProvider apiKey={apiKey}>
      <NavMenu>
        {NAV_LINKS.map((l) => (
          <Link key={l.to} to={l.to} rel={l.to === "/app" ? "home" : undefined}>{l.label}</Link>
        ))}
      </NavMenu>
      <Outlet />
    </AppProvider>
  );
}

// Shopify needs React Router to catch thrown responses so it can add the headers embedded auth relies on.
export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
