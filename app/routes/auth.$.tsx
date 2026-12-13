import type { LoaderFunctionArgs } from "react-router";
import { authenticateAdmin } from "../auth.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await authenticateAdmin(request);
  return null;
};
