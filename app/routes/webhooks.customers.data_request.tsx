import { prisma } from "../db.server";
import { handleWebhookRequest } from "../shopify/webhooks.server";

export const action = ({ request }: { request: Request }): Promise<Response> =>
  handleWebhookRequest({ request, topic: "customers/data_request", prisma, secret: process.env.SHOPIFY_API_SECRET ?? "" });
