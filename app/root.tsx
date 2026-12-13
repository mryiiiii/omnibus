import { Links, Meta, Outlet, Scripts, ScrollRestoration } from "react-router";

// App Bridge + Polaris web components are injected by <AppProvider> in routes/app.tsx (embedded mode only).
export default function App() {
  return (
    <html lang="fr">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <Meta />
        <Links />
      </head>
      <body>
        <Outlet />
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}
