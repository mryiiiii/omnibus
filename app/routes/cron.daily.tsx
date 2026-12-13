import { verifyCronAuth } from "../auth.server";
import { runDailyCron } from "../cron.server";
import { prisma } from "../db.server";

export const action = async ({ request }: { request: Request }): Promise<Response> => {
  if (request.method !== "POST" || !verifyCronAuth(request)) return new Response("Unauthorized", { status: 401 });
  return Response.json(await runDailyCron(prisma));
};
