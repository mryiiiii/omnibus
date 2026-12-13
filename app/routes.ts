import { index, route, type RouteConfig } from "@react-router/dev/routes";

export default [
  index("routes/_index.tsx"),
  route("app", "routes/app.tsx", [
    index("routes/app._index.tsx"),
    route("markets", "routes/app.markets.tsx"),
    route("exceptions", "routes/app.exceptions.tsx"),
    route("simulator", "routes/app.simulator.tsx"),
    route("cooldown", "routes/app.cooldown.tsx"),
    route("alignment", "routes/app.alignment.tsx"),
    route("audit", "routes/app.audit.tsx"),
  ]),
  route("auth/*", "routes/auth.$.tsx"),
  route("cron/daily", "routes/cron.daily.tsx"),
  route("webhooks/app/uninstalled", "routes/webhooks.app.uninstalled.tsx"),
  route("webhooks/app/scopes_update", "routes/webhooks.app.scopes_update.tsx"),
  route("webhooks/products/update", "routes/webhooks.products.update.tsx"),
  route("webhooks/customers/data_request", "routes/webhooks.customers.data_request.tsx"),
  route("webhooks/customers/redact", "routes/webhooks.customers.redact.tsx"),
  route("webhooks/shop/redact", "routes/webhooks.shop.redact.tsx"),
] satisfies RouteConfig;
