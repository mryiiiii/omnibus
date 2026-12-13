import { prisma } from "../db.server";
import { handleWebhookRequest } from "../shopify/webhooks.server";

export const action = ({ request }: { request: Request }): Promise<Response> =>
  handleWebhookRequest({ request, topic: "app/scopes_update", prisma, secret: process.env.SHOPIFY_API_SECRET ?? "" });
